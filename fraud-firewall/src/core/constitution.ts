import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { sha512, stableStringify } from "./crypto.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

export interface Constitution {
  version: string;
  title: string;
  status: string;
  priority: string;
  prime_directives: Array<{ id: number; name: string; rule: string }>;
  triple_verification: {
    thesis: string;
    antithesis: string;
    synthesis: string;
  };
  constraints: {
    cannot_suppress_findings: boolean;
    must_report_all_contradictions: boolean;
    must_seal_evidence: boolean;
    auto_escalate_critical: boolean;
    verum_never_receives_evidence: boolean;
  };
  privacy_hard_rules: string[];
  ai_system_prompts: Record<string, string>;
  hash_standard: string;
  seal_protocol: string;
  blockchain: string;
}

let cached: Constitution | null = null;

/**
 * The default MUST track the newest ratified constitution. It sat at "5.2.7"
 * after v6.0.0 was ratified, which split the system's brain: seals were
 * stamped v6.0.0 (config.constitution_version) while every AI system prompt
 * (models.ts, mistral.ts) was still built from the superseded v5.2.7 text.
 * constitution-current.test.ts locks the default to the newest vN.json on disk.
 */
export const CURRENT_CONSTITUTION_VERSION = "6.0.0";

export function loadConstitution(version = CURRENT_CONSTITUTION_VERSION): Constitution {
  if (cached && cached.version === version) return cached;
  const path = join(__dirname, "..", "constitution", `v${version}.json`);
  cached = JSON.parse(readFileSync(path, "utf8")) as Constitution;
  return cached;
}

function rulesetPayload(constitution: Constitution): Record<string, unknown> {
  const rules = constitution.prime_directives.map(
    (d) => `${d.id}. ${d.name}: ${d.rule}`,
  );
  return {
    version: constitution.version,
    rules,
    constraints: constitution.constraints,
    privacy_hard_rules: constitution.privacy_hard_rules,
    triple_verification: constitution.triple_verification,
  };
}

/** Machine-readable ruleset embedded into every seal. */
export function constitutionRuleset(constitution: Constitution): {
  version: string;
  hash: string;
  rules: string[];
  constraints: Constitution["constraints"];
  privacy_hard_rules: string[];
} {
  const payload = rulesetPayload(constitution);
  return {
    version: constitution.version,
    hash: sha512(stableStringify(payload)),
    rules: payload.rules as string[],
    constraints: constitution.constraints,
    privacy_hard_rules: constitution.privacy_hard_rules,
  };
}

/** Recompute the ruleset hash and confirm it matches — tamper check. */
export function verifyConstitutionIntegrity(): boolean {
  try {
    const constitution = loadConstitution();
    return (
      constitutionRuleset(constitution).hash ===
      sha512(stableStringify(rulesetPayload(constitution)))
    );
  } catch {
    return false;
  }
}

export function systemPromptFor(
  model: keyof Constitution["ai_system_prompts"] | string,
  constitution: Constitution = loadConstitution(),
): string {
  const base =
    constitution.ai_system_prompts[model] ??
    "You are Verum Omnis. Report truth. Never suppress findings.";
  const ruleset = constitutionRuleset(constitution);
  return [
    base,
    "",
    `CONSTITUTION v${constitution.version} — BINDING`,
    constitution.priority,
    ...ruleset.rules.map((r) => `- ${r}`),
    "",
    "PRIVACY HARD RULES:",
    ...constitution.privacy_hard_rules.map((r) => `- ${r}`),
    "",
    "CONSTRAINTS:",
    `- cannot_suppress_findings=${constitution.constraints.cannot_suppress_findings}`,
    `- must_report_all_contradictions=${constitution.constraints.must_report_all_contradictions}`,
    `- must_seal_evidence=${constitution.constraints.must_seal_evidence}`,
    `- auto_escalate_critical=${constitution.constraints.auto_escalate_critical}`,
    `- verum_never_receives_evidence=${constitution.constraints.verum_never_receives_evidence}`,
  ].join("\n");
}
