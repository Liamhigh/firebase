import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFileSync, writeFileSync, unlinkSync, existsSync, statSync } from "node:fs";
import { extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { FraudFirewall } from "../pipeline/firewall.js";
import { TransactionSchema } from "../core/types.js";
import { findingsPath, readJson } from "../storage/vault.js";
import { exportFindings } from "./export.js";
import { AdminService } from "./admin.js";
import { generateComplianceReport, generateAuditLog } from "./pdf-export.js";
import { PdfOcrExtractor } from "../forensics/pdfExtractor.js";
import { authenticate, hasMinimumRole, type AuthContext, type Role } from "./auth.js";
import { RateLimiter } from "./rateLimit.js";
import { appendApiAudit, sha512Hex } from "./audit.js";
import { verifyConstitutionIntegrity } from "../core/constitution.js";
import { SealCreditError } from "../core/sealCredits.js";
import {
  commissionSummaryByMonth,
  isValidInvoiceId,
  listInvoices,
  markInvoicePaid,
  sweepOverdueInvoices,
} from "../core/commission.js";
import { z } from "zod";

const WEB_ROOT = resolve(
  fileURLToPath(new URL("../../web/", import.meta.url)),
);

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
  ".ico": "image/x-icon",
  ".webp": "image/webp",
  ".pdf": "application/pdf",
};

/** Body caps: base64 PDFs need more room on /v1/extract; 1 MB elsewhere. */
const MAX_BODY_EXTRACT = 25 * 1024 * 1024;
const MAX_BODY_DEFAULT = 1024 * 1024;

const SEAL_ID_PATTERN = /^seal-[a-f0-9]+$/;

/**
 * Route → minimum-role table. Only /health and static web files stay
 * public; every API route requires a key with at least the listed role.
 */
const ROUTE_MIN_ROLE: { method: string; pattern: RegExp; role: Role }[] = [
  { method: "GET", pattern: /^\/v1\/credits$/, role: "analyst" },
  { method: "GET", pattern: /^\/v1\/agents$/, role: "analyst" },
  { method: "POST", pattern: /^\/v1\/credits\/purchase$/, role: "head" },
  { method: "POST", pattern: /^\/v1\/transactions$/, role: "analyst" },
  { method: "POST", pattern: /^\/v1\/monitor$/, role: "analyst" },
  { method: "POST", pattern: /^\/v1\/seal$/, role: "lead" },
  { method: "POST", pattern: /^\/v1\/seal\/batch$/, role: "lead" },
  { method: "GET", pattern: /^\/v1\/invoices$/, role: "compliance_officer" },
  { method: "POST", pattern: /^\/v1\/invoices\/[^/]+\/paid$/, role: "compliance_officer" },
  { method: "GET", pattern: /^\/v1\/evidence$/, role: "analyst" },
  { method: "POST", pattern: /^\/v1\/evidence$/, role: "analyst" },
  { method: "POST", pattern: /^\/v1\/extract$/, role: "analyst" },
  { method: "POST", pattern: /^\/v1\/chat$/, role: "analyst" },
  { method: "GET", pattern: /^\/v1\/findings$/, role: "analyst" },
  { method: "GET", pattern: /^\/v1\/g3\/candidates$/, role: "analyst" },
  { method: "GET", pattern: /^\/(api\/)?v1\/rules\/manifest$/, role: "analyst" },
  { method: "POST", pattern: /^\/v1\/rules\/publish$/, role: "lead" },
  { method: "POST", pattern: /^\/v1\/g3\/(promote|reject)$/, role: "lead" },
  { method: "GET", pattern: /^\/v1\/sealed\/[^/]+$/, role: "analyst" },
  { method: "GET", pattern: /^\/v1\/export\/findings$/, role: "counsel" },
  { method: "ANY", pattern: /^\/api\/v1\/admin\//, role: "compliance_officer" },
];

function minRoleFor(method: string, pathname: string): Role | null {
  for (const route of ROUTE_MIN_ROLE) {
    if ((route.method === "ANY" || route.method === method) && route.pattern.test(pathname)) {
      return route.role;
    }
  }
  return null;
}

class HttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function readBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buf.length;
    if (size > maxBytes) {
      throw new HttpError(413, `Request body exceeds the ${maxBytes}-byte limit`);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function parseJsonBody(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, "Malformed JSON body");
  }
}

/**
 * Server-side PDF extraction for the firewall (desktop/on-premise) build.
 *
 * A document may arrive as `{ pdfBase64 }` instead of pre-extracted text. When
 * it does — and no `text`/`pages` were supplied — we extract page-segmented
 * text with the native hybrid extractor (poppler text layer + tesseract OCR for
 * image-only pages), which is stronger than the website's in-browser OCR. The
 * `pdfBase64` field is stripped before the document reaches the schema-validated
 * pipeline. Non-PDF documents pass through untouched.
 */
// One extractor for the process: its backend caches native-tool capability
// probes, so a shared instance avoids re-probing (and re-spawning `--version`
// checks) on every request.
const pdfExtractor = new PdfOcrExtractor();

async function hydratePdfDocuments(documents: unknown[]): Promise<unknown[]> {
  const out: unknown[] = [];
  for (const doc of documents) {
    const d = doc as Record<string, unknown> | null;
    const b64 = d && typeof d.pdfBase64 === "string" ? d.pdfBase64 : null;
    const alreadyHasText =
      d && (typeof d.text === "string" || Array.isArray(d.pages));
    if (!b64 || alreadyHasText) {
      if (d && "pdfBase64" in d) {
        const { pdfBase64: _drop, ...rest } = d;
        out.push(rest);
      } else {
        out.push(doc);
      }
      continue;
    }
    // Degrade gracefully, mirroring the extractor's "never throw" contract:
    // an undecodable/empty pdfBase64 yields a document with no pages rather
    // than hard-failing the whole request. Buffer.from is lenient (it drops
    // invalid base64 chars), so a bad payload simply decodes to few/no bytes.
    const bytes = Buffer.from(b64, "base64");
    const { pdfBase64: _drop, ...rest } = d as Record<string, unknown>;
    const result = bytes.length > 0
      ? await pdfExtractor.extract(bytes)
      : { pages: [] as { page: number; text: string }[] };
    out.push({
      ...rest,
      type: (rest.type as string) ?? "document",
      pages: result.pages,
    });
  }
  return out;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body, null, 2);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(payload);
}

/**
 * Resolve the request's Origin against the configured CORS allow-list.
 * Returns the origin value to reflect, or null when the request is not
 * cross-origin or the origin is not allowed.
 */
function corsOriginFor(req: IncomingMessage, allowed: string[]): string | null {
  const origin = req.headers.origin;
  if (!origin) return null;
  if (allowed.includes("*")) return "*";
  return allowed.includes(origin) ? origin : null;
}

/**
 * Attach CORS response headers for an allowed origin.
 * Must be called before writeHead; setHeader values merge into writeHead.
 */
function applyCorsHeaders(
  req: IncomingMessage,
  res: ServerResponse,
  origin: string,
): void {
  res.setHeader("Access-Control-Allow-Origin", origin);
  res.setHeader("Vary", "Origin");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  const requested = req.headers["access-control-request-headers"];
  res.setHeader(
    "Access-Control-Allow-Headers",
    typeof requested === "string" && requested.length > 0
      ? requested
      : "Content-Type, Authorization",
  );
  res.setHeader("Access-Control-Max-Age", "86400");
}

function safeWebPath(urlPath: string): string | null {
  const cleaned = decodeURIComponent(urlPath.split("?")[0] || "/");
  const relative = cleaned === "/" ? "index.html" : cleaned.replace(/^\//, "");
  const candidate = normalize(join(WEB_ROOT, relative));
  if (!candidate.startsWith(WEB_ROOT + sep) && candidate !== WEB_ROOT) {
    return null;
  }
  return candidate;
}

function serveStatic(res: ServerResponse, urlPath: string): boolean {
  const filePath = safeWebPath(urlPath);
  if (!filePath || !existsSync(filePath) || !statSync(filePath).isFile()) {
    return false;
  }
  const ext = extname(filePath).toLowerCase();
  const type = MIME[ext] || "application/octet-stream";
  const bytes = readFileSync(filePath);
  res.writeHead(200, {
    "Content-Type": type,
    "Cache-Control":
      ext === ".html" || ext === ".js" || ext === ".css"
        ? "no-cache, no-store, must-revalidate"
        : "public, max-age=3600",
  });
  res.end(bytes);
  return true;
}

export function startServer(firewall: FraudFirewall): {
  close: () => Promise<void>;
  url: string;
} {
  const config = firewall.getConfig();
  const rateLimiter = new RateLimiter(config);
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    const method = req.method ?? "GET";
    let statusCode = 500;
    let auth: AuthContext | null = null;
    let rawBody: string | null = null;

    const respond = (status: number, body: unknown): void => {
      statusCode = status;
      sendJson(res, status, body);
    };

    try {
      // CORS: reflect allowed origins on every response; answer preflight.
      const allowedOrigins = config.server.cors_allowed_origins ?? [];
      const corsOrigin = corsOriginFor(req, allowedOrigins);
      if (corsOrigin) applyCorsHeaders(req, res, corsOrigin);

      if (method === "OPTIONS") {
        // Preflight from a disallowed origin is rejected outright.
        if (req.headers.origin && !corsOrigin) {
          return respond(403, { error: "Origin not allowed by CORS policy" });
        }
        statusCode = 204;
        res.writeHead(204);
        return res.end();
      }

      if (method === "GET" && url.pathname === "/health") {
        return respond(200, {
          ok: true,
          service: "verum-omnis-fraud-firewall",
          constitution: config.constitution_version,
          institution: config.institution.name,
        });
      }

      // Readiness probe (public, for Docker/K8s healthchecks): 503 unless
      // the vault is writable, the constitution hash verifies, and the
      // seal-credit ledger loads.
      if (method === "GET" && url.pathname === "/ready") {
        const checks = {
          vault_writable: false,
          constitution_verified: verifyConstitutionIntegrity(),
          ledger_loads: false,
        };
        try {
          const probe = join(config.storage.vault_dir, ".ready-probe");
          writeFileSync(probe, "ok", "utf8");
          unlinkSync(probe);
          checks.vault_writable = true;
        } catch {
          checks.vault_writable = false;
        }
        try {
          firewall.getCredits();
          checks.ledger_loads = true;
        } catch {
          checks.ledger_loads = false;
        }
        const ok = checks.vault_writable && checks.constitution_verified && checks.ledger_loads;
        return respond(ok ? 200 : 503, { ok, ...checks });
      }

      // Every API route requires a Bearer API key with a sufficient role.
      // Only /health and static web files remain public.
      const isApi =
        url.pathname.startsWith("/v1/") || url.pathname.startsWith("/api/");
      const minRole = isApi ? minRoleFor(method, url.pathname) : null;
      if (isApi && minRole) {
        const maxBytes =
          url.pathname === "/v1/extract" ? MAX_BODY_EXTRACT : MAX_BODY_DEFAULT;
        if (method !== "GET" && method !== "HEAD") {
          rawBody = await readBody(req, maxBytes);
        }
        auth = authenticate(config, req.headers.authorization);
        if (!auth) {
          return respond(401, { error: "Missing or invalid API key" });
        }
        const retryAfter = rateLimiter.consume(auth.keyId);
        if (retryAfter > 0) {
          res.setHeader("Retry-After", String(retryAfter));
          return respond(429, { error: "Rate limit exceeded; retry later" });
        }
        if (!hasMinimumRole(auth.role, minRole)) {
          return respond(403, {
            error: `Forbidden: this route requires role "${minRole}" or higher`,
          });
        }
      }

      if (method === "GET" && url.pathname === "/v1/credits") {
        return respond(200, firewall.getCredits());
      }

      if (method === "GET" && url.pathname === "/v1/agents") {
        return respond(200, { agents: firewall.listAgents() });
      }

      if (method === "POST" && url.pathname === "/v1/credits/purchase") {
        const body = parseJsonBody(rawBody ?? "") as {
          amount?: number;
          payment_ref?: string;
          cost_zar?: number;
        };
        if (!body.amount || !body.payment_ref) {
          return respond(400, { error: "amount and payment_ref required" });
        }
        const ledger = firewall.addSealCredits(
          body.amount,
          body.payment_ref,
          body.cost_zar,
        );
        return respond(200, ledger);
      }

      if (method === "POST" && url.pathname === "/v1/transactions") {
        const raw = parseJsonBody(rawBody ?? "");
        const parsed = z.array(TransactionSchema).safeParse(
          Array.isArray(raw) ? raw : (raw as { transactions?: unknown }).transactions,
        );
        if (!parsed.success) {
          return respond(400, { error: parsed.error.flatten() });
        }
        firewall.ingestMany(parsed.data);
        return respond(202, {
          ingested: parsed.data.length,
          message: "Transactions buffered for monitoring",
        });
      }

      if (method === "POST" && url.pathname === "/v1/monitor") {
        let txns = undefined;
        if (rawBody && rawBody.trim()) {
          const raw = parseJsonBody(rawBody);
          const parsed = z.array(TransactionSchema).safeParse(
            Array.isArray(raw) ? raw : (raw as { transactions?: unknown }).transactions,
          );
          if (!parsed.success) {
            return respond(400, { error: parsed.error.flatten() });
          }
          txns = parsed.data;
        }
        const result = await firewall.monitor(txns);
        return respond(200, result);
      }

      if (method === "POST" && url.pathname === "/v1/seal") {
        const body = parseJsonBody(rawBody ?? "") as {
          document_reference?: string;
          title?: string;
          body_text?: string;
        };
        if (!body.document_reference || !body.title || !body.body_text) {
          return respond(400, {
            error: "document_reference, title, body_text required",
          });
        }
        const sealed = await firewall.sealDocument({
          documentReference: body.document_reference,
          title: body.title,
          bodyText: body.body_text,
        });
        return respond(200, {
          seal: sealed.seal,
          constitution_hash: sealed.constitutionEmbedded.hash,
          low_balance_warning: sealed.lowBalanceWarning,
        });
      }

      if (method === "POST" && url.pathname === "/v1/seal/batch") {
        const body = parseJsonBody(rawBody ?? "") as {
          documents?: Array<{
            document_reference?: string;
            title?: string;
            body_text?: string;
          }>;
        };
        const docs = body.documents;
        if (!Array.isArray(docs) || docs.length === 0) {
          return respond(400, { error: "documents (non-empty array) required" });
        }
        for (const d of docs) {
          if (!d?.document_reference || !d?.title || !d?.body_text) {
            return respond(400, {
              error: "each document needs document_reference, title, body_text",
            });
          }
        }
        try {
          const sealed = await firewall.sealBatch(
            docs.map((d) => ({
              documentReference: d.document_reference as string,
              title: d.title as string,
              bodyText: d.body_text as string,
            })),
          );
          return respond(200, {
            sealed_count: sealed.length,
            seals: sealed.map((s) => s.seal),
          });
        } catch (err) {
          if (err instanceof SealCreditError) {
            return respond(402, { error: err.message });
          }
          return respond(400, {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      if (method === "GET" && url.pathname === "/v1/invoices") {
        const swept = sweepOverdueInvoices(config);
        return respond(200, {
          invoices: listInvoices(config),
          overdue_marked: swept.length,
        });
      }

      if (method === "POST" && /^\/v1\/invoices\/[^/]+\/paid$/.test(url.pathname)) {
        const invoiceId = url.pathname.split("/")[3] ?? "";
        if (!isValidInvoiceId(invoiceId)) {
          return respond(400, { error: "Invalid invoice ID" });
        }
        const body = parseJsonBody(rawBody ?? "") as { payment_ref?: string };
        if (!body.payment_ref) {
          return respond(400, { error: "payment_ref required" });
        }
        try {
          const invoice = markInvoicePaid(config, invoiceId, body.payment_ref);
          return respond(200, { invoice });
        } catch (err) {
          return respond(400, {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      if (method === "GET" && url.pathname === "/v1/evidence") {
        return respond(200, { evidence: firewall.listEvidence() });
      }

      if (method === "POST" && url.pathname === "/v1/evidence") {
        const raw = parseJsonBody(rawBody ?? "");
        const docs = Array.isArray(raw)
          ? raw
          : Array.isArray((raw as { documents?: unknown[] })?.documents)
            ? (raw as { documents: unknown[] }).documents
            : [raw];
        try {
          const receipts = docs.map((d: unknown) => firewall.ingestEvidence(d));
          return respond(202, {
            ingested: receipts.length,
            receipts,
          });
        } catch (err) {
          return respond(400, {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      if (method === "POST" && url.pathname === "/v1/extract") {
        let documents: unknown[] | undefined;
        let seal = false;
        if (rawBody && rawBody.trim()) {
          const raw = parseJsonBody(rawBody);
          if (Array.isArray(raw)) {
            documents = raw;
          } else {
            documents = Array.isArray((raw as { documents?: unknown[] })?.documents)
              ? (raw as { documents: unknown[] }).documents
              : undefined;
            seal = Boolean((raw as { seal?: unknown }).seal);
          }
        }
        try {
          documents = documents ? await hydratePdfDocuments(documents) : documents;
          const result = await firewall.extractEvidence({ documents, seal });
          return respond(200, result);
        } catch (err) {
          return respond(400, {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      if (method === "POST" && url.pathname === "/v1/chat") {
        const body = parseJsonBody(rawBody ?? "") as { message?: unknown };
        const message = typeof body.message === "string" ? body.message.trim() : "";
        if (!message) {
          return respond(400, { error: "message (string) required" });
        }
        if (message.length > 4000) {
          return respond(400, { error: "message too long (max 4000 chars)" });
        }
        return respond(200, firewall.chat(message));
      }

      if (method === "GET" && url.pathname === "/v1/findings") {
        const atoms = readJson<unknown[]>(findingsPath(config, "evidence_atoms.json")) ?? [];
        const contradictions =
          readJson<unknown[]>(findingsPath(config, "contradictions.json")) ?? [];
        const manifest = readJson<unknown>(findingsPath(config, "manifest.json"));
        const findings_json = readJson<unknown>(findingsPath(config, "findings.json"));
        return respond(200, { manifest, atoms, contradictions, findings_json });
      }

      if (method === "GET" && url.pathname === "/v1/g3/candidates") {
        return respond(200, { candidates: firewall.listG3Candidates() });
      }

      // Rules hub: the manifest every app in the fleet polls. Both the
      // Android client and the firewall client pin vo-master-1 and verify
      // the signature before applying anything served here.
      if (
        method === "GET" &&
        (url.pathname === "/api/v1/rules/manifest" || url.pathname === "/v1/rules/manifest")
      ) {
        const manifest = firewall.publishedRulesManifest();
        if (!manifest) return respond(404, { error: "no rule package published yet" });
        return respond(200, manifest);
      }

      if (method === "POST" && url.pathname === "/v1/rules/publish") {
        const outcome = await firewall.publishRules();
        return respond(outcome.published ? 200 : 409, outcome);
      }

      if (method === "POST" && url.pathname === "/v1/g3/promote") {
        const body = parseJsonBody(rawBody || "{}") as {
          candidate_id?: string;
          method?: string;
        };
        if (!body.candidate_id) {
          return respond(400, { error: "candidate_id is required" });
        }
        try {
          const promoted = firewall.promoteG3Candidate(body.candidate_id, body.method);
          return respond(200, { promoted });
        } catch (err) {
          return respond(400, {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      if (method === "POST" && url.pathname === "/v1/g3/reject") {
        const body = parseJsonBody(rawBody || "{}") as {
          candidate_id?: string;
          reason?: string;
        };
        if (!body.candidate_id || !body.reason) {
          return respond(400, { error: "candidate_id and reason are required" });
        }
        try {
          const rejected = firewall.rejectG3Candidate(body.candidate_id, body.reason);
          return respond(200, { rejected });
        } catch (err) {
          return respond(400, {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      if (method === "GET" && url.pathname.startsWith("/v1/sealed/")) {
        const sealId = url.pathname.replace("/v1/sealed/", "");
        if (!SEAL_ID_PATTERN.test(sealId)) {
          return respond(400, { error: "Invalid seal ID" });
        }
        const path = `${config.storage.sealed_dir}/${sealId}.pdf`;
        if (!existsSync(path)) return respond(404, { error: "Not found" });
        const bytes = readFileSync(path);
        statusCode = 200;
        res.writeHead(200, {
          "Content-Type": "application/pdf",
          "Content-Disposition": `attachment; filename="${sealId}.pdf"`,
        });
        return res.end(bytes);
      }

      if (method === "GET" && url.pathname === "/v1/export/findings") {
        const start = url.searchParams.get("start_date");
        const end = url.searchParams.get("end_date");
        if (!start || !end) {
          return respond(400, {
            error: "start_date and end_date required (ISO 8601 format)",
          });
        }
        try {
          const result = await exportFindings(config, {
            start_date: start,
            end_date: end,
            jurisdiction: url.searchParams.get("jurisdiction") ?? undefined,
            institution: url.searchParams.get("institution") ?? undefined,
          });
          return respond(200, result);
        } catch (err) {
          return respond(400, {
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      // Admin API (role >= compliance_officer, enforced by the route table).
      if (url.pathname.startsWith("/api/v1/admin/")) {
        const admin = new AdminService(config);

        if (method === "GET" && url.pathname === "/api/v1/admin/quarterly-report") {
          const start = url.searchParams.get("start_date");
          const end = url.searchParams.get("end_date");
          if (!start || !end) {
            return respond(400, {
              error: "start_date and end_date required (format: YYYY-MM-DD)",
            });
          }

          // Validate date format and parse
          const startDate = new Date(start);
          const endDate = new Date(end);

          if (isNaN(startDate.getTime()) || isNaN(endDate.getTime())) {
            return respond(400, {
              error: "Invalid date format. Use YYYY-MM-DD (e.g., 2026-07-01)",
            });
          }

          try {
            const report = admin.generateQuarterlyReport(startDate, endDate);
            return respond(200, report);
          } catch (err) {
            return respond(400, {
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }

        if (method === "GET" && url.pathname === "/api/v1/admin/detector-trends") {
          const detector = url.searchParams.get("detector") || "AMOUNT_ANOMALY";
          const weeks = parseInt(url.searchParams.get("weeks") || "12", 10);
          try {
            const trends = admin.getDetectorTrends(detector, weeks);
            return respond(200, { detector, trends });
          } catch (err) {
            return respond(400, {
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }

        if (method === "GET" && url.pathname === "/api/v1/admin/false-positive-analysis") {
          try {
            const analysis = admin.getFalsePositiveAnalysis();
            return respond(200, analysis);
          } catch (err) {
            return respond(400, {
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }

        if (method === "GET" && url.pathname === "/api/v1/admin/fraud-by-jurisdiction") {
          const start = url.searchParams.get("start_date");
          const end = url.searchParams.get("end_date");
          if (!start || !end) {
            return respond(400, {
              error: "start_date and end_date required",
            });
          }
          try {
            const analysis = admin.getFraudByJurisdiction(
              new Date(start),
              new Date(end)
            );
            return respond(200, analysis);
          } catch (err) {
            return respond(400, {
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }

        if (method === "GET" && url.pathname === "/api/v1/admin/compliance-report/pdf") {
          const start = url.searchParams.get("start_date");
          const end = url.searchParams.get("end_date");
          if (!start || !end) {
            return respond(400, {
              error: "start_date and end_date required",
            });
          }
          try {
            const report = admin.generateQuarterlyReport(
              new Date(start),
              new Date(end)
            );
            const pdfPath = `/tmp/compliance-report-${Date.now()}.pdf`;
            generateComplianceReport(report, pdfPath);
            const pdfBytes = readFileSync(pdfPath);
            statusCode = 200;
            res.writeHead(200, {
              "Content-Type": "application/pdf",
              "Content-Disposition": `attachment; filename="compliance-report-${report.quarter}.pdf"`,
            });
            return res.end(pdfBytes);
          } catch (err) {
            return respond(400, {
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }

        if (method === "GET" && url.pathname === "/api/v1/admin/commission-summary") {
          return respond(200, { by_month: commissionSummaryByMonth(config) });
        }

        if (method === "GET" && url.pathname === "/api/v1/admin/audit-log/json") {
          const start = url.searchParams.get("start_date");
          const end = url.searchParams.get("end_date");
          if (!start || !end) {
            return respond(400, {
              error: "start_date and end_date required",
            });
          }
          try {
            const report = admin.generateQuarterlyReport(
              new Date(start),
              new Date(end)
            );
            const auditLog = generateAuditLog(report);
            statusCode = 200;
            res.writeHead(200, {
              "Content-Type": "application/json; charset=utf-8",
              "Content-Disposition": `attachment; filename="audit-log-${report.quarter}.json"`,
            });
            return res.end(auditLog);
          } catch (err) {
            return respond(400, {
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }

        return respond(404, { error: "Not found" });
      }

      if (method === "GET") {
        if (serveStatic(res, url.pathname)) {
          statusCode = 200;
          return;
        }
        if (url.pathname !== "/" && serveStatic(res, "/index.html")) {
          statusCode = 200;
          return;
        }
      }

      return respond(404, { error: "Not found" });
    } catch (err) {
      if (err instanceof HttpError) {
        return respond(err.status, { error: err.message });
      }
      const message = err instanceof Error ? err.message : String(err);
      const status = message.includes("PRIVACY VIOLATION") ? 403 : 500;
      return respond(status, { error: message });
    } finally {
      try {
        appendApiAudit(config, {
          key_id: auth?.keyId ?? null,
          role: auth?.role ?? null,
          method,
          path: url.pathname,
          status: statusCode,
          body_sha512: sha512Hex(rawBody),
        });
      } catch {
        // Audit logging must never break request handling.
      }
    }
  });

  server.listen(config.server.port, config.server.host);
  const url = `http://${config.server.host}:${config.server.port}`;
  console.log(`Verum Omnis Fraud Firewall listening on ${url}`);
  console.log(`UI theme aligned with www.verumglobal.foundation`);
  console.log(`Constitution v${config.constitution_version} · ${config.institution.name}`);

  return {
    url,
    close: () =>
      new Promise((resolveClose, reject) => {
        server.close((err) => (err ? reject(err) : resolveClose()));
      }),
  };
}
