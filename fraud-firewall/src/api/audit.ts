import { createHash } from "node:crypto";
import { existsSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";
import { appendJsonl } from "../storage/vault.js";
import type { FirewallConfig } from "../core/types.js";
import type { AuthContext } from "./auth.js";

export interface AuditEntry {
  time: string;
  key_id: string | null;
  role: string | null;
  method: string;
  path: string;
  status: number;
  body_sha512: string | null;
}

export function apiAuditLogPath(config: FirewallConfig): string {
  return join(config.storage.vault_dir, "api-audit.jsonl");
}

function dayOf(date: Date): string {
  return date.toISOString().slice(0, 10);
}

/**
 * Append one JSON line per request to vault/api-audit.jsonl, rotating the
 * previous day's log to api-audit-<date>.jsonl when the day changes.
 * The raw API key is never logged — only its key ID.
 */
export function appendApiAudit(
  config: FirewallConfig,
  entry: Omit<AuditEntry, "time">,
): void {
  const path = apiAuditLogPath(config);
  const today = dayOf(new Date());
  if (existsSync(path)) {
    const mtimeDay = dayOf(statSync(path).mtime);
    if (mtimeDay !== today) {
      renameSync(path, join(config.storage.vault_dir, `api-audit-${mtimeDay}.jsonl`));
    }
  }
  appendJsonl(path, { time: new Date().toISOString(), ...entry });
}

export function sha512Hex(data: string | null): string | null {
  if (data === null) return null;
  return createHash("sha512").update(data, "utf8").digest("hex");
}

export type { AuthContext };
