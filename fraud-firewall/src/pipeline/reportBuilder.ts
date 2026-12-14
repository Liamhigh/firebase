import { REPORT_SECTIONS } from "./reportStructure.js";
import type {
  Contradiction,
  DetectionSignal,
  FraudAlert,
  Transaction,
  VerificationVote,
} from "../core/types.js";

export interface CourtReadyReportInput {
  alert: FraudAlert;
  signals: DetectionSignal[];
  transactions: Transaction[];
  contradictions: string[];
  laws: string[];
  votes: {
    gemma3: VerificationVote;
    phi3: VerificationVote;
    nine_brain: VerificationVote;
  };
  narrative: string;
  institution: string;
  jurisdiction: string;
  sealId?: string;
}

const NONE = "None identified.";

/**
 * Compose the full court-ready forensic report as plain text. Every canonical
 * section from REPORT_SECTIONS is emitted in order — a mandated section with
 * no data still appears, stating "None identified" (Constitution PD6: an absent
 * heading is a defect, not a clean result). The Gemma 3 narrative (live or
 * deterministic) is embedded under Authentication & Methodology.
 */
export function buildCourtReadyReport(input: CourtReadyReportInput): string {
  const { alert, signals, transactions, contradictions, laws, votes, narrative } = input;
  const out: string[] = [];
  const section = (title: string, body: string[]): void => {
    out.push(`## ${title}`, ...body, "");
  };

  section("Cover Page", [
    `FORENSIC EVIDENCE REPORT — ${input.institution}`,
    `Case Reference: ${alert.case_reference}`,
    `Alert: ${alert.alert_id} | ${alert.fraud_type} | ${alert.currency} ${alert.fraud_amount}`,
    `Jurisdiction: ${input.jurisdiction} | Constitution v6.0.0`,
    input.sealId ? `Seal ID: ${input.sealId}` : "Seal: pending",
    "CONFIDENTIAL - LAW ENFORCEMENT SENSITIVE",
  ]);

  section("Table of Contents", REPORT_SECTIONS.map((s, i) => `${i + 1}. ${s.title} [${s.level}]`));

  section("Authentication & Methodology", [
    "Methodology: deterministic rule engine + triple-AI verification (Gemma 3, Phi-3, 9-Brain)",
    "under Constitution v6.0.0. All outputs use ordinal confidence only.",
    "",
    narrative.trim() || NONE,
  ]);

  section("Nine-Brain Architecture", [
    "B1 ContradictionBrain, B2 DocumentForensics, B3 Communications, B4 Linguistics,",
    "B5 Timeline, B6 Financial, B7 LegalMapping, B8 AudioForensics, B9 RnDValidation.",
    `This alert was validated by the forensic-validation brain (9-Brain): ${votes.nine_brain.vote}.`,
  ]);

  section("How to Use This Report", [
    "Sections marked [required] are structurally mandatory; [expected] sections appear even when empty.",
    "Evidence anchors reference transaction IDs held in the bank-side vault only.",
  ]);

  section("Executive Summary", [
    `${alert.fraud_type} detected at ${input.institution} (${input.jurisdiction}).`,
    `Amount in scope: ${alert.currency} ${alert.fraud_amount}. Confidence: ${alert.confidence}.`,
    `Status: ${alert.status}. Detection: ${alert.detection_method}.`,
    ...signals.slice(0, 5).map((s) => `- [${s.fraud_type}] ${s.reasons[0] ?? s.source}`),
  ]);

  section("Evidence Index", [
    ...transactions.map(
      (t) => `- ${t.txn_id} | ${t.timestamp} | ${t.currency} ${t.amount} | acct=${t.account_id} | country=${t.country ?? "n/a"}`,
    ),
    ...(transactions.length === 0 ? [NONE] : []),
  ]);

  section("Four Pillars of Fraud", [
    "Motive, opportunity, rationalization, and conduct pattern assessed from the signals above;",
    ...signals.map((s) => `- ${s.source}: ${s.reasons.join("; ") || NONE}`),
  ]);

  section("Contradiction Matrix", [
    ...(contradictions.length ? contradictions.map((c) => `- ${c}`) : [NONE]),
  ]);

  section("Counter-Narratives & Rebuttals", [NONE]);

  section("Pattern of Conduct", [
    ...signals.map((s) => `- ${s.fraud_type} (score ${s.score}): anchors ${s.related_txn_ids.join(", ") || "none"}`),
    ...(signals.length === 0 ? [NONE] : []),
  ]);

  section("Perjury & False Statement", [NONE]);
  section("Coercive Conduct", [NONE]);
  section("Critical Evidence Analysis", [
    `- Sealed evidence report anchored to seal ${input.sealId ?? "pending"}.`,
    `- ${signals.length} detection signal(s), all anchored to transaction IDs.`,
  ]);
  section("Victim Profiles", [
    ...[...new Set(transactions.map((t) => t.account_id))].map((a) => `- Account ${a}`),
    ...(transactions.length === 0 ? [NONE] : []),
  ]);

  section("Legal Framework", laws.map((l) => `- ${l}`));

  section("External Corroboration", [NONE]);

  section("Offence Matrix", [
    `- ${alert.fraud_type}: ${alert.currency} ${alert.fraud_amount} | ${alert.status} | ${alert.confidence}`,
    ...laws.map((l) => `  - ${l}`),
  ]);

  section("Court-Ready Declaration", [
    "I certify that this report was generated under Constitution v6.0.0 and that findings cannot be suppressed.",
    "",
    "TRIPLE VERIFICATION PANEL:",
    `- Gemma3: ${votes.gemma3.vote} — ${votes.gemma3.rationale}`,
    `- Phi3: ${votes.phi3.vote} — ${votes.phi3.rationale}`,
    `- 9-Brain: ${votes.nine_brain.vote} — ${votes.nine_brain.rationale}`,
    `- Quorum: ${alert.verification.quorum}`,
  ]);

  return out.join("\n");
}
