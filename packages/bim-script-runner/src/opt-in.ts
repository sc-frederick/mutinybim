/**
 * The opt-in add-on list a host reads at start-up (#447): package names in
 * `MUTINYBIM_OPT_IN_ADDONS`, separated by commas. Each package exports its
 * add-on as `addOnPack`. The script runner reads the list when it is bundled:
 * the build loads each listed module once, in a throwaway process, to read
 * and check its manifest (`optInProbeModule`, `checkOptInProbe`), then the
 * sealed child carries each one behind a loader (`optInPacksModule`). A run
 * loads only the add-ons its model pins, so an add-on nobody pinned never
 * runs its code.
 */
import { z } from "zod";
import { checkOptInList, optInAddOnNames as readOptInAddOnNames, type OptInAddOn, type OptInProbe } from "@permitzip/bim-kernel/packs";

// The list's reader and check are shared with the model server (`@permitzip/bim-kernel/packs`, `opt-in-list.ts`).
export { OPT_IN_ADDONS_ENV, OPT_IN_INVENTORY_FILE, type OptInAddOn, type OptInProbe, type OptInProbeEntry } from "@permitzip/bim-kernel/packs";

/** The package names the list holds, in order, without repeats; throws naming any entry that isn't a package name. */
export function optInAddOnNames(env: Readonly<Record<string, string | undefined>> = process.env): readonly string[] {
  return readOptInAddOnNames(env);
}

/**
 * The source of the build's throwaway probe: loads each listed module, one at
 * a time, and prints the first-party ids and each `addOnPack` manifest as
 * JSON. It runs once, at build time, never in the script child.
 */
export function optInProbeModule(specifiers: readonly string[]): string {
  const loaders = specifiers.map((s) => `  [${JSON.stringify(s)}, () => import(${JSON.stringify(s)})],`);
  return [
    'import { writeFileSync } from "node:fs";',
    'import { FIRST_PARTY_ADDONS } from "@permitzip/bim-first-party";',
    'import { optInProbeEntry } from "@permitzip/bim-kernel/packs";',
    "const listed: [string, () => Promise<Record<string, unknown>>][] = [",
    ...loaders,
    "];",
    "async function probe() {",
    "  const entries: unknown[] = [];",
    "  for (const [name, load] of listed) {",
    "    try {",
    "      entries.push(optInProbeEntry(name, await load()));",
    "    } catch (err) {",
    "      entries.push({ package: name, loadError: err instanceof Error ? err.message : String(err) });",
    "    }",
    "  }",
    "  // To the file the build names, not stdout: a listed module may print while it loads.",
    "  writeFileSync(process.argv[2] as string, JSON.stringify({ firstPartyIds: FIRST_PARTY_ADDONS.map((p) => p.manifest.id), entries }));",
    "}",
    "void probe();",
    "",
  ].join("\n");
}

/** The file the probe writes. A manifest's id and version are checked with the list. */
const optInProbeSchema: z.ZodType<OptInProbe> = z.looseObject({
  firstPartyIds: z.array(z.string()),
  entries: z.array(z.looseObject({
    package: z.string(),
    loadError: z.string().optional(),
    hasPack: z.boolean().optional(),
    id: z.unknown().optional(),
    version: z.unknown().optional(),
    firstParty: z.boolean().optional(),
  })),
});

/** The probe's file as it was written; throws when it isn't one. */
export function readOptInProbe(text: string): OptInProbe {
  const probe = optInProbeSchema.safeParse(JSON.parse(text));
  if (!probe.success) throw new Error("The script machine's opt-in add-on list couldn't be checked: loading the listed modules left no readable result.");
  return probe.data;
}

/** The carried add-ons, in list order; throws, naming every problem, when a module won't load, has no add-on, is first-party, or repeats an id. */
export function checkOptInProbe(probe: OptInProbe): readonly OptInAddOn[] {
  const { carried, problems } = checkOptInList(probe);
  if (problems.length > 0) throw new Error(`The script machine's opt-in add-on list is wrong: ${problems.join("; ")}.`);
  return carried;
}

/**
 * The source that stands in for `opt-in-packs.ts` in the bundle: one entry per
 * carried add-on, with its id and version and a loader. The loader is a
 * dynamic import, so the bundle keeps the module's code behind it, not run
 * until a run that pins the add-on calls it.
 */
export function optInPacksModule(carried: readonly OptInAddOn[]): string {
  const entries = carried.map((a) => `  { package: ${JSON.stringify(a.package)}, id: ${JSON.stringify(a.id)}, version: ${JSON.stringify(a.version)}, load: () => import(${JSON.stringify(a.package)}).then((m) => m.addOnPack) },`);
  return `export const OPT_IN_ADDONS = [\n${entries.join("\n")}\n];\n`;
}
