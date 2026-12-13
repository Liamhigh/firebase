import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/core/config.js";
import { FraudFirewall } from "../src/pipeline/firewall.js";
import { startServer } from "../src/api/server.js";
import { createApiKey, loadApiKeys } from "../src/api/auth.js";
import { ensureVault } from "../src/storage/vault.js";
import { apiAuditLogPath } from "../src/api/audit.js";
import type { FirewallConfig } from "../src/core/types.js";

function isolatedConfig(port: number, rateLimit?: { requests_per_minute: number; burst: number }): FirewallConfig {
  const root = mkdtempSync(join(tmpdir(), "vo-fw-auth-"));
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
    server: {
      host: "127.0.0.1",
      port,
      cors_allowed_origins: [],
      ...(rateLimit ? { rate_limit: rateLimit } : {}),
    },
  };
}

function bearer(key: string): { Authorization: string } {
  return { Authorization: `Bearer ${key}` };
}

describe("API authentication and limits", () => {
  const config = isolatedConfig(18791, { requests_per_minute: 1000, burst: 1000 });
  ensureVault(config);
  const firewall = new FraudFirewall(config);
  const server = startServer(firewall);
  const base = `http://127.0.0.1:${config.server.port}`;

  const analyst = createApiKey(config, "analyst");
  const lead = createApiKey(config, "lead");
  const head = createApiKey(config, "head");

  after(async () => {
    await server.close();
    rmSync(config.storage.vault_dir, { recursive: true, force: true });
  });

  it("returns 401 without a key on /v1 routes", async () => {
    const res = await fetch(`${base}/v1/credits`);
    assert.equal(res.status, 401);
  });

  it("returns 401 with a wrong key", async () => {
    const res = await fetch(`${base}/v1/credits`, {
      headers: bearer("not-a-real-key"),
    });
    assert.equal(res.status, 401);
  });

  it("returns 403 when the role is too low", async () => {
    const res = await fetch(`${base}/v1/seal`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...bearer(analyst.key) },
      body: JSON.stringify({
        document_reference: "doc-1",
        title: "t",
        body_text: "b",
      }),
    });
    assert.equal(res.status, 403);
  });

  it("allows the right role", async () => {
    const res = await fetch(`${base}/v1/credits`, { headers: bearer(lead.key) });
    assert.equal(res.status, 200);
    const res2 = await fetch(`${base}/v1/credits`, { headers: bearer(head.key) });
    assert.equal(res2.status, 200);
  });

  it("keeps /health public", async () => {
    const res = await fetch(`${base}/health`);
    assert.equal(res.status, 200);
  });

  it("returns 400 for malformed JSON", async () => {
    const res = await fetch(`${base}/v1/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...bearer(analyst.key) },
      body: "{not json",
    });
    assert.equal(res.status, 400);
    const body = await res.json();
    assert.match(body.error, /Malformed JSON/);
  });

  it("returns 413 for an oversized body", async () => {
    const big = "x".repeat(1024 * 1024 + 100);
    const res = await fetch(`${base}/v1/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...bearer(analyst.key) },
      body: JSON.stringify({ message: big }),
    });
    assert.equal(res.status, 413);
  });

  it("rejects an invalid seal ID format", async () => {
    const res = await fetch(`${base}/v1/sealed/..%2F..%2Fetc`, {
      headers: bearer(analyst.key),
    });
    assert.equal(res.status, 400);
  });

  it("stores only hashed keys, never the raw key", () => {
    const keys = loadApiKeys(config);
    assert.ok(keys.length >= 3);
    for (const record of keys) {
      assert.match(record.hash, /^[a-f0-9]{128}$/);
      assert.ok(![analyst.key, lead.key, head.key].includes(record.hash));
    }
  });

  it("writes an audit log line per request with the key ID, never the key", async () => {
    await fetch(`${base}/v1/credits`, { headers: bearer(analyst.key) });
    const logPath = apiAuditLogPath(config);
    assert.ok(existsSync(logPath));
    const lines = readFileSync(logPath, "utf8").trim().split("\n");
    assert.ok(lines.length >= 1);
    const last = JSON.parse(lines[lines.length - 1]);
    assert.equal(last.key_id, analyst.id);
    assert.equal(last.role, "analyst");
    assert.equal(last.path, "/v1/credits");
    assert.equal(last.status, 200);
    assert.match(last.body_sha512 ?? "null", /^[a-f0-9]{128}$|^null$/);
    assert.ok(!JSON.stringify(lines).includes(analyst.key));
  });
});

describe("rate limiting", () => {
  const config = isolatedConfig(18792, { requests_per_minute: 1, burst: 2 });
  ensureVault(config);
  const firewall = new FraudFirewall(config);
  const server = startServer(firewall);
  const base = `http://127.0.0.1:${config.server.port}`;
  const key = createApiKey(config, "analyst");

  after(async () => {
    await server.close();
    rmSync(config.storage.vault_dir, { recursive: true, force: true });
  });

  it("returns 429 with Retry-After after the burst is exhausted", async () => {
    const first = await fetch(`${base}/v1/credits`, { headers: bearer(key.key) });
    assert.equal(first.status, 200);
    const second = await fetch(`${base}/v1/credits`, { headers: bearer(key.key) });
    assert.equal(second.status, 200);
    const third = await fetch(`${base}/v1/credits`, { headers: bearer(key.key) });
    assert.equal(third.status, 429);
    assert.ok(Number(third.headers.get("retry-after")) >= 1);
  });
});
