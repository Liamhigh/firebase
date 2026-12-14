import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/core/config.js";
import { FraudFirewall, demoTransactions } from "../src/pipeline/firewall.js";
import { startServer } from "../src/api/server.js";
import { createApiKey } from "../src/api/auth.js";
import { ensureVault } from "../src/storage/vault.js";
import type { FirewallConfig, Transaction } from "../src/core/types.js";

// DONE_CRITERIA criterion 9 targets: >=100 txns/sec, seal <5s, API <500ms.
const MIN_TXNS_PER_SEC = 100;
const MAX_SEAL_MS = 5_000;
const MAX_API_MS = 500;

function isolatedConfig(root: string, threshold: number): FirewallConfig {
  const base = loadConfig(join(process.cwd(), "config/firewall.json"));
  return {
    ...base,
    rules: {
      ...base.rules,
      amount_threshold_zar: threshold,
      velocity: { max_transactions: 1_000_000, window_seconds: 60 },
      geo_blocklist: [],
      anomaly_score_threshold: 1,
    },
    storage: {
      vault_dir: root,
      ledger_file: join(root, "ledger.json"),
      audit_log: join(root, "ai-audit.jsonl"),
      alerts_dir: join(root, "alerts"),
      invoices_dir: join(root, "invoices"),
      sealed_dir: join(root, "sealed"),
      evidence_dir: join(root, "evidence"),
      findings_dir: join(root, "findings"),
    },
  };
}

function syntheticTxns(n: number): Transaction[] {
  const base = new Date("2026-07-06T14:30:00Z").getTime();
  const out: Transaction[] = [];
  for (let i = 0; i < n; i++) {
    out.push({
      txn_id: `TXN-PERF-${i}`,
      account_id: `AC-${i}`,
      amount: 1000 + (i % 100),
      currency: "ZAR",
      timestamp: new Date(base + i * 1000).toISOString(),
      country: "ZA",
      channel: "EFT",
    });
  }
  return out;
}

describe("performance benchmarks (DONE_CRITERIA criterion 9)", () => {
  const root = mkdtempSync(join(tmpdir(), "vo-fw-perf-"));
  // Threshold set absurdly high so no alert/seal path runs during the
  // throughput measurement — this measures the monitoring hot path only.
  const config = isolatedConfig(root, 1e12);
  ensureVault(config);
  const firewall = new FraudFirewall(config);

  after(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it(`processes >= ${MIN_TXNS_PER_SEC} txns/second through monitor`, async () => {
    const txns = syntheticTxns(5_000);
    const start = performance.now();
    const result = await firewall.monitor(txns);
    const elapsed = performance.now() - start;
    const perSec = (txns.length / elapsed) * 1000;
    assert.equal(result.alert, null);
    assert.ok(
      perSec >= MIN_TXNS_PER_SEC,
      `throughput ${perSec.toFixed(0)} txns/s below ${MIN_TXNS_PER_SEC}`,
    );
  });

  it(`seals a document in under ${MAX_SEAL_MS} ms`, async () => {
    const start = performance.now();
    await firewall.sealDocument({
      documentReference: "PERF-DOC-1",
      title: "Performance benchmark document",
      bodyText: demoTransactions().map((t) => `${t.txn_id} ${t.amount}`).join("\n"),
    });
    const elapsed = performance.now() - start;
    assert.ok(elapsed < MAX_SEAL_MS, `seal took ${elapsed.toFixed(0)} ms`);
  });

  it(`answers an authenticated API call in under ${MAX_API_MS} ms`, async () => {
    const apiRoot = mkdtempSync(join(tmpdir(), "vo-fw-perf-api-"));
    const apiConfig = isolatedConfig(apiRoot, 1e12);
    ensureVault(apiConfig);
    const key = createApiKey(apiConfig, "analyst");
    const server = startServer(new FraudFirewall(apiConfig));
    try {
      const start = performance.now();
      const res = await fetch(`${server.url}/v1/credits`, {
        headers: { Authorization: `Bearer ${key.key}` },
      });
      const elapsed = performance.now() - start;
      assert.equal(res.status, 200);
      assert.ok(elapsed < MAX_API_MS, `API call took ${elapsed.toFixed(0)} ms`);
    } finally {
      await server.close();
      rmSync(apiRoot, { recursive: true, force: true });
    }
  });
});
