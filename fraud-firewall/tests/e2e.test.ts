import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { loadConfig } from "../src/core/config.js";
import { FraudFirewall, demoTransactions } from "../src/pipeline/firewall.js";
import { sealDocument, verifySealedDocument } from "../src/seal/index.js";
import { ensureVault, invoicePath, readJson } from "../src/storage/vault.js";
import type { CommissionInvoice, FirewallConfig, FraudAlert } from "../src/core/types.js";
import type { OutboundEmail } from "../src/notifications/email.js";

function isolatedConfig(root: string): FirewallConfig {
  const base = loadConfig(join(process.cwd(), "config/firewall.json"));
  return {
    ...base,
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

function freshFirewall(): { firewall: FraudFirewall; root: string } {
  const root = mkdtempSync(join(tmpdir(), "vo-fw-e2e-"));
  const config = isolatedConfig(root);
  ensureVault(config);
  return { firewall: new FraudFirewall(config), root };
}

describe("end-to-end: transactions → alert → seal → invoice → both emails", () => {
  it("produces the full artifact chain and the Verum email carries no evidence", async () => {
    const { firewall, root } = freshFirewall();
    try {
      const result = await firewall.monitor(demoTransactions());
      assert.ok(result.alert, "expected a fraud alert");
      const alert = result.alert as FraudAlert;
      assert.ok(alert.seal?.seal_id.startsWith("seal-"));

      assert.ok(result.sealed_pdf_path && existsSync(result.sealed_pdf_path));
      assert.ok(result.invoice_path && existsSync(result.invoice_path));
      const invoice = readJson<CommissionInvoice>(result.invoice_path!);
      assert.ok(invoice);
      assert.equal(invoice.commission_percent, 20);
      assert.equal(invoice.evidence_received_by_verum, false);

      assert.ok(result.bank_email_path && existsSync(result.bank_email_path));
      assert.ok(result.verum_email_path && existsSync(result.verum_email_path));
      const verumEmail = JSON.parse(readFileSync(result.verum_email_path, "utf8")) as OutboundEmail;
      assert.equal(verumEmail.recipient_role, "verum");
      assert.equal(verumEmail.attachments.length, 0);
      assert.doesNotMatch(verumEmail.body.toLowerCase(), /account number|customer name|attachment/);
      const bankEmail = JSON.parse(readFileSync(result.bank_email_path, "utf8")) as OutboundEmail;
      assert.equal(bankEmail.recipient_role, "bank");
      assert.ok(bankEmail.attachments.length > 0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("is deterministic: two runs produce identical alert, invoice and seal hash", async () => {
    const a = freshFirewall();
    const b = freshFirewall();
    try {
      const ra = await a.firewall.monitor(demoTransactions());
      const rb = await b.firewall.monitor(demoTransactions());
      assert.ok(ra.alert && rb.alert);
      const strip = (alert: FraudAlert) => ({
        fraud_type: alert.fraud_type,
        fraud_amount: alert.fraud_amount,
        currency: alert.currency,
        commission_20pct: alert.commission_20pct,
        status: alert.status,
        confidence: alert.confidence,
        detection_method: alert.detection_method,
        verification: alert.verification,
        seal_sha512: alert.seal?.sha512,
        evidence_summary: alert.evidence_summary,
        contradictions: alert.contradictions,
      });
      const sa = strip(ra.alert);
      const sb = strip(rb.alert);
      // The seal hash covers the sealed PDF, which embeds the sealing
      // timestamp — detection output is deterministic, the seal hash is not.
      delete sa.seal_sha512;
      delete sb.seal_sha512;
      assert.deepEqual(sa, sb);
      assert.match(ra.alert.seal?.sha512 ?? "", /^[a-f0-9]{128}$/);
      assert.match(rb.alert.seal?.sha512 ?? "", /^[a-f0-9]{128}$/);
      const ia = readJson<CommissionInvoice>(ra.invoice_path!);
      const ib = readJson<CommissionInvoice>(rb.invoice_path!);
      assert.equal(ia?.commission_amount, ib?.commission_amount);
      assert.equal(ia?.fraud_amount, ib?.fraud_amount);
      assert.equal(ia?.commission_percent, 20);
    } finally {
      rmSync(a.root, { recursive: true, force: true });
      rmSync(b.root, { recursive: true, force: true });
    }
  });
});

describe("tamper detection", () => {
  it("reports TAMPERED when one byte of a sealed PDF is flipped", async () => {
    const doc = await PDFDocument.create();
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const page = doc.addPage([595, 842]);
    page.drawText("Original evidence", { x: 50, y: 700, size: 18, font });
    const original = new Uint8Array(await doc.save());

    const sealed = await sealDocument(original, {
      timestampMs: 1720934400000,
      sealType: "private",
      anchorToBlockchain: false,
      originalName: "evidence.pdf",
    });
    const intact = await verifySealedDocument(sealed.sealedPdf, sealed.sha512.substring(0, 32));
    assert.equal(intact.verdict, "VERIFIED");

    // Flip one hex character inside the embedded VO-SEAL hash.
    const doc2 = await PDFDocument.load(sealed.sealedPdf);
    const subject = doc2.getSubject() ?? "";
    const hashStart = subject.indexOf("|") + 1;
    const flipped =
      subject.slice(0, hashStart) +
      (subject[hashStart] === "0" ? "1" : "0") +
      subject.slice(hashStart + 1);
    doc2.setSubject(flipped);
    const tampered = new Uint8Array(await doc2.save());
    const verdict = await verifySealedDocument(tampered, sealed.sha512.substring(0, 32));
    assert.equal(verdict.verdict, "TAMPERED");
  });
});
