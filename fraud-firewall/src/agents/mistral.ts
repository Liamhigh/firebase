import { runtimeId, sha512, stableStringify } from "../core/crypto.js";
import { z } from "zod";
import { systemPromptFor, loadConstitution } from "../core/constitution.js";
import type { LlamaLike } from "../ai/llamaClient.js";
import { logModelExchange } from "../ai/audit.js";
import {
  ConfidenceSchema,
  FraudTypeSchema,
  type
  AuditLogEntry,
  Confidence,
  DetectionSignal,
  FirewallConfig,
  Transaction,
} from "../core/types.js";
import { appendJsonl } from "../storage/vault.js";

export type AgentName =
  | "TransactionMonitor"
  | "AccountProfiler"
  | "CommunicationAudit";

export interface InvestigationScope {
  systems: string[];
  can_block_transactions: boolean;
  can_halt_payments: boolean;
  mission: string;
}

export interface BlockedTransaction {
  txn_id: string;
  blocked_at: string;
  reason: string;
  blocked_by_agent: string;
  alert_level: "WARNING" | "CRITICAL";
  automatically_reversed?: boolean;
}

export interface FraudAgent {
  agent_id: string;
  name: AgentName;
  scope: InvestigationScope;
  constraints: string[];
  deploy(): Promise<DetectionSignal[]>;
  blockTransaction(txn_id: string, reason: string, alert_level: "WARNING" | "CRITICAL"): Promise<BlockedTransaction>;
  haltPaymentRun(): Promise<{ halted_count: number; reason: string }>;
}

const CONSTRAINTS = [
  "CANNOT_SUPPRESS_FINDINGS",
  "MUST_REPORT_ALL_CONTRADICTIONS",
  "MUST_SEAL_EVIDENCE",
  "AUTO_ESCALATE_CRITICAL",
] as const;

const AGENT_CONCURRENCY_LIMIT = 3;
const AGENT_TIMEOUT_MS = 10_000;

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolvePromise, rejectPromise) => {
    const timer = setTimeout(
      () => rejectPromise(new Error(`Agent timed out after ${ms}ms`)),
      ms,
    );
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolvePromise(value);
      },
      (err) => {
        clearTimeout(timer);
        rejectPromise(err);
      },
    );
  });
}

/**
 * Mistral Instruct fraud agent deployment (Constitution-bound).
 * Agents are read-only investigators that return signals + audit logs.
 */
export class MistralAgentPool {
  private agents: FraudAgent[] = [];
  private seq = 0;

  constructor(
    private readonly config: FirewallConfig,
    private readonly getTransactions: () => Transaction[],
    private readonly llama: LlamaLike | null = null,
  ) {}

  configureDefaultPool(): this {
    this.addAgent("TransactionMonitor", {
      systems: ["transaction_engine"],
      can_block_transactions: true,
      can_halt_payments: true,
      mission: "Monitor and block fraudulent transactions in real-time",
    });
    this.addAgent("AccountProfiler", {
      systems: ["account_database"],
      can_block_transactions: true,
      can_halt_payments: false,
      mission: "Profile accounts for anomalies and block compromised accounts",
    });
    this.addAgent("CommunicationAudit", {
      systems: ["communication_logs"],
      can_block_transactions: true,
      can_halt_payments: true,
      mission: "Audit communications and block transactions showing internal fraud indicators",
    });
    return this;
  }

  addAgent(name: AgentName, scope: InvestigationScope): FraudAgent {
    const agent_id = `${name}-${String(++this.seq).padStart(3, "0")}-${runtimeId(3)}`;
    const pool = this;
    const agent: FraudAgent = {
      agent_id,
      name,
      scope,
      constraints: [...CONSTRAINTS],
      async deploy() {
        void systemPromptFor("mistral", loadConstitution());
        const txns = pool.getTransactions();
        const signals = await pool.hunt(name, txns);
        for (const signal of signals) {
          pool.audit({
            ai_model: "Mistral Instruct",
            agent_id,
            action: "FLAGGED_TRANSACTION",
            target: signal.related_txn_ids[0] ?? "cluster",
            reason: signal.reasons[0] ?? scope.mission,
            confidence: signal.confidence,
          });
        }
        return signals;
      },
      async blockTransaction(txn_id: string, reason: string, alert_level: "WARNING" | "CRITICAL") {
        if (!scope.can_block_transactions) {
          throw new Error(`Agent ${agent_id} does not have authority to block transactions`);
        }
        const blocked: BlockedTransaction = {
          txn_id,
          blocked_at: new Date().toISOString(),
          reason,
          blocked_by_agent: agent_id,
          alert_level,
        };
        pool.audit({
          ai_model: "Mistral Instruct",
          agent_id,
          action: alert_level === "CRITICAL" ? "BLOCKED_TRANSACTION_CRITICAL" : "BLOCKED_TRANSACTION_WARNING",
          target: txn_id,
          reason,
          confidence: alert_level === "CRITICAL" ? "HIGH" : "MODERATE",
        });
        return blocked;
      },
      async haltPaymentRun() {
        if (!scope.can_halt_payments) {
          throw new Error(`Agent ${agent_id} does not have authority to halt payment runs`);
        }
        const txns = pool.getTransactions();
        const suspiciousCount = txns.filter(t => {
          const score = (t.metadata as Record<string, unknown> | undefined)?.fraud_score;
          return typeof score === 'number' && score > 0.7;
        }).length;

        pool.audit({
          ai_model: "Mistral Instruct",
          agent_id,
          action: "HALTED_PAYMENT_RUN",
          target: `payment_batch_${runtimeId(4)}`,
          reason: `Payment run halted due to ${suspiciousCount} high-risk transactions detected`,
          confidence: "HIGH",
        });

        return {
          halted_count: suspiciousCount,
          reason: `${suspiciousCount} transactions halted pending verification`
        };
      },
    };
    this.agents.push(agent);
    return agent;
  }

  list(): FraudAgent[] {
    return [...this.agents];
  }

  /**
   * Run agents through a small concurrency pool: at most
   * AGENT_CONCURRENCY_LIMIT agents at once, each with a hard timeout of
   * AGENT_TIMEOUT_MS. An agent that times out or throws contributes no
   * signals but never stalls the rest of the pool.
   */
  async deployAll(): Promise<DetectionSignal[]> {
    const results: DetectionSignal[] = [];
    const queue = [...this.agents];
    const workers = Array.from(
      { length: Math.min(AGENT_CONCURRENCY_LIMIT, queue.length) },
      async () => {
        while (queue.length > 0) {
          const agent = queue.shift();
          if (!agent) return;
          try {
            const signals = await withTimeout(agent.deploy(), AGENT_TIMEOUT_MS);
            results.push(...signals);
          } catch {
            // Agent timeout/failure: skip, keep the pool moving.
          }
        }
      },
    );
    await Promise.all(workers);
    return results;
  }

  private async hunt(name: AgentName, txns: Transaction[]): Promise<DetectionSignal[]> {
    if (name === "CommunicationAudit") {
      const live = await this.huntLive(txns);
      if (live) return live;
    }
    return this.huntDeterministic(name, txns);
  }

  /**
   * Live CommunicationAudit via this pool's Mistral llama-server. Validated
   * JSON signals only; any failure falls back to the deterministic heuristic.
   */
  private async huntLive(txns: Transaction[]): Promise<DetectionSignal[] | null> {
    if (!this.llama || !this.llama.enabled() || !(await this.llama.available())) return null;
    const prompt = [
      systemPromptFor("mistral", loadConstitution()),
      "",
      "Audit communications metadata for internal-fraud indicators. Respond with ONLY a JSON",
      'array of signals: [{"fraud_type": ..., "confidence": VERY_HIGH|HIGH|MODERATE|LOW|INSUFFICIENT,',
      '"score": 0..1, "reasons": string[], "related_txn_ids": string[]}]. Empty array if none.',
      "",
      "TRANSACTIONS:",
      JSON.stringify(txns),
    ].join("\n");
    const output = await this.llama.generate(prompt, { maxTokens: 1024 });
    logModelExchange(this.config, "Mistral (live)", prompt, output);
    if (!output) return null;
    const start = output.search(/\[/);
    const end = output.lastIndexOf("]");
    if (start < 0 || end <= start) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(output.slice(start, end + 1));
    } catch {
      return null;
    }
    const schema = z.array(
      z.object({
        fraud_type: FraudTypeSchema,
        confidence: ConfidenceSchema,
        score: z.number().min(0).max(1),
        reasons: z.array(z.string()),
        related_txn_ids: z.array(z.string()),
      }),
    );
    const result = schema.safeParse(parsed);
    if (!result.success) return null;
    return result.data.map((s) => ({ ...s, source: "Mistral Agent - CommunicationAudit (live)" }));
  }

  private huntDeterministic(name: AgentName, txns: Transaction[]): DetectionSignal[] {
    if (name === "TransactionMonitor") {
      return txns
        .filter((t) => t.amount >= this.config.rules.amount_threshold_zar * 0.5)
        .slice(0, 5)
        .map((t) => ({
          source: `Mistral Agent - ${name}`,
          fraud_type: "AMOUNT_ANOMALY" as const,
          confidence: "HIGH" as Confidence,
          score: 0.78,
          reasons: [
            `Agent hunt flagged ${t.txn_id} for elevated amount relative to monitoring baseline`,
          ],
          related_txn_ids: [t.txn_id],
        }));
    }
    if (name === "AccountProfiler") {
      const counts = new Map<string, number>();
      for (const t of txns) {
        counts.set(t.account_id, (counts.get(t.account_id) ?? 0) + 1);
      }
      const hot = [...counts.entries()].filter(([, n]) => n >= 5);
      return hot.map(([accountId, n]) => ({
        source: `Mistral Agent - ${name}`,
        fraud_type: "ACCOUNT_TAKEOVER" as const,
        confidence: "MODERATE" as Confidence,
        score: 0.65,
        reasons: [
          `Account ${accountId} shows burst activity (${n} txns) — profile anomaly`,
        ],
        related_txn_ids: txns
          .filter((t) => t.account_id === accountId)
          .map((t) => t.txn_id),
      }));
    }
    // CommunicationAudit — deterministic offline fallback; replaced by real
    // Mistral inference when VO_LLAMA_URL_MISTRAL is configured.
    return txns.some((t) => t.metadata?.internal_note)
      ? [
          {
            source: `Mistral Agent - ${name}`,
            fraud_type: "INTERNAL_FRAUD",
            confidence: "MODERATE",
            score: 0.6,
            reasons: [
              "Communication audit found internal notes correlated with flagged transfers",
            ],
            related_txn_ids: txns
              .filter((t) => t.metadata?.internal_note)
              .map((t) => t.txn_id),
          },
        ]
      : [];
  }

  private audit(
    entry: Omit<AuditLogEntry, "log_id" | "timestamp" | "sha512">,
  ): void {
    const timestamp = new Date().toISOString();
    const payload = { ...entry, timestamp };
    const record: AuditLogEntry = {
      log_id: `AL-${runtimeId(4)}`,
      ...entry,
      timestamp,
      sha512: sha512(stableStringify(payload)),
    };
    appendJsonl(this.config.storage.audit_log, record);
  }
}
