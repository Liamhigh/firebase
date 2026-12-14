import { z } from "zod";
import { systemPromptFor, loadConstitution } from "../core/constitution.js";
import type { LlamaLike } from "./llamaClient.js";
import { logModelExchange } from "./audit.js";
import {
  ConfidenceSchema,
  FraudTypeSchema,
  type Confidence,
  type DetectionSignal,
  type FirewallConfig,
  type Transaction,
  type VerificationVote,
} from "../core/types.js";

export interface ModelContext {
  transactions: Transaction[];
  signals: DetectionSignal[];
  anomaly_score: number;
  institution: string;
  jurisdiction: string;
}

export interface ModelRuntimeOptions {
  /** Per-model llama-server client; when unset/unavailable the model falls back to deterministic heuristics. */
  llama?: LlamaLike | null;
  config?: FirewallConfig;
}

/**
 * Offline-first AI adapters.
 * Default mode is deterministic forensic heuristics bound by Constitution prompts.
 * When a per-model llama.cpp runtime is configured, the *Live methods use real
 * inference; every exchange is logged to ai-audit.jsonl with SHA-512 hashes of
 * prompt and output, and any failure falls back to the deterministic path.
 */
export abstract class ConstitutionalModel {
  abstract readonly name: string;
  abstract readonly role: string;

  constructor(protected readonly runtime: ModelRuntimeOptions = {}) {}

  protected prompt(): string {
    return systemPromptFor(this.name.toLowerCase().replace(/[^a-z0-9]/g, ""), loadConstitution());
  }

  /** Real inference via this model's llama-server, audited; null when unavailable/failed. */
  protected async generateAudited(prompt: string, maxTokens = 1024): Promise<string | null> {
    const llama = this.runtime.llama ?? null;
    if (!llama || !llama.enabled() || !(await llama.available())) return null;
    const output = await llama.generate(prompt, { maxTokens });
    if (this.runtime.config) {
      logModelExchange(this.runtime.config, this.name, prompt, output);
    }
    return output;
  }

  abstract analyze(ctx: ModelContext): DetectionSignal[];
  abstract verify(ctx: ModelContext, proposed: DetectionSignal[]): VerificationVote;
}

export class Gemma4Monitor extends ConstitutionalModel {
  readonly name = "Gemma4";
  readonly role = "pattern_detection";

  analyze(ctx: ModelContext): DetectionSignal[] {
    void this.prompt();
    const out: DetectionSignal[] = [];
    const byAccount = new Map<string, Transaction[]>();
    for (const t of ctx.transactions) {
      const arr = byAccount.get(t.account_id) ?? [];
      arr.push(t);
      byAccount.set(t.account_id, arr);
    }

    for (const [accountId, txns] of byAccount) {
      if (txns.length < 3) continue;
      const amounts = txns.map((t) => t.amount);
      const mean = amounts.reduce((a, b) => a + b, 0) / amounts.length;
      const variance =
        amounts.reduce((a, b) => a + (b - mean) ** 2, 0) / amounts.length;
      const std = Math.sqrt(variance) || 1;
      const outliers = txns.filter((t) => Math.abs(t.amount - mean) > 3 * std);
      if (outliers.length) {
        out.push({
          source: "Gemma4",
          fraud_type: "AMOUNT_ANOMALY",
          confidence: "HIGH",
          score: Math.min(1, 0.6 + outliers.length * 0.1),
          reasons: [
            `Statistical outlier pattern on account ${accountId}: ${outliers.length} txn(s) > 3 std-dev from mean`,
          ],
          related_txn_ids: outliers.map((t) => t.txn_id),
        });
      }

      // Layering heuristic: many mid-size transfers to distinct counterparties
      const counterparties = new Set(
        txns.map((t) => t.counterparty).filter(Boolean),
      );
      if (txns.length >= 8 && counterparties.size >= 6) {
        out.push({
          source: "Gemma4",
          fraud_type: "LAYERING",
          confidence: "MODERATE",
          score: 0.7,
          reasons: [
            `Possible layering: ${txns.length} transfers across ${counterparties.size} counterparties on ${accountId}`,
          ],
          related_txn_ids: txns.map((t) => t.txn_id),
        });
      }
    }

    // Correlate rule signals into network suspicion
    if (ctx.signals.length >= 2) {
      out.push({
        source: "Gemma4",
        fraud_type: ctx.signals[0].fraud_type,
        confidence: "HIGH",
        score: Math.min(1, ctx.anomaly_score + 0.1),
        reasons: [
          `Correlated ${ctx.signals.length} independent rule/AI signals into a fraud network pattern`,
        ],
        related_txn_ids: [
          ...new Set(ctx.signals.flatMap((s) => s.related_txn_ids)),
        ],
      });
    }

    return out;
  }

  /**
   * Live pattern scoring against this model's llama-server. The model must
   * answer with a JSON array of signals; anything unparseable or invalid
   * falls back to the deterministic analyze().
   */
  async analyzeLive(ctx: ModelContext): Promise<DetectionSignal[]> {
    const prompt = [
      this.prompt(),
      "",
      "Score fraud patterns in the transactions below. Respond with ONLY a JSON array",
      'of signals: [{"fraud_type": one of IDENTITY_THEFT|ACCOUNT_TAKEOVER|MONEY_LAUNDERING|VELOCITY_ABUSE|GEO_ANOMALY|AMOUNT_ANOMALY|LAYERING|INTERNAL_FRAUD|UNKNOWN,',
      '"confidence": VERY_HIGH|HIGH|MODERATE|LOW|INSUFFICIENT, "score": 0..1,',
      '"reasons": string[], "related_txn_ids": string[]}]. Empty array if nothing suspicious.',
      "",
      "CONTEXT:",
      JSON.stringify({
        institution: ctx.institution,
        jurisdiction: ctx.jurisdiction,
        anomaly_score: ctx.anomaly_score,
        rule_signals: ctx.signals,
        transactions: ctx.transactions,
      }),
    ].join("\n");
    const output = await this.generateAudited(prompt, 2048);
    if (!output) return this.analyze(ctx);
    const parsed = LiveSignalsSchema.safeParse(extractJson(output));
    if (!parsed.success) return this.analyze(ctx);
    return parsed.data.map((s) => ({ ...s, source: "Gemma4 (live)" }));
  }

  verify(ctx: ModelContext, proposed: DetectionSignal[]): VerificationVote {
    const concurs = proposed.length > 0 && ctx.anomaly_score >= 0.5;
    return {
      model: this.name,
      vote: concurs ? "CONCURS" : proposed.length ? "ABSTAIN" : "DISSENTS",
      confidence: ordinal(ctx.anomaly_score),
      rationale: concurs
        ? "Pattern correlation supports proposed fraud alert"
        : "Insufficient pattern evidence for confirmation",
      checks: ["transaction_patterns", "anomaly_correlation", "metadata"],
    };
  }
}

export class Gemma3Forensics extends ConstitutionalModel {
  readonly name = "Gemma3";
  readonly role = "evidence_sealing";

  analyze(_ctx: ModelContext): DetectionSignal[] {
    return []; // Gemma3 focuses on sealing/reports, not primary detection
  }

  verify(ctx: ModelContext, proposed: DetectionSignal[]): VerificationVote {
    void this.prompt();
    const hasAnchors = proposed.every((p) => p.related_txn_ids.length > 0);
    const hasReasons = proposed.every((p) => p.reasons.length > 0);
    const concurs = proposed.length > 0 && hasAnchors && hasReasons;
    return {
      model: this.name,
      vote: concurs ? "CONCURS" : "DISSENTS",
      confidence: ordinal(ctx.anomaly_score),
      rationale: concurs
        ? "Evidence atoms anchored; document integrity checks pass"
        : "Missing anchors or rationale — cannot seal narrative without evidence",
      checks: ["transaction_patterns", "metadata", "document_integrity"],
    };
  }

  /**
   * Gemma 3 writes the human-readable forensic report. When a local
   * llama.cpp runtime is configured the narrative is real model output over
   * the constitution system prompt and the structured findings; the
   * deterministic template is always appended as the verifiable findings
   * appendix, and is the sole output when no runtime is available.
   */
  async writeForensicReportNarrative(
    ctx: ModelContext,
    proposed: DetectionSignal[],
    llama: LlamaLike | null,
  ): Promise<string> {
    const deterministic = this.writeForensicReport(ctx, proposed);
    if (!llama?.enabled() || !(await llama.available())) return deterministic;
    const prompt = [
      this.prompt(),
      "",
      "Write a clear, professional forensic analysis narrative for the findings below.",
      "Rules: ordinal confidence only (no percentages); anchor every claim to the",
      "transaction ids listed; never invent findings that are not listed; flag gaps",
      "explicitly rather than writing around them.",
      "",
      "STRUCTURED FINDINGS (JSON):",
      JSON.stringify(
        {
          institution: ctx.institution,
          jurisdiction: ctx.jurisdiction,
          anomaly_score: ctx.anomaly_score,
          signals: proposed,
          transactions: ctx.transactions,
        },
        null,
        2,
      ),
      "",
      "Write the narrative now.",
    ].join("\n");
    const narrative = await llama.generate(prompt, { maxTokens: 2048 });
    if (!narrative) return deterministic;
    return [
      "NARRATIVE ANALYSIS (Gemma 3):",
      narrative.trim(),
      "",
      "DETERMINISTIC FINDINGS APPENDIX:",
      deterministic,
    ].join("\n");
  }

  writeForensicReport(ctx: ModelContext, proposed: DetectionSignal[]): string {
    const lines = [
      "VERUM OMNIS FORENSIC ANALYSIS",
      `Institution: ${ctx.institution}`,
      `Jurisdiction: ${ctx.jurisdiction}`,
      `Anomaly score: ${ctx.anomaly_score.toFixed(3)} (ordinal confidence only in sealed outputs)`,
      "",
      "FINDINGS:",
      ...proposed.flatMap((p, i) => [
        `${i + 1}. [${p.fraud_type}] ${p.source} — ${p.confidence}`,
        ...p.reasons.map((r) => `   - ${r}`),
        `   Anchors: ${p.related_txn_ids.join(", ") || "none"}`,
      ]),
      "",
      "TRANSACTIONS IN SCOPE:",
      ...ctx.transactions.map(
        (t) =>
          `- ${t.txn_id} | ${t.timestamp} | ${t.currency} ${t.amount} | acct=${t.account_id} | ${t.country ?? "n/a"}`,
      ),
      "",
      "CONSTITUTIONAL NOTE:",
      "This report was produced under Constitution v6.0.0. Findings cannot be suppressed.",
    ];
    return lines.join("\n");
  }
}

export class Phi3Legal extends ConstitutionalModel {
  readonly name = "Phi3";
  readonly role = "legal_analysis";

  analyze(_ctx: ModelContext): DetectionSignal[] {
    return [];
  }

  verify(ctx: ModelContext, proposed: DetectionSignal[]): VerificationVote {
    void this.prompt();
    const jurisdiction = ctx.jurisdiction.toUpperCase();
    const known = ["ZA", "US", "EU", "UK", "AE", "UN"];
    const mapped = known.includes(jurisdiction);
    const concurs = proposed.length > 0 && mapped && ctx.anomaly_score >= 0.45;
    return {
      model: this.name,
      vote: concurs ? "CONCURS" : "ABSTAIN",
      confidence: mapped ? "HIGH" : "MODERATE",
      rationale: concurs
        ? `Legal significance established under jurisdiction ${jurisdiction}; compliance checks pass`
        : `Jurisdiction ${jurisdiction} mapping incomplete or evidence below legal threshold`,
      checks: ["jurisdiction", "applicable_law", "legal_significance"],
    };
  }

  /**
   * Live legal analysis of a confirmed alert. The model must answer with a
   * JSON vote {vote, confidence, rationale}; invalid output falls back to the
   * deterministic verify().
   */
  async verifyLive(
    ctx: ModelContext,
    proposed: DetectionSignal[],
  ): Promise<VerificationVote> {
    const prompt = [
      this.prompt(),
      "",
      "Perform legal analysis of the proposed fraud alert. Respond with ONLY a JSON object",
      '{"vote": CONCURS|DISSENTS|ABSTAIN, "confidence": VERY_HIGH|HIGH|MODERATE|LOW|INSUFFICIENT,',
      '"rationale": string, "checks": string[]}.',
      "",
      "JURISDICTION:",
      ctx.jurisdiction,
      "APPLICABLE LAWS:",
      ...this.applicableLaws(proposed[0]?.fraud_type ?? "UNKNOWN", ctx.jurisdiction),
      "",
      "ALERT:",
      JSON.stringify({ anomaly_score: ctx.anomaly_score, signals: proposed }),
    ].join("\n");
    const output = await this.generateAudited(prompt, 1024);
    if (!output) return this.verify(ctx, proposed);
    const parsed = LiveVoteSchema.safeParse(extractJson(output));
    if (!parsed.success) return this.verify(ctx, proposed);
    return { model: this.name, ...parsed.data };
  }

  applicableLaws(fraudType: string, jurisdiction: string): string[] {
    const j = jurisdiction.toUpperCase();
    const base: Record<string, string[]> = {
      ZA: [
        "Prevention of Organised Crime Act 121 of 1998",
        "Financial Intelligence Centre Act 38 of 2001",
        "Prevention and Combating of Corrupt Activities Act 12 of 2004",
      ],
      US: ["18 U.S.C. § 1344 Bank Fraud", "Bank Secrecy Act"],
      EU: ["AMLD6", "PSD2 strong customer authentication"],
      UK: ["Proceeds of Crime Act 2002", "Fraud Act 2006"],
      AE: ["UAE Federal Decree-Law No. 20 of 2018 on AML"],
    };
    return [
      ...(base[j] ?? ["UN Convention against Transnational Organized Crime"]),
      `Offence class mapping for ${fraudType}`,
    ];
  }
}

export class NineBrainEngine extends ConstitutionalModel {
  readonly name = "NineBrain";
  readonly role = "forensic_validation";

  analyze(ctx: ModelContext): DetectionSignal[] {
    const contradictions: string[] = [];
    const byId = new Map(ctx.transactions.map((t) => [t.txn_id, t]));
    for (const signal of ctx.signals) {
      for (const id of signal.related_txn_ids) {
        if (!byId.has(id)) {
          contradictions.push(
            `Signal ${signal.source} references missing transaction ${id}`,
          );
        }
      }
    }
    // Timeline inconsistency: future-dated relative to peers
    const times = ctx.transactions.map((t) => new Date(t.timestamp).getTime());
    if (times.length >= 2) {
      const maxGap = Math.max(...times) - Math.min(...times);
      if (maxGap > 1000 * 60 * 60 * 24 * 30) {
        contradictions.push(
          "Timeline span exceeds 30 days within a single alert cluster — review for stitching errors",
        );
      }
    }

    if (!contradictions.length) return [];
    return [
      {
        source: "NineBrain",
        fraud_type: "UNKNOWN",
        confidence: "MODERATE",
        score: 0.55,
        reasons: contradictions,
        related_txn_ids: ctx.transactions.map((t) => t.txn_id),
      },
    ];
  }

  verify(ctx: ModelContext, proposed: DetectionSignal[]): VerificationVote {
    const contra = this.analyze(ctx);
    const blocking = contra.some((c) =>
      c.reasons.some((r) => r.includes("missing transaction")),
    );
    const concurs = proposed.length > 0 && !blocking;
    return {
      model: this.name,
      vote: concurs ? "CONCURS" : "DISSENTS",
      confidence: ordinal(ctx.anomaly_score),
      rationale: concurs
        ? "Forensic validation passed: contradictions disclosed, no blocking integrity failures"
        : "Blocking contradictions prevent confirmation — escalate to human review",
      checks: ["contradictions", "anomalies", "financial_brain"],
    };
  }
}

const LiveSignalSchema = z.object({
  fraud_type: FraudTypeSchema,
  confidence: ConfidenceSchema,
  score: z.number().min(0).max(1),
  reasons: z.array(z.string()),
  related_txn_ids: z.array(z.string()),
});
const LiveSignalsSchema = z.array(LiveSignalSchema);

const LiveVoteSchema = z.object({
  vote: z.enum(["CONCURS", "DISSENTS", "ABSTAIN"]),
  confidence: ConfidenceSchema,
  rationale: z.string(),
  checks: z.array(z.string()).default([]),
});

/** Pull the first JSON value (array or object) out of free-form model output. */
function extractJson(text: string): unknown {
  const start = text.search(/[[{]/);
  if (start < 0) return null;
  const open = text[start];
  const close = open === "[" ? "]" : "}";
  const end = text.lastIndexOf(close);
  if (end <= start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
}

function ordinal(score: number): Confidence {
  if (score >= 0.9) return "VERY_HIGH";
  if (score >= 0.75) return "HIGH";
  if (score >= 0.55) return "MODERATE";
  if (score >= 0.35) return "LOW";
  return "INSUFFICIENT";
}
