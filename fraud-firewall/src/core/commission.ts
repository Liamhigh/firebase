import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { makeInvoiceId, shortCode } from "./crypto.js";
import { invoicePath, readJson, writeJson } from "../storage/vault.js";
import type {
  CommissionInvoice,
  FirewallConfig,
  SealRecord,
} from "./types.js";

const INVOICE_ID_PATTERN = /^[A-Za-z0-9_-]+$/;

export function isValidInvoiceId(invoiceId: string): boolean {
  return INVOICE_ID_PATTERN.test(invoiceId);
}

export function listInvoices(config: FirewallConfig): CommissionInvoice[] {
  const dir = config.storage.invoices_dir;
  if (!existsSync(dir)) return [];
  const invoices: CommissionInvoice[] = [];
  for (const file of readdirSync(dir)) {
    if (!file.endsWith(".json")) continue;
    const invoice = readJson<CommissionInvoice>(join(dir, file));
    if (invoice) invoices.push(invoice);
  }
  return invoices.sort((a, b) => a.generated_at.localeCompare(b.generated_at));
}

export function getInvoice(
  config: FirewallConfig,
  invoiceId: string,
): CommissionInvoice | null {
  if (!isValidInvoiceId(invoiceId)) return null;
  return readJson<CommissionInvoice>(invoicePath(config, invoiceId));
}

/** Mark an invoice PAID. Only ISSUED or OVERDUE invoices can be paid. */
export function markInvoicePaid(
  config: FirewallConfig,
  invoiceId: string,
  paymentRef: string,
): CommissionInvoice {
  const invoice = getInvoice(config, invoiceId);
  if (!invoice) throw new Error(`Invoice not found: ${invoiceId}`);
  if (invoice.status === "PAID") throw new Error(`Invoice already paid: ${invoiceId}`);
  if (!paymentRef.trim()) throw new Error("payment_ref is required");
  invoice.status = "PAID";
  invoice.payment_reference = paymentRef.trim();
  writeJson(invoicePath(config, invoice.invoice_id), invoice);
  return invoice;
}

/** Daily sweep: mark unpaid invoices past their due date as OVERDUE. */
export function sweepOverdueInvoices(
  config: FirewallConfig,
  now = new Date(),
): CommissionInvoice[] {
  const overdue: CommissionInvoice[] = [];
  for (const invoice of listInvoices(config)) {
    if (invoice.status === "ISSUED" && new Date(invoice.due_date) < now) {
      invoice.status = "OVERDUE";
      writeJson(invoicePath(config, invoice.invoice_id), invoice);
      overdue.push(invoice);
    }
  }
  return overdue;
}

/** Commission totals grouped by calendar month — real vault data only. */
export function commissionSummaryByMonth(config: FirewallConfig): Array<{
  month: string;
  invoice_count: number;
  commission_total: number;
  currency: string;
}> {
  const byMonth = new Map<string, { invoice_count: number; commission_total: number; currency: string }>();
  for (const invoice of listInvoices(config)) {
    const month = invoice.generated_at.slice(0, 7);
    const bucket = byMonth.get(month) ?? {
      invoice_count: 0,
      commission_total: 0,
      currency: invoice.currency,
    };
    bucket.invoice_count += 1;
    bucket.commission_total =
      Math.round((bucket.commission_total + invoice.commission_amount) * 100) / 100;
    byMonth.set(month, bucket);
  }
  return [...byMonth.entries()]
    .map(([month, v]) => ({ month, ...v }))
    .sort((a, b) => a.month.localeCompare(b.month));
}

/**
 * Hard-coded 20% commission — not AI-configurable.
 * Privacy: invoice never includes customer data, transaction details, or evidence.
 */
export function generateCommissionInvoice(params: {
  config: FirewallConfig;
  institution: string;
  caseReference: string;
  fraudAmount: number;
  currency: string;
  seal: SealRecord;
  generatedAt?: string;
}): CommissionInvoice {
  const { config, institution, caseReference, fraudAmount, currency, seal } =
    params;
  if (config.verum.commission_percent !== 20) {
    throw new Error("Commission percent must be 20% (hard-coded)");
  }
  const commissionAmount = roundMoney(fraudAmount * 0.2);
  const generatedAt = params.generatedAt ?? new Date().toISOString();
  const due = new Date(generatedAt);
  due.setUTCDate(due.getUTCDate() + 30);
  const sealShort = shortCode(seal.seal_id.replace(/^seal-/, ""), 8);
  const invoiceId = makeInvoiceId(sealShort);

  const invoice: CommissionInvoice = {
    invoice_id: invoiceId,
    institution,
    case_reference: caseReference,
    fraud_amount: fraudAmount,
    commission_percent: 20,
    commission_amount: commissionAmount,
    currency,
    payment_reference: invoiceId,
    due_date: due.toISOString(),
    status: "ISSUED",
    seal_id: seal.seal_id,
    blockchain_block: seal.blockchain?.block_height,
    evidence_received_by_verum: false,
    generated_at: generatedAt,
  };

  assertInvoicePrivacy(invoice);
  return invoice;
}

/** CODE-enforced privacy: invoice payload must not contain evidence fields. */
export function assertInvoicePrivacy(invoice: CommissionInvoice): void {
  if (invoice.evidence_received_by_verum !== false) {
    throw new Error("PRIVACY VIOLATION: evidence_received_by_verum must be false");
  }
  const forbidden = [
    "customer",
    "account",
    "txn",
    "transaction",
    "evidence",
    "pii",
    "attachment",
  ];
  const keys = Object.keys(invoice).map((k) => k.toLowerCase());
  for (const key of keys) {
    for (const bad of forbidden) {
      if (key.includes(bad) && key !== "evidence_received_by_verum") {
        throw new Error(`PRIVACY VIOLATION: forbidden invoice field '${key}'`);
      }
    }
  }
}

function roundMoney(n: number): number {
  return Math.round(n * 100) / 100;
}
