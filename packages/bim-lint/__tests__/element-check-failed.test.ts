/**
 * @jest-environment node
 *
 * An element check that crashes must say so, as document checks do. Each case
 * here used to end in a silent catch, so the element looked as clean as one
 * that had been checked.
 */
import { ANALYTICAL_STAND_IN_KEY, ELEMENT_KIND_POINT, withUpgradePolicy, type BimElement, type Command, type PartInstance, type ViewElement } from "@permitzip/bim-kernel";
import { contribute, definePack, PACK_CONTRACT_VERSION, PackSet, withPackSet } from "@permitzip/bim-kernel/packs";
import { ALL_RULES, isNotChecked, LintEngine, type RuleDef } from "../src";
import { straightPiece } from "../../bim-kernel/__tests__/fixtures/j9-pieces";
import { config, id, Model, SUPPLY } from "./fixtures";

const meta = { version: 0, authoredRev: {} };
const options = { config: config({ ruleset: "issue", include_linked: false }) };

function only(...ruleIds: string[]): RuleDef[] {
  const rules = ALL_RULES.filter((r) => ruleIds.includes(r.id));
  expect(rules).toHaveLength(ruleIds.length);
  return rules;
}

function notChecked(m: Model, ...ruleIds: string[]) {
  const engine = new LintEngine(only(...ruleIds));
  engine.build(m.head);
  return engine.check(options).filter(isNotChecked).map((f) => [f.rule, f.elementIds, f.message]);
}

describe("an element check that crashes", () => {
  let logged: jest.SpyInstance;
  beforeEach(() => { logged = jest.spyOn(console, "error").mockImplementation(() => undefined); });
  afterEach(() => logged.mockRestore());

  it("zero-flow-terminal: names the terminal whose airflow doesn't work out", () => {
    const m = new Model();
    const type = straightPiece("Slot diffuser");
    m.put({
      ...meta, id: id("t"), kind: "part_type",
      definition: { ...type, category: "air_terminal", typeValues: { cfm: 100, slots: 0 }, connectors: type.connectors.map((c) => ({ ...c, flow: { formula: "cfm / slots" } })) },
    } as BimElement);
    m.put({ ...meta, id: id("d"), kind: "part", typeId: id("t"), levelId: id("lvl-1"), position: { x: 0, y: 0 }, offsetMm: 2500, rotationDeg: 0, mark: "D-1", values: {} } as unknown as PartInstance);
    expect(notChecked(m, "zero-flow-terminal")).toEqual([["zero-flow-terminal", ["d"], expect.stringMatching(/not checked for airflow\. The check failed: .*zero/i)]]);
  });

  it("connector rules: each names the run whose ends can't be read", () => {
    const m = new Model();
    const [run] = m.duct("sa", SUPPLY, [[0, 0], [10, 0]], 9).filter((x) => m.head.elements[x]?.kind === "run_segment");
    const saved = run ? m.head.elements[run] : undefined;
    if (saved?.kind !== "run_segment") throw new Error("Fixture run missing");
    const engine = new LintEngine(only("connector-touching-not-joined", "connector-end-type-mismatch"));
    engine.build(m.head);
    expect(engine.check(options)).toEqual([]);
    const { links: _links, ...unlinked } = saved;
    engine.build({ ...m.head, elements: { ...m.head.elements, [saved.id]: unlinked as BimElement } });
    expect(engine.check(options).map((f) => [f.rule, f.elementIds, isNotChecked(f)]).sort()).toEqual([
      ["connector-end-type-mismatch", [run], true],
      ["connector-touching-not-joined", [run], true],
    ]);
  });

  it.each([
    ["touching it", {}],
    ["joined to it", { end: { elementId: "bad", port: "start" } }],
  ])("connector rules: one broken run costs its neighbour %s nothing", (_case, links) => {
    const m = new Model();
    const run = (name: string, x0: number, x1: number, more: object) => ({
      ...meta, id: id(name), kind: "run_segment", levelId: "lvl-1", systemId: "sys", domain: "duct", size: { shape: "rect", width: 100, height: 100 },
      branches: [], flow: 0, start: { x: x0, y: 0, z: 1000 }, end: { x: x1, y: 0, z: 1000 }, ...more,
    }) as unknown as BimElement;
    // Three ducts in a row: e and d are sound and touch at x = -1000; bad has no links and meets d at x = 0.
    m.put(run("e", -2000, -1000, { links: {} }), run("d", -1000, 0, { links }), run("bad", 0, 1000, {}));
    const engine = new LintEngine(only("connector-touching-not-joined", "connector-end-type-mismatch"));
    engine.build(m.head);
    expect(engine.check(options).map((f) => [f.rule, f.elementIds, isNotChecked(f)]).sort()).toEqual([
      ["connector-end-type-mismatch", ["bad"], true],
      ["connector-touching-not-joined", ["bad"], true],
      ["connector-touching-not-joined", ["d", "e"], false],
    ]);
  });

  it("connector and airflow rules: report a part whose own name can't be read", () => {
    const m = new Model();
    // With no slots the airflow doesn't work out. With one, the connectors resolve and the name is read.
    const terminal = (slots: number) => {
      const type = straightPiece("Slot diffuser");
      m.put({
        ...meta, id: id("t"), kind: "part_type",
        definition: { ...type, familyName: 123, category: "air_terminal", typeValues: { cfm: 100, slots }, connectors: type.connectors.map((c) => ({ ...c, flow: { formula: "cfm / slots" } })) },
      } as unknown as BimElement);
      m.put({ ...meta, id: id("d"), kind: "part", typeId: id("t"), levelId: id("lvl-1"), position: { x: 0, y: 0 }, offsetMm: 2500, rotationDeg: 0, mark: "", values: {} } as unknown as PartInstance);
    };
    terminal(0);
    expect(notChecked(m, "zero-flow-terminal")).toEqual([["zero-flow-terminal", ["d"], expect.stringMatching(/^d not checked for airflow/)]]);
    terminal(1);
    expect(notChecked(m, "connector-service-mismatch")).toEqual([["connector-service-mismatch", ["d"], expect.stringMatching(/^d's connections not checked/)]]);
  });

  it("off-linked-drawing: names the drawing whose view is gone, once however many walls there are", () => {
    const m = new Model();
    withUpgradePolicy(() => true, () => {
      m.ok({
        type: "place_underlay", underlayId: "cad", levelId: "lvl-1", placement: { kind: "level", levelId: "lvl-1" },
        source: { format: "dxf", provider: "local.cad", ref: "synthetic/A-101.dxf", name: "A-101.dxf" }, calibration: { method: "cad_units", unit: "mm" },
        vectors: { cadUnit: "mm", layers: [{ name: "A-WALL", visible: true }], segments: [[0, 0, 3000, 0, 0]], bounds: { minX: 0, minY: 0, maxX: 3000, maxY: 1 } },
      } as Command);
      for (const [i, wallId] of ["w1", "w2"].entries()) {
        m.ok({ type: "create_element", elementId: wallId, kind: "wall", levelId: "lvl-1", placement: { kind: "line", start: { x: 0, y: i * 5000 }, end: { x: 3000, y: i * 5000 } }, size: { thicknessMm: 200, heightMm: 3000 } });
      }
    });
    expect(notChecked(m, "off-linked-drawing")).toEqual([]);
    const cad = m.head.elements.cad;
    if (cad?.kind !== "drawing_underlay") throw new Error("Fixture drawing missing");
    m.put({ ...cad, placement: { kind: "view_plane", viewId: id("gone") } });
    expect(notChecked(m, "off-linked-drawing")).toEqual([["off-linked-drawing", ["cad"], "Linked drawing A-101.dxf not checked. The check failed: A-101.dxf's host plane could not be resolved."]]);
    // A name that isn't text, or no source at all: the report falls back to the id.
    for (const source of [{ ...cad.source, name: 123 }, undefined]) {
      m.put({ ...cad, placement: { kind: "view_plane", viewId: id("gone") }, source } as unknown as BimElement);
      expect(notChecked(m, "off-linked-drawing")).toEqual([["off-linked-drawing", ["cad"], expect.stringMatching(/^Linked drawing cad not checked/)]]);
    }
  });

  it("clash-hard: names an add-on's element whose body fails to build, until it builds", () => {
    const pack = definePack({ id: "zzcn", name: "Cornices (test)", version: "1.0.0", kernel: `^${PACK_CONTRACT_VERSION}` }, [
      contribute(ELEMENT_KIND_POINT, [{
        kind: "zzcn.cornice", label: "Cornice", nature: "physical",
        solid(el: object) {
          if (Reflect.get(el, "profile") === "missing") throw new Error("no such profile");
          return null;
        },
      }]),
    ]);
    withPackSet(PackSet.create([pack]), () => {
      const m = new Model();
      m.duct("sa", SUPPLY, [[0, 0], [10, 0]], 9);
      const cornice = (profile: string, values = {}) => ({ ...meta, id: id("c1"), kind: "zzcn.cornice", profile, values }) as unknown as BimElement;
      m.put(cornice("missing"));
      const engine = new LintEngine(only("clash-hard"));
      engine.build(m.head);
      const found = (ids?: string[]) => engine.check({ ...options, ...(ids ? { ids } : {}) }).map((f) => [f.elementIds, isNotChecked(f), f.message]);
      expect(found()).toEqual([[["c1"], true, expect.stringMatching(/not checked for clashes\. The check failed: no such profile$/)]]);
      // An edit elsewhere isn't told about it again.
      expect(found(["sa-1"])).toEqual([]);
      // An analytical stand-in is in no clash pair, so there is nothing it wasn't checked for.
      m.put(cornice("missing", { [ANALYTICAL_STAND_IN_KEY]: true }));
      engine.advance(m.head, ["c1"]);
      expect(found()).toEqual([]);
      m.put(cornice("ogee"));
      engine.advance(m.head, ["c1"]);
      expect(found()).toEqual([]);
    });
  });

  it("clash-hard: runs for a host whose context has no unbuiltBodies", () => {
    const m = new Model();
    m.duct("sa", SUPPLY, [[0, 0], [10, 0]], 9);
    const [clash] = only("clash-hard");
    if (!clash) throw new Error("Rule missing");
    let ran = 0;
    const engine = new LintEngine([{ ...clash, run: ({ unbuiltBodies: _none, ...older }, el) => { ran += 1; clash.run(older, el); } }]);
    engine.build(m.head);
    expect(engine.check(options)).toEqual([]);
    expect(ran).toBeGreaterThan(0);
  });

  it("a diagram that can't be evaluated counts as touched by an electrical edit, so its own rules run on it", () => {
    const m = new Model();
    m.placeRtu("rtu-1", { x: 5000, y: 5000 });
    const diagram = new Proxy({}, { get() { throw new Error("injected fault"); } });
    const view = (viewId: string, props: object) => ({ ...meta, id: id(viewId), kind: "view", name: viewId, viewType: "drafting", cropMin: { x: 0, y: 0 }, cropMax: { x: 1, y: 1 }, props }) as unknown as ViewElement;
    m.put(view("broken", { diagram }), view("plain", {}));
    const ran: string[] = [];
    const engine = new LintEngine([{ id: "zz-seen", version: 1, pack: "documents", severity: "info", title: "Test", scope: "document", kinds: ["view"], run: (_ctx, el) => { ran.push(el.id); } }]);
    engine.build(m.head);
    engine.check({ ...options, ids: ["rtu-1"] });
    expect(ran).toEqual(["broken"]);
  });
});
