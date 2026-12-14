import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/core/config.js";
import { Gemma4Monitor, Phi3Legal, type ModelContext } from "../src/ai/models.js";
import { MistralAgentPool } from "../src/agents/mistral.js";
import { TripleAiConsensus } from "../src/ai/consensus.js";
import type { LlamaLike } from "../src/ai/llamaClient.js";
import type { FirewallConfig } from "../src/core/types.js";

function testConfig(): { config: FirewallConfig; root: string } {
  const root = mkdtempSync(join(tmpdir(), "vo-fw-live-"));
  const base = loadConfig(join(process.cwd(), "config/firewall.json"));
  return {
    root,
    config: {
      ...base,
      storage: {
        vault_dir: root,
        ledger_file: join(root, "ledger.json"),
        audit_log: join(root, "ai-audit.jsonl"),
        alerts_dir: join(root, "alerts"),
        invoices_dir: join(root, "invoices"),
        sealed_dir: join(root, "sealed"),
      },
    },
  };
}

function stubLlama(output: string | null, available = true): LlamaLike & { calls: number } {
  const stub = {
    model: "stub",
    calls: 0,
    enabled: () => true,
    available: async () => available,
    generate: async () => {
      stub.calls++;
      return output;
    },
  };
  return stub;
}

const ctx: ModelContext = {
  transactions: [
    {
      txn_id: "T1",
      account_id: "A1",
      amount: 900000,
      currency: "ZAR",
      timestamp: "2026-07-06T14:30:00Z",
      country: "KP",
    },
  ],
  signals: [],
  anomaly_score: 0.9,
  institution: "Demo Bank",
  jurisdiction: "ZA",
};

const proposed = [
  {
    source: "RuleEngine",
    fraud_type: "AMOUNT_ANOMALY" as const,
    confidence: "HIGH" as const,
    score: 0.9,
    reasons: ["amount above threshold"],
    related_txn_ids: ["T1"],
  },
];

describe("live model inference with deterministic fallback", () => {
  it("Gemma 4 uses live JSON signals when the server answers valid output", async () => {
    const { config, root } = testConfig();
    try {
      const llama = stubLlama(
        JSON.stringify([
          {
            fraud_type: "GEO_ANOMALY",
            confidence: "HIGH",
            score: 0.88,
            reasons: ["live model: sanctioned country"],
            related_txn_ids: ["T1"],
          },
        ]),
      );
      const model = new Gemma4Monitor({ llama, config });
      const signals = await model.analyzeLive(ctx);
      assert.equal(llama.calls, 1);
      assert.equal(signals[0].source, "Gemma4 (live)");
      assert.equal(signals[0].fraud_type, "GEO_ANOMALY");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("falls back to deterministic output when the model returns garbage", async () => {
    const { config, root } = testConfig();
    try {
      const llama = stubLlama("not json at all");
      const model = new Gemma4Monitor({ llama, config });
      const signals = await model.analyzeLive(ctx);
      assert.ok(signals.every((s) => s.source === "Gemma4"));
      const down = new Gemma4Monitor({ llama: stubLlama(null, false), config });
      const fallback = await down.analyzeLive(ctx);
      assert.ok(fallback.every((s) => s.source === "Gemma4"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("Phi-3 verifyLive uses the live vote and validates it", async () => {
    const { config, root } = testConfig();
    try {
      const llama = stubLlama(
        JSON.stringify({
          vote: "CONCURS",
          confidence: "HIGH",
          rationale: "live legal analysis",
          checks: ["jurisdiction"],
        }),
      );
      const consensus = new TripleAiConsensus({ phi3Llama: llama, config });
      const result = await consensus.verifyLive(ctx, proposed);
      assert.equal(result.votes.phi3.rationale, "live legal analysis");
      assert.equal(result.quorum, true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("Mistral CommunicationAudit uses live inference when available", async () => {
    const { config, root } = testConfig();
    try {
      const llama = stubLlama(
        JSON.stringify([
          {
            fraud_type: "INTERNAL_FRAUD",
            confidence: "MODERATE",
            score: 0.6,
            reasons: ["live: internal note correlated"],
            related_txn_ids: ["T1"],
          },
        ]),
      );
      const pool = new MistralAgentPool(config, () => ctx.transactions, llama);
      pool.configureDefaultPool();
      const signals = await pool.deployAll();
      assert.ok(
        signals.some((s) => s.source.includes("CommunicationAudit (live)")),
        "expected a live CommunicationAudit signal",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("logs SHA-512 hashes of prompt and output to ai-audit.jsonl", async () => {
    const { config, root } = testConfig();
    try {
      const llama = stubLlama(
        JSON.stringify({
          vote: "ABSTAIN",
          confidence: "LOW",
          rationale: "x",
          checks: [],
        }),
      );
      const model = new Phi3Legal({ llama, config });
      await model.verifyLive(ctx, proposed);
      assert.ok(existsSync(config.storage.audit_log));
      const line = JSON.parse(readFileSync(config.storage.audit_log, "utf8").trim().split("\n").pop()!);
      assert.equal(line.event, "MODEL_EXCHANGE");
      assert.equal(line.model, "Phi3");
      assert.match(line.prompt_sha512, /^[a-f0-9]{128}$/);
      assert.match(line.output_sha512, /^[a-f0-9]{128}$/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
