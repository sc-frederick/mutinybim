/**
 * @jest-environment node
 *
 * #66, circuits: a group in the file that is a served-from link (the export's
 * `IfcDistributionCircuit` with its `MutinyBIM_Circuit` set) comes back as a
 * `service_link` between the parts its source and members became, made with
 * `create_service_link`'s own checks, named back by those parts, and keeping
 * its GlobalId. One the command would refuse stays in the report with the
 * command's reason.
 *
 * An imported board's type values come back from the file (#135 step 5), so
 * the electrical-room circuits come back on a plain import. The tests written
 * before that put the board's voltage, phases and circuit count on its type
 * with a wrapping rule; they still do, and still say what they said.
 */
import {
  DEFAULT_SETTINGS,
  KERNEL_IMPORT_RULES,
  asRevision,
  builtinPartType,
  executeCommand,
  gatedRecordFeatures,
  landImport,
  type BimElement,
  type ImportRuleDef,
  type ModelState,
  type PartInstance,
  type ServiceLink,
} from "@permitzip/bim-kernel";
import { runScript, sliceModel, type ScriptDefinition } from "@permitzip/bim-script";
import { PROTOCOL_FEATURES } from "@permitzip/bim-sync";
import { exportIfc, importIfc } from "../src";
import { Log } from "../../bim-kernel/__tests__/a13a-fixtures";
import electricalRoom from "../../bim-script/examples/electrical-room";
import plumbingRiser from "../../bim-script/examples/plumbing-riser";
import rooftopUnit from "../../bim-script/examples/rooftop-unit";

const FEATURES = [...new Set([...Object.values(PROTOCOL_FEATURES), ...gatedRecordFeatures()])];
const PROJECT = { id: "2c9a7e14-5b3d-4f86-a1e0-7d4c3b2a1f09", name: "Synthetic examples" };
const BOARD = "IfcElectricDistributionBoard";

async function build(def: ScriptDefinition): Promise<ModelState> {
  const m = new Log({ modelId: "examples", revision: asRevision(0), elements: {}, connections: [], settings: DEFAULT_SETTINGS });
  const out = await runScript(def, { slice: sliceModel(m.head, def.manifest.reads, [], FEATURES), values: {}, scriptHash: "sha256:import-service-links" });
  if (out.kind !== "edits") throw new Error(`expected edits, got ${out.kind}`);
  for (const batch of out.batches) m.ok(batch);
  return m.head;
}

const exported = (model: ModelState): string => exportIfc({ model, project: PROJECT, timeStamp: "2026-11-12T00:00:00" }).text;
const empty = (): ModelState => ({ modelId: "readback", revision: asRevision(0), elements: {}, connections: [], settings: DEFAULT_SETTINGS });

const partRule = KERNEL_IMPORT_RULES.find((r) => r.id === "kernel.part");
if (!partRule) throw new Error("no kernel.part rule");

/** `kernel.part`, with a board's type given the values a board is read as a source by. */
const partWithBoardValues: ImportRuleDef = {
  ...partRule,
  convert(p, ctx) {
    if (p.entity !== BOARD) return partRule.convert(p, ctx);
    return partRule.convert(p, {
      ...ctx,
      shared: (key, make) =>
        ctx.shared(key, () => {
          const made = make();
          if (typeof made === "string" || made.kind !== "part_type") return made;
          const withValues = {
            ...made,
            definition: {
              ...made.definition,
              typeParams: [
                { name: "voltage", label: "Voltage", kind: "number", unit: "v", min: 0 },
                { name: "phases", label: "Phases", kind: "choice", choices: ["1", "3"] },
                { name: "circuits", label: "Circuits", kind: "number", unit: "count", min: 0 },
              ],
              typeValues: { voltage: 208, phases: "1", circuits: 30 },
            },
          };
          return withValues as typeof made;
        }),
    });
  },
};

/** The kernel's rules; a board comes in as a source, and the products named in `stay` don't come in. */
function rules(opts: { readonly stay?: ReadonlySet<string> } = {}): ImportRuleDef[] {
  return KERNEL_IMPORT_RULES.map((rule) => {
    if (rule.id !== "kernel.part") return rule;
    return { ...partWithBoardValues, convert: (p, ctx) => (opts.stay?.has(p.sourceId) ? { ok: false, reason: "this test leaves it out" } : partWithBoardValues.convert(p, ctx)) };
  });
}

function readBack(text: string, withRules?: ImportRuleDef[]) {
  return importIfc(text, { model: empty(), referenceId: "ref", sourceKey: "rt", sourceId: "rt", label: "Round trip", disciplines: ["architecture", "electrical"], ...(withRules ? { rules: withRules } : {}) });
}

const links = (els: Iterable<BimElement>): ServiceLink[] => [...els].filter((e): e is ServiceLink => e.kind === "service_link");
const parts = (els: Iterable<BimElement>): PartInstance[] => [...els].filter((e): e is PartInstance => e.kind === "part");
const circuitIds = (text: string): string[] => [...text.matchAll(/IFCDISTRIBUTIONCIRCUIT\('([^']+)'/g)].map((m) => m[1] ?? "").sort();
const aboutGroups = (notes: readonly string[]): string[] => notes.filter((n) => n.includes("brought in ("));

/** The GlobalIds of the products of one entity that the file puts in the circuit of that name. */
function inCircuit(text: string, circuit: string, entity: string): string[] {
  const lines = text.split(/\r?\n/);
  const group = lines.find((l) => l.includes("=IFCDISTRIBUTIONCIRCUIT(") && l.includes(`'${circuit}'`))?.split("=")[0];
  const rel = lines.find((l) => l.includes("=IFCRELASSIGNSTOGROUP(") && l.endsWith(`,${group});`)) ?? "";
  const members = /\(([#\d,]+)\)/.exec(rel)?.[1]?.split(",") ?? [];
  return members.flatMap((ref) => {
    const line = lines.find((l) => l.startsWith(`${ref}=${entity}(`));
    return line ? [line.split("'")[1] ?? ""] : [];
  });
}

describe("served-from links come back from the file's groups", () => {
  let model: ModelState;
  let text: string;
  beforeAll(async () => {
    model = await build(electricalRoom);
    text = exported(model);
  });

  it("electrical-room on a plain import: the board's values come back from the file, so both circuits do, with no wrapping rule", () => {
    const { report, records } = readBack(text);
    expect(links(records).map((l) => l.description).sort()).toEqual(["Bedroom receptacles", "Living room receptacles"]);
    expect(aboutGroups(report.notes)).toEqual([]);
    expect(landImport(empty(), records).dropped).toEqual([]);
  });

  it("with the board's values on its type, both circuits come back: source, members, positions, rating, and the names back on both sides", () => {
    const was = links(Object.values(model.elements));
    const plan = readBack(text, rules());
    expect(aboutGroups(plan.report.notes)).toEqual([]);
    expect(plan.report.classes.find((c) => c.classId === "mep.service_link")).toMatchObject({ converted: 2, linked: [] });
    const landed = landImport(empty(), plan.records);
    expect(landed.dropped).toEqual([]);
    const now = links(Object.values(landed.model.elements));
    expect(now.map((l) => l.description).sort()).toEqual(["Bedroom receptacles", "Living room receptacles"]);
    const els = landed.model.elements;
    for (const link of now) {
      const before = was.find((l) => l.description === link.description);
      expect(before).toBeDefined();
      expect(link).toMatchObject({ trade: "electrical", role: "branch", electrical: { ratingA: 20 } });
      expect(link.source).toMatchObject({ port: "bus", positions: before?.source.positions });
      expect(link.members.map((m) => m.connector)).toEqual((before?.members ?? []).map((m) => m.connector));
      expect(link.provenance).toMatchObject({ source: "rt" });
      // The source lists the link, and every member names it against its connector.
      const source = els[link.source.elementId];
      expect(source).toMatchObject({ kind: "part", mark: "LP-1" });
      expect(source?.kind === "part" ? source.feeds : []).toContain(link.id);
      for (const m of link.members) {
        const part = els[m.elementId];
        expect(part?.kind === "part" ? part.served?.[m.connector] : undefined).toBe(link.id);
      }
    }
    // Nothing else names a link.
    const named = parts(Object.values(els)).flatMap((p) => [...(p.feeds ?? []), ...Object.values(p.served ?? {})]);
    expect(new Set(named)).toEqual(new Set(now.map((l) => l.id)));
    expect(named).toHaveLength(2 + 11);
  });

  it("a link keeps its GlobalId across export, import and export again", () => {
    const landed = landImport(empty(), readBack(text, rules()).records);
    const again = exported(landed.model);
    expect(circuitIds(text)).toHaveLength(2);
    expect(circuitIds(again)).toEqual(circuitIds(text));
    // And a second import of that file brings the same two links back.
    const second = readBack(again, rules());
    expect(links(second.records).map((l) => l.id).sort()).toEqual(links(Object.values(landed.model.elements)).map((l) => l.id).sort());
  });

  it("the link commands go on working on a link that came in", () => {
    const landed = landImport(empty(), readBack(text, rules()).records);
    const [link] = links(Object.values(landed.model.elements));
    if (!link) throw new Error("no link came in");
    const edited = executeCommand(landed.model, { type: "edit_service_link", linkId: link.id, description: "Renamed here", electrical: { ratingA: 15 } });
    expect(edited.ok).toBe(true);
    if (!edited.ok) return;
    expect(edited.model.elements[link.id]).toMatchObject({ description: "Renamed here", electrical: { ratingA: 15 }, provenance: link.provenance });
    const last = link.members[link.members.length - 1];
    if (!last) throw new Error("the link has no members");
    const removed = executeCommand(edited.model, { type: "remove_link_members", linkId: link.id, elementIds: [last.elementId] });
    expect(removed.ok).toBe(true);
    if (!removed.ok) return;
    expect(Reflect.get(removed.model.elements[last.elementId] ?? {}, "served")).toBeUndefined();
    const added = executeCommand(removed.model, { type: "add_link_members", linkId: link.id, members: [{ elementId: last.elementId }] });
    expect(added.ok).toBe(true);
    const moved = executeCommand(landed.model, { type: "edit_service_link", linkId: link.id, positions: [5] });
    expect(moved.ok && moved.model.elements[link.id]).toMatchObject({ source: { positions: [5] } });
  });

  it("lands whole at chunk size 3 as at the default: no revision holds half a link", () => {
    const plan = readBack(text, rules());
    const whole = landImport(empty(), plan.records);
    const small = landImport(empty(), plan.records, { size: 3 });
    expect(small.dropped).toEqual([]);
    expect(small.revisions).toBeGreaterThan(1);
    expect(links(Object.values(small.model.elements))).toHaveLength(2);
    const strip = (els: ModelState["elements"]) => Object.fromEntries(Object.entries(els).map(([id, el]) => [id, { ...el, version: 0, authoredRev: {} }]));
    expect(strip(small.model.elements)).toEqual(strip(whole.model.elements));
  });

  it("a link with a member that stays on the linked model isn't brought in, and the report names the member", () => {
    const [guid] = inCircuit(text, "Bedroom receptacles", "IFCOUTLET");
    if (!guid) throw new Error("the circuit has no outlet in the export");
    const plan = readBack(text, rules({ stay: new Set([guid]) }));
    const came = links(plan.records);
    expect(came.map((l) => l.description)).toEqual(["Living room receptacles"]);
    const [note] = aboutGroups(plan.report.notes);
    expect(note).toMatch(/^1 circuit or feeder wasn't brought in \(Bedroom receptacles\): 1 of the 5 things on it didn't come in as a part \(.+\); anything in it that converted came in on its own, so set it up again by hand$/);
    // The four members that did come in name no link, and the board lists only the one that came.
    const landed = landImport(empty(), plan.records);
    expect(landed.dropped).toEqual([]);
    const named = parts(Object.values(landed.model.elements)).flatMap((p) => [...(p.feeds ?? []), ...Object.values(p.served ?? {})]);
    expect(new Set(named)).toEqual(new Set(came.map((l) => l.id)));
  });

  it("a link whose source stays on the linked model isn't brought in, and the report names the source", () => {
    const [guid] = inCircuit(text, "Bedroom receptacles", "IFCELECTRICDISTRIBUTIONBOARD");
    if (!guid) throw new Error("the circuit has no board in the export");
    const plan = readBack(text, rules({ stay: new Set([guid]) }));
    expect(links(plan.records)).toEqual([]);
    expect(aboutGroups(plan.report.notes)).toEqual([
      "2 circuits and feeders weren't brought in (Bedroom receptacles and Living room receptacles): LP-1, which feeds it, didn't come in as a part; anything in them that converted came in on its own, so set them up again by hand",
    ]);
  });

  describe("a file another tool wrote: the group, and no MutinyBIM set", () => {
    /** The same file with the circuit sets under another tool's name: the groups and their members are all it says. */
    const foreign = () => text.replace(/'MutinyBIM_Circuit'/g, "'OtherTool_Circuit'");

    it("the one member that can feed the others is taken as the source, positions are chosen here, and the report says so", () => {
      const plan = readBack(foreign(), rules());
      const landed = landImport(empty(), plan.records);
      expect(landed.dropped).toEqual([]);
      const now = links(Object.values(landed.model.elements));
      expect(now).toHaveLength(2);
      for (const link of now) {
        expect(landed.model.elements[link.source.elementId]).toMatchObject({ kind: "part", mark: "LP-1" });
        expect(link.source.positions).toHaveLength(1);
        expect(link.members).toHaveLength(link.description === "Bedroom receptacles" ? 5 : 6);
      }
      expect(new Set(now.flatMap((l) => l.source.positions)).size).toBe(2);
      expect(plan.report.notes).toContain("Bedroom receptacles: the file doesn't say what feeds it, so it was taken to be LP-1; change it if that is wrong");
      // The GlobalId is the group's own, so it is kept here too.
      expect(circuitIds(exported(landed.model))).toEqual(circuitIds(text));
    });

    it("with nothing in the group able to feed the others, the link stays in the report with that reason", () => {
      // The board's values under another tool's names too: nothing says they are its parameters, so it has none.
      const plan = readBack(foreign().replace(/'MutinyBIM_ParameterKeys'/g, "'OtherTool_Keys'").replace(/'Pset_ElectricalDeviceCommon'/g, "'OtherTool_Electrical'"));
      expect(links(plan.records)).toEqual([]);
      expect(aboutGroups(plan.report.notes)).toEqual([
        "2 circuits and feeders weren't brought in (Bedroom receptacles and Living room receptacles): the file doesn't say which of the things in it feeds the others, and none of them can feed anything as they came in; anything in them that converted came in on its own, so set them up again by hand",
      ]);
    });
  });

  it("a rating whose unit the file doesn't settle isn't taken for amperes: the link comes in with the default, and the report says the value wasn't brought in", () => {
    const bare = text.replace(/IFCPROPERTYSINGLEVALUE\('Rating',\$,IFCELECTRICCURRENTMEASURE\(20\.\),\$\)/g, "IFCPROPERTYSINGLEVALUE('Rating',$,IFCREAL(35.),$)");
    expect(bare).not.toBe(text);
    const plan = readBack(bare, rules());
    expect(links(plan.records).map((link) => link.electrical)).toEqual([{ ratingA: 20 }, { ratingA: 20 }]);
    expect(plan.report.notes).toContain("Bedroom receptacles: its breaker rating wasn't brought in (the file's value couldn't be read as one a link here takes); set it again");
  });

  it("a rating on a duct link is left out: the link still comes in, and the report says so", () => {
    const unit = builtinPartType("builtin:rtu-5-ton@1");
    if (!unit) throw new Error("missing the 5 ton rooftop unit");
    const m = new Log(empty());
    m.ok({ type: "create_level", levelId: "L1", name: "Level 1", elevationMm: 0 });
    m.ok({ type: "place_part", partId: "rtu", typeId: unit.id, partType: unit.definition, levelId: "L1", position: { x: 0, y: 0 }, mark: "RTU-1", values: {} });
    m.ok({ type: "create_service_link", linkId: "duct", sourceId: "rtu", members: [], description: "Supply" });
    const rated = exported(m.head).replace(/(#\d+)=IFCPROPERTYSINGLEVALUE\('Adapter',[^\n]*/, "$&\n#9999999=IFCPROPERTYSINGLEVALUE('Rating',$,IFCELECTRICCURRENTMEASURE(20.),$);")
      .replace(/('MutinyBIM_Circuit',\$,\()/, "$1#9999999,");
    const { report, records } = readBack(rated);
    expect(links(records).map((l) => [l.trade, l.electrical])).toEqual([["mechanical", undefined]]);
    expect(aboutGroups(report.notes)).toEqual([]);
    expect(report.notes).toContain("Supply: its breaker rating wasn't brought in, because this link can't keep it");
  });

  it("a rating in a unit the property names and this can't read isn't taken for the project's unit", () => {
    // The property names its own unit, one only its name describes (kiloamperes): 0.02 of it is not 0.02 A.
    const named = text
      .split("IFCPROPERTYSINGLEVALUE('Rating',$,IFCELECTRICCURRENTMEASURE(20.),$)")
      .join("IFCPROPERTYSINGLEVALUE('Rating',$,IFCELECTRICCURRENTMEASURE(0.02),#990002)")
      .replace(/ENDSEC;\s*END-ISO-10303-21;/, "#990001=IFCDIMENSIONALEXPONENTS(0,0,0,1,0,0,0);\n#990002=IFCCONTEXTDEPENDENTUNIT(#990001,.ELECTRICCURRENTUNIT.,'kA');\nENDSEC;\nEND-ISO-10303-21;");
    expect(named).toContain("#990002=IFCCONTEXTDEPENDENTUNIT");
    expect(named).toContain("IFCELECTRICCURRENTMEASURE(0.02),#990002");
    const plan = readBack(named, rules());
    expect(links(plan.records).map((link) => link.electrical)).toEqual([{ ratingA: 20 }, { ratingA: 20 }]);
    expect(plan.report.notes).toContain("Bedroom receptacles: its breaker rating wasn't brought in (the file's value couldn't be read as one a link here takes); set it again");
    // A unit the property names that isn't in the file at all is no better.
    const dangling = named.replace("#990002=IFCCONTEXTDEPENDENTUNIT(#990001,.ELECTRICCURRENTUNIT.,'kA');\n", "");
    expect(links(readBack(dangling, rules()).records).map((link) => link.electrical)).toEqual([{ ratingA: 20 }, { ratingA: 20 }]);
  });

  it("a rating in milliamperes is read in amperes", () => {
    const unit = /#(\d+)=IFCSIUNIT\(\*,\.ELECTRICCURRENTUNIT\.,\$,\.AMPERE\.\);/.exec(text);
    if (!unit) throw new Error("the export has no ampere unit to change");
    const milli = text.replace(unit[0], `#${unit[1]}=IFCSIUNIT(*,.ELECTRICCURRENTUNIT.,.MILLI.,.AMPERE.);`).replace(/IFCELECTRICCURRENTMEASURE\(20\.\)/g, "IFCELECTRICCURRENTMEASURE(15000.)");
    expect(links(readBack(milli, rules()).records).map((link) => link.electrical)).toEqual([{ ratingA: 15 }, { ratingA: 15 }]);
  });
});

describe("systems the examples group stay as they were", () => {
  it("imports the rooftop-unit and plumbing-riser systems", async () => {
    for (const [name, def, systems, notes] of [
      ["rooftop-unit", rooftopUnit, 2, []],
      ["plumbing-riser", plumbingRiser, 2, []], // sanitary, and the vents (#271)
    ] as const) {
      const model = await build(def);
      const plan = importIfc(exported(model), { model: empty(), referenceId: "ref", sourceKey: "rt", sourceId: "rt", label: "Round trip", disciplines: ["mechanical"] });
      expect([name, plan.records.filter((r) => r.kind === "mep_system").length, aboutGroups(plan.report.notes)]).toEqual([name, systems, notes]);
      expect(links(plan.records)).toEqual([]);
      expect(landImport(empty(), plan.records).dropped).toEqual([]);
    }
  });
});
