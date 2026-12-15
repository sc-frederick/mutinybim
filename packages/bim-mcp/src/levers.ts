/**
 * Experiment (#1091), off unless MUTINYBIM_AGENT_LEVERS=1: changes that aim to cut an agent's turns and the
 * context it re-sends each turn, measured with MutinyBench before any of them is proposed.
 *
 * - The tool list leaves out validation limits (lengths, item counts, ranges). The server still enforces them.
 * - The instructions and the index send a script straight to bim_run_script, which already stops on an error
 *   with its line; bim_check_output stays for a lint without running.
 * - bim_model_summary without model_id reads the server's only model.
 */
export const agentLevers = (): boolean => process.env.MUTINYBIM_AGENT_LEVERS === "1";

const LIMIT_KEYS = new Set(["minLength", "maxLength", "minItems", "maxItems", "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "$schema", "propertyNames"]);

/** A JSON schema without the limits an agent never needs to see; the server's own validation is unchanged. */
export function withoutLimits(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(withoutLimits);
  if (!schema || typeof schema !== "object") return schema;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(schema)) {
    if (LIMIT_KEYS.has(key)) continue;
    // `additionalProperties: {}` and `false` say nothing an agent acts on.
    if (key === "additionalProperties" && (value === false || (value && typeof value === "object" && Object.keys(value).length === 0))) continue;
    out[key] = withoutLimits(value);
  }
  return out;
}
