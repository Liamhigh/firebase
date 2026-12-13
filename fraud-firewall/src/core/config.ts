import { readFileSync, existsSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { z } from "zod";
import type { FirewallConfig } from "./types.js";

const DEFAULT_CONFIG_PATH = resolve(
  process.cwd(),
  "config",
  "firewall.json",
);

const FirewallConfigSchema = z.object({
  institution: z.object({
    name: z.string().min(1),
    code: z.string().min(1),
    fraud_department_email: z.string().email(),
    jurisdiction: z.string().min(1),
  }),
  verum: z.object({
    commission_email: z.string().email(),
    commission_percent: z.literal(20),
    verify_url: z.string().url(),
  }),
  constitution_version: z.string().min(1),
  nine_brain_version: z.string().min(1),
  seal_protocol: z.string().min(1),
  rules: z.object({
    velocity: z.object({
      max_transactions: z.number().int().positive(),
      window_seconds: z.number().int().positive(),
    }),
    amount_threshold_zar: z.number().positive(),
    geo_blocklist: z.array(z.string().min(1)),
    anomaly_score_threshold: z.number().min(0).max(1),
  }),
  ai: z.object({
    mode: z.enum(["deterministic", "external"]),
    models: z.record(
      z.string(),
      z.object({ role: z.string(), offline: z.boolean() }),
    ),
  }),
  seal_credits: z.object({
    initial_balance: z.number().int().nonnegative(),
    low_balance_threshold: z.number().int().nonnegative(),
  }),
  storage: z.object({
    vault_dir: z.string().min(1),
    ledger_file: z.string().min(1),
    audit_log: z.string().min(1),
    alerts_dir: z.string().min(1),
    invoices_dir: z.string().min(1),
    sealed_dir: z.string().min(1),
    evidence_dir: z.string().min(1).optional(),
    findings_dir: z.string().min(1).optional(),
  }),
  server: z.object({
    host: z.string().min(1),
    port: z.number().int().min(1).max(65535),
    cors_allowed_origins: z.array(z.string()).optional(),
    rate_limit: z
      .object({
        requests_per_minute: z.number().int().positive(),
        burst: z.number().int().positive(),
      })
      .optional(),
  }),
  smtp: z
    .object({
      enabled: z.boolean(),
      host: z.string(),
      port: z.number().int().min(1).max(65535),
      user: z.string(),
      password_env: z.string().min(1),
      minVersion: z.string().min(1),
    })
    .optional(),
});

function requiredNumber(name: string, raw: string): number {
  const value = Number(raw);
  if (!Number.isFinite(value)) {
    throw new Error(`Invalid config: ${name} must be numeric, got "${raw}"`);
  }
  return value;
}

function applyEnvOverrides(config: FirewallConfig): FirewallConfig {
  const env = process.env;
  const merged: FirewallConfig = structuredClone(config);

  if (env.INSTITUTION_NAME) merged.institution.name = env.INSTITUTION_NAME;
  if (env.INSTITUTION_ID) merged.institution.code = env.INSTITUTION_ID;
  if (env.JURISDICTION) merged.institution.jurisdiction = env.JURISDICTION;
  if (env.FRAUD_DEPARTMENT_EMAIL) {
    merged.institution.fraud_department_email = env.FRAUD_DEPARTMENT_EMAIL;
  }
  if (env.FIREWALL_PORT) {
    merged.server.port = requiredNumber("FIREWALL_PORT", env.FIREWALL_PORT);
  }
  if (env.AMOUNT_THRESHOLD_ZAR) {
    merged.rules.amount_threshold_zar = requiredNumber(
      "AMOUNT_THRESHOLD_ZAR",
      env.AMOUNT_THRESHOLD_ZAR,
    );
  }
  if (env.HIGH_RISK_COUNTRY_CODES) {
    merged.rules.geo_blocklist = env.HIGH_RISK_COUNTRY_CODES.split(",")
      .map((code) => code.trim())
      .filter((code) => code.length > 0);
  }
  if (env.SUSPICIOUS_PATTERN_THRESHOLD) {
    merged.rules.anomaly_score_threshold = requiredNumber(
      "SUSPICIOUS_PATTERN_THRESHOLD",
      env.SUSPICIOUS_PATTERN_THRESHOLD,
    );
  }
  if (env.VERUM_COMMISSION_EMAIL) {
    merged.verum.commission_email = env.VERUM_COMMISSION_EMAIL;
  }
  if (env.VERUM_VERIFY_URL) merged.verum.verify_url = env.VERUM_VERIFY_URL;

  if (env.FIREWALL_VAULT_DIR) {
    const oldVault = merged.storage.vault_dir;
    const newVault = env.FIREWALL_VAULT_DIR;
    merged.storage.vault_dir = newVault;
    for (const key of Object.keys(merged.storage) as (keyof typeof merged.storage)[]) {
      const value = merged.storage[key];
      if (typeof value !== "string" || key === "vault_dir") continue;
      const rel = relative(oldVault, value);
      merged.storage[key] = rel.startsWith("..")
        ? join(newVault, basename(value))
        : join(newVault, rel);
    }
  }

  if (env.ANCHOR_MODE) {
    if (env.ANCHOR_MODE !== "offline" && env.ANCHOR_MODE !== "online") {
      throw new Error(
        `Invalid config: ANCHOR_MODE must be "offline" or "online", got "${env.ANCHOR_MODE}"`,
      );
    }
    process.env.VO_OTS_MODE = env.ANCHOR_MODE === "online" ? "live" : "offline";
  }

  if (
    env.VERUM_COMMISSION_PERCENT !== undefined &&
    env.VERUM_COMMISSION_PERCENT !== "20"
  ) {
    throw new Error(
      "Commission percent is hard-coded to 20% per the constitution; refusing to start with a different value",
    );
  }

  return merged;
}

export function loadConfig(path = process.env.VO_FIREWALL_CONFIG): FirewallConfig {
  const configPath = resolve(path || DEFAULT_CONFIG_PATH);
  if (!existsSync(configPath)) {
    throw new Error(`Firewall config not found: ${configPath}`);
  }
  const raw = JSON.parse(readFileSync(configPath, "utf8")) as FirewallConfig;
  if (raw.verum.commission_percent !== 20) {
    throw new Error(
      "Commission percent is hard-coded to 20% per VO-FIREWALL-SPEC-5.2.7",
    );
  }
  const merged = applyEnvOverrides(raw);
  const parsed = FirewallConfigSchema.safeParse(merged);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid firewall config: ${issues}`);
  }
  return parsed.data;
}
