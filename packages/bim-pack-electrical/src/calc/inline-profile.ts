import { isReadonlyArray } from "@permitzip/bim-kernel";
import { DEMAND_PROFILE_LIMITS, DemandProfileError, overrideDemandProfile, validateDemandProfile, type DemandProfile, type DemandProfileRegistry, type DemandRule } from "@permitzip/bim-calc";
import { z } from "zod";

type PlainRecord = Readonly<Record<string, unknown>>;

/** Whether plain data is a whole profile that can be evaluated. */
export const isWholeProfile = (profile: object): profile is DemandProfile => validateDemandProfile(profile).length === 0;

const worded = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";
const words = (max: number) => z.string().regex(/\S/).max(max);
const { key, text, lines } = DEMAND_PROFILE_LIMITS;

const inlineChange = z.object({
  inventoryOnly: z.boolean().optional(),
  id: z.string().max(key), label: words(text), version: words(key),
  overrides: z.array(z.object({ line: words(key), reason: z.string().max(text), by: z.string().max(text).optional(), rule: z.unknown().optional(), factor: z.unknown().optional() })).max(lines),
});

/** Stands in for a rule not checked yet. It is allowed on any class line, whatever the profile measures. */
const UNCHECKED_RULE: DemandRule = { kind: "value_by_count", rows: [{ minUnits: 0, base: 0 }] };

/** `overrideDemandProfile` for a change sent as plain data, refused in the same words. */
function overrideWithPlainData(base: DemandProfile, change: PlainRecord): DemandProfile {
  if (!worded(change.label) || !worded(change.version)) throw new DemandProfileError(`The overridden profile ${change.id} needs a label and a version.`);
  if (!isReadonlyArray(change.overrides)) throw new DemandProfileError(`The overridden profile ${change.id} needs a list of overrides.`);
  for (const given of change.overrides) {
    const override: { readonly line?: unknown; readonly reason?: unknown } = typeof given === "object" && given !== null ? given : {};
    if (!worded(override.line)) throw new DemandProfileError(`An override of ${base.label} doesn't name its line. Its lines: ${base.lines.map((l) => l.key).join(", ")}.`);
    if (!worded(override.reason)) throw new DemandProfileError(`The override of ${override.line} gives no reason. Say why the line departs from ${base.label}.`);
  }
  const parsed = inlineChange.safeParse(change);
  if (!parsed.success) throw new DemandProfileError(`Invalid demand profile change: ${parsed.error.issues.map((issue) => issue.path.join(".") || "change").join(", ")}.`);
  const { overrides, ...identity } = parsed.data;
  // Lay the change over the base with stand-ins, so its lines are checked first, then put in the rules and factors given and check the whole.
  const drafted = overrideDemandProfile(base, {
    ...identity,
    overrides: overrides.map(({ rule, factor, ...decision }) => ({ ...decision, ...(rule === undefined ? {} : { rule: UNCHECKED_RULE }), ...(factor === undefined ? {} : { factor: 1 }) })),
  });
  const given = new Map(overrides.map((override) => [override.line, override]));
  const profile = {
    ...drafted,
    lines: drafted.lines.map((line) => {
      const override = given.get(line.key);
      if (!override) return line;
      return line.kind === "largest_adder" ? { ...line, factor: override.factor } : { ...line, rule: override.rule };
    }),
  };
  if (!isWholeProfile(profile)) throw new DemandProfileError(`That override can't be used: ${validateDemandProfile(profile).join("; ")}.`);
  return profile;
}

/** A profile sent with a read, as plain data: checked, and laid over its base from `saved` when it names one. */
export function resolveInlineProfile(saved: DemandProfileRegistry, profile: PlainRecord): DemandProfile {
  const { id } = profile;
  if (!worded(id)) throw new DemandProfileError("A demand profile needs an id before it can be registered.");
  if (typeof profile.base !== "string") {
    if (!isWholeProfile(profile)) throw new DemandProfileError(`The demand profile ${id} can't be used: ${validateDemandProfile(profile).join("; ")}.`);
    return profile;
  }
  // Take the inline profile's place in the registry, so a missing base or a circle back to it is refused by name.
  saved.add("project", "project", { id, label: "Inline profile", version: "1", base: profile.base, overrides: [] });
  saved.resolve(id);
  return overrideWithPlainData(saved.resolve(profile.base), profile);
}
