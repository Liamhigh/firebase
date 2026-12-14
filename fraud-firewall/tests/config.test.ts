import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { loadConfig } from "../src/core/config.js";

const CONFIG_PATH = join(process.cwd(), "config/firewall.json");

const WIRED_VARS = [
  "INSTITUTION_NAME",
  "INSTITUTION_ID",
  "JURISDICTION",
  "FRAUD_DEPARTMENT_EMAIL",
  "FIREWALL_PORT",
  "FIREWALL_VAULT_DIR",
  "AMOUNT_THRESHOLD_ZAR",
  "HIGH_RISK_COUNTRY_CODES",
  "SUSPICIOUS_PATTERN_THRESHOLD",
  "VERUM_COMMISSION_EMAIL",
  "VERUM_VERIFY_URL",
  "ANCHOR_MODE",
  "VERUM_COMMISSION_PERCENT",
  "VO_FIREWALL_CONFIG",
  "VO_OTS_MODE",
] as const;

afterEach(() => {
  for (const name of WIRED_VARS) delete process.env[name];
});

describe("loadConfig env overrides", () => {
  it("loads firewall.json unchanged when no env vars are set", () => {
    const config = loadConfig(CONFIG_PATH);
    assert.equal(config.institution.name, "Demo Bank of South Africa");
    assert.equal(config.server.port, 8787);
    assert.equal(config.rules.amount_threshold_zar, 250000);
  });

  it("applies institution overrides", () => {
    process.env.INSTITUTION_NAME = "First Test Bank";
    process.env.INSTITUTION_ID = "FTB-01";
    process.env.JURISDICTION = "NA";
    process.env.FRAUD_DEPARTMENT_EMAIL = "fraud@ftb.example";
    const config = loadConfig(CONFIG_PATH);
    assert.equal(config.institution.name, "First Test Bank");
    assert.equal(config.institution.code, "FTB-01");
    assert.equal(config.institution.jurisdiction, "NA");
    assert.equal(
      config.institution.fraud_department_email,
      "fraud@ftb.example",
    );
  });

  it("applies FIREWALL_PORT to server.port", () => {
    process.env.FIREWALL_PORT = "9999";
    const config = loadConfig(CONFIG_PATH);
    assert.equal(config.server.port, 9999);
  });

  it("applies rule thresholds", () => {
    process.env.AMOUNT_THRESHOLD_ZAR = "50000";
    process.env.SUSPICIOUS_PATTERN_THRESHOLD = "0.65";
    process.env.HIGH_RISK_COUNTRY_CODES = "KP, IR ,SY,CU";
    const config = loadConfig(CONFIG_PATH);
    assert.equal(config.rules.amount_threshold_zar, 50000);
    assert.equal(config.rules.anomaly_score_threshold, 0.65);
    assert.deepEqual(config.rules.geo_blocklist, ["KP", "IR", "SY", "CU"]);
  });

  it("applies Verum overrides", () => {
    process.env.VERUM_COMMISSION_EMAIL = "commission@verum.example";
    process.env.VERUM_VERIFY_URL = "https://verum.example/verify";
    const config = loadConfig(CONFIG_PATH);
    assert.equal(config.verum.commission_email, "commission@verum.example");
    assert.equal(config.verum.verify_url, "https://verum.example/verify");
    assert.equal(config.verum.commission_percent, 20);
  });

  it("rewrites every storage path under FIREWALL_VAULT_DIR", () => {
    process.env.FIREWALL_VAULT_DIR = "/opt/bank/vault";
    const config = loadConfig(CONFIG_PATH);
    assert.equal(config.storage.vault_dir, "/opt/bank/vault");
    assert.equal(config.storage.ledger_file, "/opt/bank/vault/seal-credit-ledger.json");
    assert.equal(config.storage.audit_log, "/opt/bank/vault/ai-audit.jsonl");
    assert.equal(config.storage.alerts_dir, "/opt/bank/vault/alerts");
    assert.equal(config.storage.invoices_dir, "/opt/bank/vault/invoices");
    assert.equal(config.storage.sealed_dir, "/opt/bank/vault/sealed");
    assert.equal(config.storage.evidence_dir, "/opt/bank/vault/evidence");
    assert.equal(config.storage.findings_dir, "/opt/bank/vault/findings");
  });

  it("maps ANCHOR_MODE=online to VO_OTS_MODE=live", () => {
    process.env.ANCHOR_MODE = "online";
    loadConfig(CONFIG_PATH);
    assert.equal(process.env.VO_OTS_MODE, "live");
  });

  it("maps ANCHOR_MODE=offline to VO_OTS_MODE=offline", () => {
    process.env.ANCHOR_MODE = "offline";
    loadConfig(CONFIG_PATH);
    assert.equal(process.env.VO_OTS_MODE, "offline");
  });

  it("refuses to start on a non-numeric AMOUNT_THRESHOLD_ZAR", () => {
    process.env.AMOUNT_THRESHOLD_ZAR = "fifty-thousand";
    assert.throws(() => loadConfig(CONFIG_PATH), /AMOUNT_THRESHOLD_ZAR/);
  });

  it("refuses to start on an invalid ANCHOR_MODE", () => {
    process.env.ANCHOR_MODE = "sometimes";
    assert.throws(() => loadConfig(CONFIG_PATH), /ANCHOR_MODE/);
  });

  it("refuses a commission percent other than 20", () => {
    process.env.VERUM_COMMISSION_PERCENT = "25";
    assert.throws(() => loadConfig(CONFIG_PATH), /20%/);
  });

  it("accepts VERUM_COMMISSION_PERCENT=20", () => {
    process.env.VERUM_COMMISSION_PERCENT = "20";
    const config = loadConfig(CONFIG_PATH);
    assert.equal(config.verum.commission_percent, 20);
  });
});
