import { sha512 } from "../core/crypto.js";
import type { FirewallConfig } from "../core/types.js";
import { appendJsonl } from "../storage/vault.js";

/**
 * Log one line per model exchange to the AI audit log (ai-audit.jsonl):
 * timestamp, model, and SHA-512 hashes of the prompt and the output —
 * never the raw prompt/output bodies.
 */
export function logModelExchange(
  config: FirewallConfig,
  model: string,
  prompt: string,
  output: string | null,
): void {
  appendJsonl(config.storage.audit_log, {
    time: new Date().toISOString(),
    event: "MODEL_EXCHANGE",
    model,
    prompt_sha512: sha512(prompt),
    output_sha512: output === null ? null : sha512(output),
    output_chars: output === null ? 0 : output.length,
  });
}
