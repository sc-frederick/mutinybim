/** @jest-environment node */
import { partTypeDefinitionSchema, planSymbolResize, resolveGeometry, resolveSymbol } from "../src";
import { activeSymbolRegistry, withSymbolRegistry, withSymbolRows } from "../src/categories";
import { resolvePartPlan } from "../src/drawing/part-outline";
import { elementPlanBox } from "../src/drawing/plan-bounds";
import { twoLevels } from "./a13a-fixtures";

function fixture(fixed: boolean) {
  const log = twoLevels("plan-symbol");
  log.ok({ type: "create_view", viewId: "plan", name: "Plan", viewType: "floor_plan", props: { level: "L1", scale: 50 } });
  log.ok({
    type: "place_part", partId: "stop", typeId: "type", levelId: "L1", position: { x: 0, y: 0 }, mark: "A",
    partType: {
      familyName: "Stop", typeName: "600", category: "generic", typeParams: [], typeValues: {}, connectors: [],
      instanceParams: [
        { name: "w", label: "Width", kind: "length", min: fixed ? 600 : 100, max: 600, default: 600 },
        { name: "d", label: "Depth", kind: "length", default: 300 },
      ],
      symbol: [{ kind: "rect", center: [0, 0], size: [{ param: "w" }, { param: "d" }] }],
      geometry: [{ kind: "box", center: [0, 0, 600], size: [600, 300, 1200] }],
      tagFields: ["mark"], source: { kind: "builtin", libraryVersion: "test" },
    },
  });
  const { plan, stop, type } = log.head.elements;
  if (plan?.kind !== "view" || stop?.kind !== "part" || type?.kind !== "part_type") throw Error("Missing symbol");
  return { log, plan, stop, def: type.definition };
}

it("requires two independently writable lengths even when the width is an instance parameter", () => {
  const { log, plan, stop } = fixture(true);
  expect(planSymbolResize(log.head, plan, stop, 50)).toBeNull();
});

it("replays and undoes just the plan dimensions without altering the body", () => {
  const { log, plan, stop, def } = fixture(false);
  expect(planSymbolResize(log.head, { ...plan, viewType: "section" }, stop, 50)).toBeNull();
  expect(planSymbolResize(log.head, { ...plan, deleted: true }, stop, 50)).toBeNull();
  expect(planSymbolResize(log.head, plan, stop, 0)).toBeNull();
  const axes = planSymbolResize(log.head, plan, stop, 50);
  if (!axes) throw Error("Expected resize grips");
  const change = log.ok({ type: "set_parameters", id: stop.id, scope: "instance", values: { [axes.width.name]: 450, [axes.depth.name]: 200 } });
  const edited = log.head.elements[stop.id];
  if (edited?.kind !== "part") throw Error("Missing part");
  expect(resolveSymbol(def, edited.values)[0]).toMatchObject({ size: { x: 450, y: 200 } });
  expect(resolveGeometry(def, edited.values)).toEqual(resolveGeometry(def, stop.values));
  log.ok({ type: "undo", revision: change.revision });
  const restored = log.head.elements[stop.id];
  if (restored?.kind !== "part") throw Error("Missing restored part");
  expect(resolveSymbol(def, restored.values)).toEqual(resolveSymbol(def, stop.values));
});

it("ignores a fixed registry rectangle while the editable rectangle is hidden at medium detail", () => {
  const { log, plan, stop, def } = fixture(false);
  const symbols = withSymbolRows(activeSymbolRegistry(), [{
    id: "firm:stop", label: "Stop", connectionPoint: [0, 0],
    primitives: [{ kind: "rect", center: [0, 0], size: [600, 300] }],
  }]);
  const type = log.head.elements[stop.typeId];
  if (type?.kind !== "part_type") throw Error("Missing type");
  const definition = partTypeDefinitionSchema.parse({
    ...def,
    symbol: def.symbol.map(s => ({ ...s, detailLevels: ["fine"] })),
    geometry: [],
    model: {
      schema: 2, id: "stop", referencePlanes: [], sketches: [], profiles: [], features: [], types: [], planDisplay: "symbol",
      symbols: [{ id: "fixed", name: "Fixed", view: "plan", detailLevels: ["medium"], symbolId: "firm:stop" }],
    },
  });
  const model = { ...log.head, elements: { ...log.head.elements, [type.id]: { ...type, definition } } };
  withSymbolRegistry(symbols, () => {
    const drawn = resolvePartPlan(model, stop, null, "medium", 50);
    expect(drawn?.symbols).toMatchObject([{ kind: "rect", size: { x: 600, y: 300 } }]);
    expect(planSymbolResize(model, { ...plan, props: { ...plan.props, detailLevel: "medium" } }, stop, 50)).toBeNull();
    expect(planSymbolResize(model, { ...plan, props: { ...plan.props, detailLevel: "fine" } }, stop, 50)).toMatchObject({ width: { name: "w" }, depth: { name: "d" } });
  });
});

it("shows a symbol line by a calculated parameter, and sizes the mark by what the formula reads", () => {
  const log = twoLevels("plan-symbol-when");
  const partType = (formula: string, radius: number | { formula: string } = 1000) => ({
    familyName: "Drain", typeName: "Trench", category: "generic", typeParams: [], typeValues: {}, connectors: [],
    instanceParams: [
      { name: "length", label: "Length", kind: "length" as const, default: 600 },
      { name: "gap", label: "Gap", kind: "length" as const },
      { name: "extra", label: "Extra drains", kind: "number" as const, formula },
    ],
    symbol: [
      { kind: "rect" as const, center: [0, 0] as [number, number], size: [100, 100] as [number, number] },
      { kind: "circle" as const, center: [0, 0] as [number, number], radius, when: { param: "extra", truthy: true } },
    ],
    geometry: [{ kind: "box" as const, center: [0, 0, 50] as [number, number, number], size: [100, 100, 100] as [number, number, number] }],
    tagFields: ["mark"], source: { kind: "builtin" as const, libraryVersion: "test" },
  });
  const place = (partId: string, typeId: string, length: number, formula?: string) =>
    log.ok({ type: "place_part", partId, typeId, levelId: "L1", position: { x: 0, y: 0 }, mark: partId, values: { length }, ...(formula ? { partType: partType(formula) } : {}) });
  place("short", "drain", 600, "(length - 600) / 600");
  place("long", "drain", 1200);
  place("unknown", "no-answer", 1200, "gap / 100");
  const drawn = (id: string) => {
    const part = log.head.elements[id];
    const type = part?.kind === "part" ? log.head.elements[part.typeId] : undefined;
    if (part?.kind !== "part" || type?.kind !== "part_type") throw Error("Missing part");
    return { kinds: resolveSymbol(type.definition, part.values).map((s) => s.kind), right: elementPlanBox(log.head, part)?.maxX };
  };
  expect(drawn("short")).toEqual({ kinds: ["rect"], right: 50 });
  expect(drawn("long")).toEqual({ kinds: ["rect", "circle"], right: 1000 });
  expect(drawn("unknown")).toEqual({ kinds: ["rect"], right: 50 });
  // The type alone can't size this circle; the part can, and it still moves.
  log.ok({ type: "place_part", partId: "sized", typeId: "own-size", levelId: "L1", position: { x: 0, y: 0 }, mark: "sized", values: { gap: 400 }, partType: partType("length / 600", { formula: "gap / 2" }) });
  expect(drawn("sized")).toEqual({ kinds: ["rect", "circle"], right: 200 });
  log.ok({ type: "move_elements", ids: ["sized"], delta: { x: 500, y: 0 } });
});

it("matches a calculated number that carries rounding", () => {
  const def = partTypeDefinitionSchema.parse({
    familyName: "Drain", typeName: "Trench", category: "generic", typeParams: [], typeValues: {}, connectors: [],
    instanceParams: [{ name: "length", label: "Length", kind: "length", default: 600 }, { name: "n", label: "Outlets", kind: "number", formula: "length / 12in" }],
    symbol: [{ kind: "rect", center: [0, 0], size: [100, 100], when: { param: "n", equals: 3 } }],
    geometry: [{ kind: "box", center: [0, 0, 50], size: [100, 100, 100] }], tagFields: ["mark"], source: { kind: "builtin", libraryVersion: "test" },
  });
  expect(resolveSymbol(def, { length: 914.4 })).toHaveLength(1);
  expect(resolveSymbol(def, { length: 915 })).toHaveLength(0);
});

it.each([
  ["hides", "0", 1, { formula: "gap / 2" }, []],
  ["shows", "1", 0, 100, ["line"]],
  ["shows", "1", 1 - 1e-12, 100, ["line"]],
] as const)("leaves moving alone when a formula %s the only line that places the type off a wall", (_, formula, stored, width, kinds) => {
  const log = twoLevels("plan-symbol-wall");
  const line = stored === 1
    ? { kind: "rect" as const, center: [0, 0] as [number, number], size: [100, 100] as [number, number] }
    : { kind: "line" as const, from: [0, { param: "gap" }] as [number, { param: string }], to: [0, 500] as [number, number] };
  log.ok({ type: "create_element", elementId: "w", kind: "wall", levelId: "L1", placement: { kind: "line", start: { x: -2000, y: 0 }, end: { x: 2000, y: 0 } }, size: { thicknessMm: 200 } });
  log.ok({
    type: "place_part", partId: "p", typeId: "t", levelId: "L1", position: { x: 0, y: 3000 }, mark: "p", values: { gap: 400 },
    partType: {
      familyName: "Drain", typeName: "Trench", category: "generic", typeParams: [], typeValues: {}, connectors: [],
      instanceParams: [{ name: "gap", label: "Gap", kind: "length" }, { name: "extra", label: "Extra", kind: "number", formula, default: stored }],
      symbol: [{ ...line, when: { param: "extra", equals: 1 } }],
      geometry: [{ kind: "box", center: [0, 0, 50], size: [width, 100, 100] }],
      tagFields: ["mark"], source: { kind: "builtin", libraryVersion: "test" },
    },
  });
  log.ok({ type: "move_elements", ids: ["p"], delta: { x: 500, y: -2880 } });
  const part = log.head.elements.p;
  const type = part?.kind === "part" ? log.head.elements[part.typeId] : undefined;
  if (part?.kind !== "part" || type?.kind !== "part_type") throw Error("Missing part");
  expect(resolveSymbol(type.definition, part.values).map((s) => s.kind)).toEqual(kinds);
  expect(part.position).toMatchObject({ x: 500, y: 120 });
  expect(part.host).toBeUndefined();
});
