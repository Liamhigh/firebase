import type {
  DetectionSignal,
  FirewallConfig,
  FraudAlert,
  FraudType,
  Transaction,
  Confidence,
} from "../core/types.js";
import {
  makeAlertId,
  makeCaseReference,
} from "../core/crypto.js";
import { RuleEngine } from "./rules.js";
import { buildCourtReadyReport } from "./reportBuilder.js";
import {
  checkForRuleUpdate,
  loadCachedRules,
  rulesCachePath,
  type RuleManifestFetcher,
} from "../core/ruleUpdate.js";
import { Gemma3Forensics, Gemma4Monitor, Phi3Legal } from "../ai/models.js";
import { GuardianChat, type ChatReply } from "../ai/chat.js";
import { LlamaCppClient, llamaClientForModel, type LlamaLike } from "../ai/llamaClient.js";
import {
  loadPublishedManifest,
  publishRules,
  type PublishOptions,
} from "../core/rulePublisher.js";
import { TripleAiConsensus } from "../ai/consensus.js";
import { MistralAgentPool } from "../agents/mistral.js";
import { DocumentSealingService } from "../core/sealing.js";
import { generateCommissionInvoice } from "../core/commission.js";
import { NotificationService } from "../notifications/email.js";
import { SealCreditLedgerService, SealCreditError } from "../core/sealCredits.js";
import { ForensicEngine } from "../forensics/engine.js";
import {
  alertPath,
  ensureVault,
  findingsPath,
  invoicePath,
  readJson,
  sealedPath,
  writeJson,
} from "../storage/vault.js";
import type { Contradiction } from "../core/types.js";

export interface MonitorResult {
  alert: FraudAlert | null;
  signals: DetectionSignal[];
  invoice_path?: string;
  bank_email_path?: string;
  verum_email_path?: string;
  sealed_pdf_path?: string;
  human_review?: boolean;
  message: string;
}

/** Optional wiring for the signed rule-update client (core/ruleUpdate.ts). */
export interface FraudFirewallOptions {
  /** Manifest URL override (defaults to $VO_RULE_MANIFEST_URL or the live worker). */
  ruleManifestUrl?: string;
  /** Injectable manifest fetcher — tests never touch the network. */
  ruleFetcher?: RuleManifestFetcher;
  /** Set false to disable the background refresh (default: enabled). */
  autoUpdateRules?: boolean;
  /** Fetch timeout in ms (default 10s). */
  ruleUpdateTimeoutMs?: number;
  /** Pinned-key override — tests pin their own generated RSA-4096 key. */
  rulePublicKeyDerB64?: string;
  /** Quiet logger for rule-update notes. Defaults to single-line console.warn. */
  log?: (message: string) => void;
  /**
   * Local llama.cpp client for the Gemma 3 hybrid pipeline. Defaults to a
   * client configured from VO_LLAMA_URL; pass null to force pure
   * deterministic mode, or a stub in tests.
   */
  llama?: LlamaLike | null;
  /** Per-model runtime clients (default: from VO_LLAMA_URL_<MODEL> env). */
  llamaPhi3?: LlamaLike | null;
  llamaGemma4?: LlamaLike | null;
  llamaMistral?: LlamaLike | null;
}

export class FraudFirewall {
  private readonly rules: RuleEngine;
  private readonly gemma4: Gemma4Monitor;
  private readonly gemma3: Gemma3Forensics;
  private readonly phi3: Phi3Legal;
  private readonly consensus: TripleAiConsensus;
  private readonly sealing: DocumentSealingService;
  private readonly notifications: NotificationService;
  private readonly credits: SealCreditLedgerService;
  private readonly agents: MistralAgentPool;
  private readonly llama: LlamaLike | null;
  private readonly forensics: ForensicEngine;
  private readonly guardianChat = new GuardianChat();
  private readonly buffer: Transaction[] = [];
  private alertSeq = 0;
  private caseSeq = 0;

  constructor(
    private readonly config: FirewallConfig,
    options: FraudFirewallOptions = {},
  ) {
    ensureVault(config);
    this.rules = new RuleEngine(config);
    // Signed rule updates: start from the last signature-verified cache
    // (offline-safe), then refresh in the background. Neither path ever
    // blocks or throws — unverified/stale packages are never applied.
    const cachePath = rulesCachePath(config.storage.vault_dir);
    const cached = loadCachedRules(cachePath, options.rulePublicKeyDerB64);
    if (cached) this.rules.updateRules(cached.package);
    if (options.autoUpdateRules !== false) {
      void this.refreshRulesInBackground(cachePath, options);
    }
    // One llama-server per model, each with its own VO_LLAMA_URL_<MODEL>;
    // every model falls back to deterministic heuristics when its server is down.
    this.llama = options.llama !== undefined ? options.llama : llamaClientForModel("gemma3");
    const llamaGemma4 = options.llamaGemma4 ?? llamaClientForModel("gemma4");
    const llamaPhi3 = options.llamaPhi3 ?? llamaClientForModel("phi3");
    const llamaMistral = options.llamaMistral ?? llamaClientForModel("mistral");
    this.gemma4 = new Gemma4Monitor({ llama: llamaGemma4, config });
    this.gemma3 = new Gemma3Forensics();
    this.phi3 = new Phi3Legal({ llama: llamaPhi3, config });
    this.consensus = new TripleAiConsensus({ phi3Llama: llamaPhi3, config });
    this.sealing = new DocumentSealingService(config);
    this.notifications = new NotificationService(config);
    this.credits = new SealCreditLedgerService(config);
    this.agents = new MistralAgentPool(config, () => [...this.buffer], llamaMistral).configureDefaultPool();
    this.forensics = new ForensicEngine(config, { llama: this.llama });
  }

  /** Ingest an evidence document for forensic extraction (spec §4.1). */
  ingestEvidence(doc: unknown) {
    return this.forensics.ingest(doc);
  }

  listEvidence() {
    return this.forensics.listEvidence();
  }

  /** Extract evidence atoms + contradictions from documents (spec §4.2/§4.3). */
  extractEvidence(opts: { documents?: unknown[]; seal?: boolean } = {}) {
    return this.forensics.extract(opts);
  }

  /** G3-raised candidates awaiting promotion or rejection (GHRP two-tier rule). */
  listG3Candidates() {
    return this.forensics.candidates.list();
  }

  /** Promote a G3 candidate — its proposition pair becomes an engine rule. */
  promoteG3Candidate(candidateId: string, method?: string) {
    const promoted = this.forensics.candidates.promote(candidateId, method);
    // Hub role: when a signing key is provisioned, every promotion refreshes
    // the published manifest so the whole fleet picks up the new rule on its
    // next update check. Fire-and-forget; a missing key just skips publishing.
    void publishRules(this.config, this.forensics.candidates, { llama: this.llama }).catch(
      () => undefined,
    );
    return promoted;
  }

  /** Publish the current promoted rules as a signed manifest (website hub). */
  publishRules(options: PublishOptions = {}) {
    return publishRules(this.config, this.forensics.candidates, {
      llama: this.llama,
      ...options,
    });
  }

  /** The manifest currently served to the fleet, or null if never published. */
  publishedRulesManifest() {
    return loadPublishedManifest(this.config);
  }

  /** Reject a G3 candidate — the reason is sealed with the record. */
  rejectG3Candidate(candidateId: string, reason: string) {
    return this.forensics.candidates.reject(candidateId, reason);
  }

  getConfig(): FirewallConfig {
    return this.config;
  }

  /** Version of the downloaded fraud rules currently in force, if any. */
  getRulesVersion(): string | null {
    return this.rules.downloadedRulesVersion;
  }

  /**
   * Fire-and-forget rule refresh: fetch → verify → accept-if-newer → cache,
   * then hot-swap the RuleEngine's downloaded rules. Never throws; failures
   * are logged quietly and the previous rules (or none) keep running.
   */
  private async refreshRulesInBackground(
    cachePath: string,
    options: FraudFirewallOptions,
  ): Promise<void> {
    const log =
      options.log ??
      ((message: string) => console.warn(`[fraud-firewall] ${message}`));
    try {
      const result = await checkForRuleUpdate({
        cachePath,
        manifestUrl: options.ruleManifestUrl,
        fetcher: options.ruleFetcher,
        timeoutMs: options.ruleUpdateTimeoutMs,
        publicKeyDerB64: options.rulePublicKeyDerB64,
        log,
      });
      if (result.kind === "updated") {
        this.rules.updateRules(result.package);
        log(
          `[rule-update] rules updated to v${result.version}` +
            (result.previousVersion ? ` (was v${result.previousVersion})` : ""),
        );
      } else if (result.kind === "current" || result.kind === "cached") {
        this.rules.updateRules(result.package);
      }
      // "none": no verified package anywhere — engine runs bank rules only.
    } catch (err) {
      log(
        `[rule-update] background refresh failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  getCredits() {
    return this.credits.load();
  }

  listAgents() {
    return this.agents.list().map((a) => ({
      agent_id: a.agent_id,
      name: a.name,
      mission: a.scope.mission,
      constraints: a.constraints,
    }));
  }

  /** Ingest a single transaction into the monitoring buffer. */
  ingest(txn: Transaction): void {
    this.buffer.push(txn);
    // Keep a rolling window for velocity analysis
    if (this.buffer.length > 5000) this.buffer.splice(0, this.buffer.length - 5000);
  }

  ingestMany(txns: Transaction[]): void {
    for (const t of txns) this.ingest(t);
  }

  /**
   * Full fraud detection pipeline:
   * rules → Gemma4 → Mistral agents → triple verification → seal → notify
   */
  async monitor(transactions?: Transaction[]): Promise<MonitorResult> {
    const txns = transactions ?? [...this.buffer];
    if (transactions) this.ingestMany(transactions);

    if (txns.length === 0) {
      return { alert: null, signals: [], message: "No transactions to monitor" };
    }

    const ruleResult = this.rules.evaluate(txns);
    const modelCtxBase = {
      transactions: txns,
      signals: ruleResult.signals,
      anomaly_score: ruleResult.anomaly_score,
      institution: this.config.institution.name,
      jurisdiction: this.config.institution.jurisdiction,
    };

    const gemmaSignals = await this.gemma4.analyzeLive(modelCtxBase);
    const agentSignals = await this.agents.deployAll();
    const allSignals = [
      ...ruleResult.signals,
      ...gemmaSignals,
      ...agentSignals,
    ];

    if (allSignals.length === 0) {
      return {
        alert: null,
        signals: [],
        message: "No fraud signals detected",
      };
    }

    const proposed = selectPrimarySignals(allSignals);
    const ctx = {
      ...modelCtxBase,
      signals: allSignals,
      anomaly_score: Math.max(
        ruleResult.anomaly_score,
        ...allSignals.map((s) => s.score),
      ),
    };

    const verification = await this.consensus.verifyLive(ctx, proposed);
    const now = new Date();
    this.alertSeq += 1;
    this.caseSeq += 1;
    const alertId = makeAlertId(now, this.alertSeq);
    const caseRef = makeCaseReference(now, this.caseSeq);
    const primary = proposed[0];
    const fraudAmount = sumRelatedAmount(txns, proposed);
    const confidence = maxConfidence(proposed);

    const auditTrail = [
      {
        model: "Mistral Agent",
        action: "DETECTED",
        timestamp: now.toISOString(),
        detail: agentSignals[0]?.reasons[0],
      },
      {
        model: "Gemma 4",
        action: "PATTERN_ANALYSIS",
        timestamp: now.toISOString(),
        detail: gemmaSignals[0]?.reasons[0],
      },
      {
        model: "Gemma 3",
        action: verification.votes.gemma3.vote === "CONCURS" ? "VERIFIED" : "REVIEW",
        timestamp: now.toISOString(),
        detail: verification.votes.gemma3.rationale,
      },
      {
        model: "Phi-3",
        action: verification.votes.phi3.vote === "CONCURS" ? "VERIFIED" : "REVIEW",
        timestamp: now.toISOString(),
        detail: verification.votes.phi3.rationale,
      },
      {
        model: "9-Brain",
        action:
          verification.votes.nine_brain.vote === "CONCURS" ? "VERIFIED" : "REVIEW",
        timestamp: now.toISOString(),
        detail: verification.votes.nine_brain.rationale,
      },
    ];

    let alert: FraudAlert = {
      alert_id: alertId,
      institution: this.config.institution.name,
      case_reference: caseRef,
      fraud_type: primary.fraud_type,
      fraud_amount: fraudAmount,
      currency: txns[0]?.currency ?? "ZAR",
      commission_20pct: Math.round(fraudAmount * 0.2 * 100) / 100,
      status: verification.status === "CONFIRMED" ? "CONFIRMED" : verification.status === "HUMAN_REVIEW" ? "HUMAN_REVIEW" : "REJECTED",
      confidence,
      detection_method: primary.source,
      verification: {
        gemma3: verification.votes.gemma3.vote,
        phi3: verification.votes.phi3.vote,
        nine_brain: verification.votes.nine_brain.vote,
        quorum: verification.quorum,
      },
      ai_audit_trail: auditTrail,
      evidence_summary: await this.gemma3.writeForensicReportNarrative(ctx, proposed, this.llama),
      contradictions: allSignals
        .filter((s) => s.source === "NineBrain")
        .flatMap((s) => s.reasons),
      timestamp: now.toISOString(),
    };

    if (verification.status !== "CONFIRMED") {
      writeJson(alertPath(this.config, alertId), alert);
      return {
        alert,
        signals: allSignals,
        human_review: verification.status === "HUMAN_REVIEW",
        message: verification.summary,
      };
    }

    // Confirmed → seal evidence (bank-side) + commission invoice (Verum-only)
    const laws = this.phi3.applicableLaws(
      alert.fraud_type,
      this.config.institution.jurisdiction,
    );
    const reportBody = buildCourtReadyReport({
      alert,
      signals: proposed,
      transactions: txns,
      contradictions: alert.contradictions,
      laws,
      votes: verification.votes,
      narrative: alert.evidence_summary,
      institution: this.config.institution.name,
      jurisdiction: this.config.institution.jurisdiction,
    });

    const sealed = await this.sealing.seal({
      documentReference: `VO-FW-${caseRef}`,
      title: `Fraud Detection Report — ${caseRef}`,
      bodyText: reportBody,
      evidencePayload: {
        alert_id: alertId,
        fraud_type: alert.fraud_type,
        related_signals: proposed,
        // Full txn detail stays in bank vault only
        transactions: txns,
      },
      createdAt: now.toISOString(),
      report: {
        subject: this.config.institution.name,
        subtitle: `${alert.fraud_type} — Guardian Fraud Firewall Investigation`,
        caseReference: caseRef,
        jurisdiction: this.config.institution.jurisdiction,
      },
    });

    const invoice = generateCommissionInvoice({
      config: this.config,
      institution: alert.institution,
      caseReference: caseRef,
      fraudAmount: alert.fraud_amount,
      currency: alert.currency,
      seal: sealed.seal,
      generatedAt: now.toISOString(),
    });

    const pdfPath = sealedPath(this.config, sealed.seal.seal_id);
    const verumEmail = this.notifications.buildVerumCommissionEmail(invoice);
    const bankEmail = this.notifications.buildBankEvidenceEmail({
      alert,
      seal: sealed.seal,
      sealedPdfPath: pdfPath,
    });
    const verumQueued = this.notifications.dispatch(verumEmail);
    const bankQueued = this.notifications.dispatch(bankEmail);

    alert = {
      ...alert,
      seal: sealed.seal,
      notifications: {
        verum_invoice_sent: true,
        bank_report_sent: true,
        timestamp: now.toISOString(),
      },
    };

    writeJson(alertPath(this.config, alertId), alert);
    writeJson(invoicePath(this.config, invoice.invoice_id), invoice);

    return {
      alert,
      signals: allSignals,
      invoice_path: invoicePath(this.config, invoice.invoice_id),
      bank_email_path: bankQueued.queued_path,
      verum_email_path: verumQueued.queued_path,
      sealed_pdf_path: pdfPath,
      message: sealed.lowBalanceWarning
        ? "Fraud confirmed, sealed, and notified. WARNING: seal credits running low."
        : "Fraud confirmed, sealed, and notified. Verum received commission invoice only.",
    };
  }

  /**
   * Case chat: answer a question about the firewall's current state.
   * The chat only ever sees the same aggregate facts the dashboard exposes —
   * never raw transactions or document text (privacy hard rule).
   */
  chat(message: string): ChatReply {
    const manifest = readJson<{
      generated_at: string;
      document_count: number;
      atom_count: number;
      contradiction_count: number;
    }>(findingsPath(this.config, "manifest.json"));
    const contradictions =
      readJson<Contradiction[]>(findingsPath(this.config, "contradictions.json")) ?? [];
    return this.guardianChat.respond(message, {
      institution: this.config.institution.name,
      jurisdiction: this.config.institution.jurisdiction,
      constitutionVersion: this.config.constitution_version,
      credits: this.credits.load().credits,
      agents: this.listAgents().map((a) => ({ name: a.name, mission: a.mission })),
      evidence: this.listEvidence(),
      findings: manifest ?? null,
      contradictions,
      rulesVersion: this.getRulesVersion(),
    });
  }

  /** Seal an arbitrary bank document using the credit system. */
  async sealDocument(input: {
    documentReference: string;
    title: string;
    bodyText: string;
  }) {
    return this.sealing.seal(input);
  }

  /**
   * Bulk sealing: the credit balance is checked ONCE for N documents,
   * then all are sealed — all or none. If the balance cannot cover the
   * batch, nothing is sealed and no credits are consumed.
   */
  async sealBatch(
    inputs: Array<{ documentReference: string; title: string; bodyText: string }>,
  ) {
    if (inputs.length === 0) {
      throw new SealCreditError("Batch must contain at least one document");
    }
    const remaining = this.credits.remaining();
    if (remaining < inputs.length) {
      throw new SealCreditError(
        `Insufficient seal credits for batch: need ${inputs.length}, have ${remaining}`,
      );
    }
    const results = [];
    for (const input of inputs) {
      results.push(await this.sealing.seal(input));
    }
    return results;
  }

  addSealCredits(amount: number, paymentRef: string, costZar?: number) {
    return this.credits.addCredits(amount, paymentRef, costZar);
  }
}

function selectPrimarySignals(signals: DetectionSignal[]): DetectionSignal[] {
  const ranked = [...signals].sort((a, b) => b.score - a.score);
  const top = ranked[0];
  if (!top) return [];
  // Keep top signal + same-type corroborating signals
  return ranked.filter(
    (s) => s.fraud_type === top.fraud_type || s.score >= top.score * 0.9,
  ).slice(0, 5);
}

function sumRelatedAmount(
  txns: Transaction[],
  signals: DetectionSignal[],
): number {
  const ids = new Set(signals.flatMap((s) => s.related_txn_ids));
  const related = txns.filter((t) => ids.has(t.txn_id));
  const pool = related.length ? related : txns;
  return Math.round(pool.reduce((sum, t) => sum + t.amount, 0) * 100) / 100;
}

function maxConfidence(signals: DetectionSignal[]): Confidence {
  const order: Confidence[] = [
    "INSUFFICIENT",
    "LOW",
    "MODERATE",
    "HIGH",
    "VERY_HIGH",
  ];
  let best: Confidence = "INSUFFICIENT";
  for (const s of signals) {
    if (order.indexOf(s.confidence) > order.indexOf(best)) best = s.confidence;
  }
  return best;
}

export function demoTransactions(): Transaction[] {
  const base = new Date("2026-07-06T14:30:00Z").getTime();
  const txns: Transaction[] = [];
  for (let i = 0; i < 25; i++) {
    txns.push({
      txn_id: `TXN-20260706-${884300 + i}`,
      account_id: "AC-7843",
      amount: i === 20 ? 1500000 : 12000 + i * 500,
      currency: "ZAR",
      timestamp: new Date(base + i * 2000).toISOString(),
      country: i === 22 ? "KP" : "ZA",
      channel: "EFT",
      counterparty: `CP-${(i % 9) + 1}`,
      metadata: i === 21 ? { internal_note: "urgent override" } : undefined,
    });
  }
  return txns;
}

export type { FraudType };
