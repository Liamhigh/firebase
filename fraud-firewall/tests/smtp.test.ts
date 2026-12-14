import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync, readdirSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SMTPServer } from "smtp-server";
import { loadConfig } from "../src/core/config.js";
import { SmtpTransport, OutboxMailer, enforceTransportPrivacy } from "../src/notifications/smtp.js";
import type { OutboundEmail } from "../src/notifications/email.js";
import type { FirewallConfig } from "../src/core/types.js";

function testConfig(root: string, smtp: FirewallConfig["smtp"]): FirewallConfig {
  const base = loadConfig(join(process.cwd(), "config/firewall.json"));
  return {
    ...base,
    storage: {
      vault_dir: root,
      ledger_file: join(root, "ledger.json"),
      audit_log: join(root, "audit.jsonl"),
      alerts_dir: join(root, "alerts"),
      invoices_dir: join(root, "invoices"),
      sealed_dir: join(root, "sealed"),
    },
    smtp,
  };
}

const bankEmail: OutboundEmail = {
  to: "fraud@bank.example",
  subject: "[FRAUD-DETECTED] CASE-1",
  body: "Report body",
  attachments: [{ filename: "sealed.pdf", path: "/tmp/sealed.pdf" }],
  recipient_role: "bank",
};

const verumEmail: OutboundEmail = {
  to: "commission@verum.example",
  subject: "[FRAUD-COMMISSION] Bank -- CASE-1 -- ZAR 300",
  body: "Institution: Bank\nCase Reference: CASE-1\nFraud Amount: ZAR 1500",
  attachments: [],
  recipient_role: "verum",
};

describe("SMTP transport", () => {
  const received: Array<{ to: string; subject: string }> = [];
  const SMTP_PORT = 18825;
  const server = new SMTPServer({
    port: SMTP_PORT,
    disableReverseLookup: true,
    hideSTARTTLS: true,
    authOptional: true,
    onAuth: (_auth, _session, cb) => cb(null, { user: "firewall@bank.example" }),
    onMailFrom: (_addr, _session, cb) => cb(),
    onRcptTo: (_addr, _session, cb) => cb(),
    onData: (stream, _session, cb) => {
      let raw = "";
      stream.on("data", (c) => (raw += c.toString()));
      stream.on("end", () => {
        const to = /To: ([^\r\n]+)/.exec(raw)?.[1] ?? "";
        const subject = /Subject: ([^\r\n]+)/.exec(raw)?.[1] ?? "";
        received.push({ to, subject });
        cb();
      });
    },
  });

  after(async () => {
    await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()));
  });

  it("delivers a bank email through a real SMTP server and refuses Verum attachments at the transport layer", async () => {
    await new Promise<void>((resolvePromise) => server.listen(SMTP_PORT, "127.0.0.1", () => resolvePromise()));
    process.env.SMTP_PASSWORD = "test-password";
    const root = mkdtempSync(join(tmpdir(), "vo-fw-smtp-"));
    try {
      const config = testConfig(root, {
        enabled: true,
        host: "127.0.0.1",
        port: SMTP_PORT,
        user: "firewall@bank.example",
        password_env: "SMTP_PASSWORD",
        minVersion: "TLSv1.2",
      });
      const transport = new SmtpTransport(config);
      await transport.send(verumEmail);
      assert.equal(received.length, 1);
      assert.match(received[0].to, /commission@verum\.example/);

      assert.throws(
        () => enforceTransportPrivacy({ ...verumEmail, attachments: [{ filename: "ev.pdf", path: "/tmp/ev.pdf" }] }),
        /PRIVACY VIOLATION/,
      );
      await assert.rejects(
        transport.send({ ...verumEmail, attachments: [{ filename: "ev.pdf", path: "/tmp/ev.pdf" }] }),
        /PRIVACY VIOLATION/,
      );
      assert.equal(received.length, 1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("outbox retries then dead-letters a permanently failing message", async () => {
    const root = mkdtempSync(join(tmpdir(), "vo-fw-outbox-"));
    try {
      const config = testConfig(root, {
        enabled: true,
        host: "127.0.0.1",
        port: 1, // nothing listens here
        user: "firewall@bank.example",
        password_env: "SMTP_PASSWORD",
        minVersion: "TLSv1.2",
      });
      const outbox = new OutboxMailer(config, new SmtpTransport(config));
      const outboxDir = join(root, "outbound-email");
      mkdirSync(outboxDir, { recursive: true });
      const queued = join(outboxDir, "msg.json");
      writeFileSync(queued, JSON.stringify(verumEmail), "utf8");

      const now = new Date();
      for (let i = 0; i < 5; i++) {
        await outbox.processOutbox(new Date(now.getTime() + i * 10_000_000));
      }
      assert.ok(existsSync(join(root, "dead-letter", "msg.json")));
      assert.ok(!existsSync(queued));
      const audit = readFileSync(join(root, "audit.jsonl"), "utf8");
      assert.match(audit, /EMAIL_DEAD_LETTER/);
      const sentDir = join(root, "sent");
      assert.ok(!existsSync(sentDir) || readdirSync(sentDir).length === 0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
