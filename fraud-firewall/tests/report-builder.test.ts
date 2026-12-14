import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { buildCourtReadyReport } from "../src/pipeline/reportBuilder.js";
import { validateReportSections, REPORT_SECTIONS } from "../src/pipeline/reportStructure.js";
import type { CourtReadyReportInput } from "../src/pipeline/reportBuilder.js";

function sampleInput(): CourtReadyReportInput {
  return {
    alert: {
      alert_id: "FA-001-20261213",
      institution: "Demo Bank",
      case_reference: "VO-FW-CASE-2026-0001",
      fraud_type: "AMOUNT_ANOMALY",
      fraud_amount: 1_500_000,
      currency: "ZAR",
      commission_20pct: 300_000,
      status: "CONFIRMED",
      confidence: "VERY_HIGH",
      detection_method: "RuleEngine",
      verification: { gemma3: "CONCURS", phi3: "CONCURS", nine_brain: "CONCURS", quorum: true },
      ai_audit_trail: [],
      evidence_summary: "Deterministic narrative.",
      contradictions: ["Signal X references a verified transaction set"],
      timestamp: "2026-12-13T00:00:00Z",
    },
    signals: [
      {
        source: "RuleEngine",
        fraud_type: "AMOUNT_ANOMALY",
        confidence: "HIGH",
        score: 0.9,
        reasons: ["amount above threshold"],
        related_txn_ids: ["TXN-1"],
      },
    ],
    transactions: [
      {
        txn_id: "TXN-1",
        account_id: "AC-1",
        amount: 1_500_000,
        currency: "ZAR",
        timestamp: "2026-07-06T14:30:00Z",
        country: "KP",
      },
    ],
    contradictions: ["none beyond the above"],
    laws: ["FICA 38 of 2001"],
    votes: {
      gemma3: { model: "Gemma3", vote: "CONCURS", confidence: "HIGH", rationale: "anchors ok", checks: [] },
      phi3: { model: "Phi3", vote: "CONCURS", confidence: "HIGH", rationale: "ZA mapped", checks: [] },
      nine_brain: { model: "NineBrain", vote: "CONCURS", confidence: "HIGH", rationale: "no blocking contradictions", checks: [] },
    },
    narrative: "NARRATIVE: live or deterministic analysis text.",
    institution: "Demo Bank",
    jurisdiction: "ZA",
    sealId: "seal-abcdef0123456789",
  };
}

describe("court-ready report builder", () => {
  it("emits every canonical section in order and passes validation", () => {
    const report = buildCourtReadyReport(sampleInput());
    const v = validateReportSections(report);
    assert.equal(v.ok, true, `missing required: ${v.missingRequired.join(", ")}`);
    assert.equal(v.missingRequired.length, 0);
    // all 19 canonical sections present
    assert.equal(v.present.length, REPORT_SECTIONS.length);
    // order matches the canonical order
    const titles = REPORT_SECTIONS.map((s) => s.title.toLowerCase());
    const positions = titles.map((t) => report.toLowerCase().indexOf(t));
    for (let i = 1; i < positions.length; i++) {
      assert.ok(positions[i] > positions[i - 1], `section ${titles[i]} out of order`);
    }
  });

  it("keeps mandated sections with 'None identified' when data is empty", () => {
    const input = sampleInput();
    input.signals = [];
    input.transactions = [];
    input.contradictions = [];
    const report = buildCourtReadyReport(input);
    const v = validateReportSections(report);
    assert.equal(v.ok, true);
    assert.match(report, /Perjury & False Statement\nNone identified\./);
  });

  it("includes the triple verification panel in the declaration", () => {
    const report = buildCourtReadyReport(sampleInput());
    assert.match(report, /TRIPLE VERIFICATION PANEL:/);
    assert.match(report, /Quorum: true/);
  });
});
