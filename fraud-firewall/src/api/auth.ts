import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { join } from "node:path";
import { readJson, writeJson } from "../storage/vault.js";
import type { FirewallConfig } from "../core/types.js";

export const ROLES = [
  "analyst",
  "lead",
  "counsel",
  "compliance_officer",
  "head",
] as const;
export type Role = (typeof ROLES)[number];

const ROLE_RANK: Record<Role, number> = {
  analyst: 0,
  lead: 1,
  counsel: 2,
  compliance_officer: 3,
  head: 4,
};

export function isRole(value: string): value is Role {
  return (ROLES as readonly string[]).includes(value);
}

export function hasMinimumRole(role: Role, minimum: Role): boolean {
  return ROLE_RANK[role] >= ROLE_RANK[minimum];
}

export interface ApiKeyRecord {
  id: string;
  role: Role;
  /** SHA-512 hex of the raw key — the raw key is never stored. */
  hash: string;
  created_at: string;
}

export interface CreatedKey {
  id: string;
  role: Role;
  /** Raw key — returned once at creation; never stored. */
  key: string;
}

export function hashKey(rawKey: string): string {
  return createHash("sha512").update(rawKey, "utf8").digest("hex");
}

export function apiKeysPath(config: FirewallConfig): string {
  return join(config.storage.vault_dir, "api-keys.json");
}

export function loadApiKeys(config: FirewallConfig): ApiKeyRecord[] {
  return readJson<ApiKeyRecord[]>(apiKeysPath(config)) ?? [];
}

export function createApiKey(config: FirewallConfig, role: Role): CreatedKey {
  if (!isRole(role)) {
    throw new Error(`Unknown role "${role}". Valid roles: ${ROLES.join(", ")}`);
  }
  const key = randomBytes(32).toString("hex");
  const record: ApiKeyRecord = {
    id: `key-${randomBytes(8).toString("hex")}`,
    role,
    hash: hashKey(key),
    created_at: new Date().toISOString(),
  };
  const keys = loadApiKeys(config);
  keys.push(record);
  writeJson(apiKeysPath(config), keys);
  return { id: record.id, role, key };
}

export interface AuthContext {
  keyId: string;
  role: Role;
}

/**
 * Authenticate a request via `Authorization: Bearer <key>`. Keys are compared
 * as SHA-512 hashes with crypto.timingSafeEqual — never with ===.
 * Returns null when the header is missing or no key matches.
 */
export function authenticate(
  config: FirewallConfig,
  authorizationHeader: string | undefined,
): AuthContext | null {
  if (!authorizationHeader) return null;
  const match = /^Bearer\s+(.+)$/i.exec(authorizationHeader.trim());
  if (!match) return null;
  const hash = hashKey(match[1]);
  const hashBuf = Buffer.from(hash, "utf8");
  for (const record of loadApiKeys(config)) {
    const recordBuf = Buffer.from(record.hash, "utf8");
    if (recordBuf.length === hashBuf.length && timingSafeEqual(recordBuf, hashBuf)) {
      return { keyId: record.id, role: record.role };
    }
  }
  return null;
}
