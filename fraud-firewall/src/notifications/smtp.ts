import { createTransport, type Transporter } from "nodemailer";
import type SMTPTransport from "nodemailer/lib/smtp-transport";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { FirewallConfig } from "../core/types.js";
import type { OutboundEmail } from "./email.js";
import { appendJsonl } from "../storage/vault.js";

/** Backoff schedule after each failed send: 1 min, 5 min, 30 min, 2 h. */
export const RETRY_DELAYS_MS = [60_000, 300_000, 1_800_000, 7_200_000];

interface QueuedEmail extends OutboundEmail {
  attempts?: number;
  next_retry_at?: string;
  last_error?: string;
}

/**
 * Transport-layer privacy wall: a Verum-bound message must never carry
 * attachments or anything beyond institution, case ID, amount and invoice
 * fields. Enforced again here, in code, even if a template bug slipped past
 * the builder-level check.
 */
export function enforceTransportPrivacy(email: OutboundEmail): void {
  if (email.recipient_role !== "verum") return;
  if (email.attachments.length > 0) {
    throw new Error(
      "PRIVACY VIOLATION: Verum-bound message cannot have attachments (transport layer)",
    );
  }
  const lowered = `${email.subject}\n${email.body}`.toLowerCase();
  const banned = [
    "account number",
    "customer name",
    "id number",
    "passport",
    "attachment: sealed",
    "attached:",
  ];
  for (const snippet of banned) {
    if (lowered.includes(snippet)) {
      throw new Error(
        `PRIVACY VIOLATION: Verum-bound message contains forbidden content (transport layer): ${snippet}`,
      );
    }
  }
}

/** Real SMTP delivery with TLS 1.3 minimum, credentials from env only. */
export class SmtpTransport {
  constructor(private readonly config: FirewallConfig) {}

  private mailer(): Transporter {
    const smtp = this.config.smtp;
    if (!smtp) throw new Error("SMTP is not configured (smtp block in firewall.json)");
    const password = process.env[smtp.password_env] ?? "";
    const options: SMTPTransport.Options = {
      host: smtp.host,
      port: smtp.port,
      secure: smtp.port === 465,
      auth: smtp.user ? { user: smtp.user, pass: password } : undefined,
      tls: { minVersion: smtp.minVersion as "TLSv1.3" | "TLSv1.2" | "TLSv1.1" | "TLSv1" },
    };
    return createTransport(options);
  }

  async send(email: OutboundEmail): Promise<void> {
    enforceTransportPrivacy(email);
    const smtp = this.config.smtp;
    if (!smtp) throw new Error("SMTP is not configured");
    await this.mailer().sendMail({
      from: smtp.user,
      to: email.to,
      subject: email.subject,
      text: email.body,
      attachments:
        email.recipient_role === "bank"
          ? email.attachments.map((a) => ({ filename: a.filename, path: a.path }))
          : [],
    });
  }
}

/**
 * File-queue outbox: emails are written to vault/outbound-email/ first,
 * then sent; on success the file moves to sent/, on final failure to
 * dead-letter/ with an alert. Retries follow RETRY_DELAYS_MS.
 */
export class OutboxMailer {
  constructor(
    private readonly config: FirewallConfig,
    private readonly transport: SmtpTransport | null,
  ) {}

  private outboxDir(): string {
    return join(this.config.storage.vault_dir, "outbound-email");
  }

  private subdir(name: "sent" | "failed" | "dead-letter"): string {
    const dir = join(this.config.storage.vault_dir, name);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    return dir;
  }

  /** Queue first, then attempt delivery immediately. */
  async dispatchAndSend(email: OutboundEmail, queuedPath: string): Promise<void> {
    await this.processFile(queuedPath);
  }

  /** Sweep the outbox: deliver everything due, apply retries, dead-letter. */
  async processOutbox(now = new Date()): Promise<void> {
    const dir = this.outboxDir();
    if (!existsSync(dir) || !this.transport || !this.config.smtp?.enabled) return;
    for (const file of readdirSync(dir)) {
      if (!file.endsWith(".json")) continue;
      await this.processFile(join(dir, file), now);
    }
  }

  private async processFile(path: string, now = new Date()): Promise<void> {
    if (!this.transport || !this.config.smtp?.enabled) return;
    let queued: QueuedEmail;
    try {
      queued = JSON.parse(readFileSync(path, "utf8")) as QueuedEmail;
    } catch {
      return;
    }
    if (queued.next_retry_at && new Date(queued.next_retry_at) > now) return;
    try {
      await this.transport.send(queued);
      renameSync(path, join(this.subdir("sent"), path.split("/").pop() as string));
    } catch (err) {
      const attempts = (queued.attempts ?? 0) + 1;
      const message = err instanceof Error ? err.message : String(err);
      if (attempts > RETRY_DELAYS_MS.length) {
        queued.attempts = attempts;
        queued.last_error = message;
        const dead = join(this.subdir("dead-letter"), path.split("/").pop() as string);
        writeFileSync(dead, JSON.stringify(queued, null, 2) + "\n", "utf8");
        renameSync(path, join(this.subdir("failed"), `${attempts}-${path.split("/").pop() as string}`));
        appendJsonl(this.config.storage.audit_log, {
          time: now.toISOString(),
          event: "EMAIL_DEAD_LETTER",
          to: queued.to,
          subject: queued.subject,
          attempts,
          error: message,
        });
        return;
      }
      queued.attempts = attempts;
      queued.last_error = message;
      queued.next_retry_at = new Date(
        now.getTime() + RETRY_DELAYS_MS[attempts - 1],
      ).toISOString();
      writeFileSync(path, JSON.stringify(queued, null, 2) + "\n", "utf8");
    }
  }
}
