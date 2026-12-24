/**
 * @jest-environment node
 *
 * Verifies parametric `pill` tag box geometry and side-by-side `columns`
 * rendering with full-height vertical divider strokes (e.g. `S2 | 210`).
 */
import {
  DEFAULT_SETTINGS,
  TAG_STYLE_BOXES,
  drawTag,
  planCommit,
  tagColumns,
  tagOutline,
  type Command,
  type CommandRequest,
  type DrawingItem,
  type ModelState,
  type Primitive,
  type ViewElement,
} from "../src";

let seq = 0;
function commit(head: ModelState, command: Command): ModelState {
  seq += 1;
  const req: CommandRequest = {
    idempotencyKey: `pill-tag-${seq}-key`,
    baseRevision: head.revision,
    actor: { id: "a", name: "Agent", kind: "agent" },
    command,
  };
  const d = planCommit(head, [], req, () => "2026-12-09T00:00:00.000Z");
  if (!d.ok) throw new Error(`${command.type} refused: ${d.error.message}`);
  return d.model;
}

describe("parametric pill tag box and side-by-side columns with vertical divider", () => {
  it("generates stadium pill outline with semicircular caps of radius h/2", () => {
    expect(TAG_STYLE_BOXES).toContain("pill");
    const w = 12;
    const h = 4;
    const pts = tagOutline("pill", w, h);
    expect(pts.length).toBeGreaterThanOrEqual(20);
    const xs = pts.map((p) => p.x);
    const ys = pts.map((p) => p.y);
    expect(Math.min(...xs)).toBeCloseTo(-(w / 2 + h / 2), 4);
    expect(Math.max(...xs)).toBeCloseTo(w / 2 + h / 2, 4);
    expect(Math.min(...ys)).toBeCloseTo(-h / 2, 4);
    expect(Math.max(...ys)).toBeCloseTo(h / 2, 4);
  });

  it("renders side-by-side compartments with a full-height vertical divider and supports clearing columns on update", () => {
    let m: ModelState = {
      modelId: "pill-tag-test",
      revision: 0 as ModelState["revision"],
      elements: {},
      connections: [],
      settings: DEFAULT_SETTINGS,
    };
    m = commit(m, { type: "create_level", levelId: "lvl-1", name: "Level 1", elevationMm: 0 });
    m = commit(m, {
      type: "save_part_types",
      types: [
        {
          typeId: "pt-diff",
          definition: {
            familyName: "Diffuser",
            typeName: "Supply 24x24",
            category: "air_terminal",
            typeParams: [],
            typeValues: {},
            instanceParams: [
              { name: "mark", label: "Mark", kind: "text", default: "" },
              { name: "cfm", label: "CFM", kind: "number", default: 0 },
            ],
            tagFields: ["mark", "cfm"],
            source: { kind: "builtin", libraryVersion: "1" },
            connectors: [],
            geometry: [{ kind: "box", center: [0, 0, 2700], size: [600, 600, 150] }],
            symbol: [{ kind: "rect", center: [0, 0], size: [600, 600] }],
          },
        },
      ],
    });
    m = commit(m, {
      type: "place_part",
      partId: "diff-1",
      typeId: "pt-diff",
      levelId: "lvl-1",
      position: { x: 2000, y: 2000 },
      offsetMm: 2700,
      mark: "S2",
      values: { mark: "S2", cfm: 210 },
    });
    m = commit(m, {
      type: "create_view",
      viewId: "v-plan",
      name: "Plan",
      viewType: "floor_plan",
      crop: { min: { x: 0, y: 0 }, max: { x: 5000, y: 5000 } },
      props: { level: "Level 1", scale: 48 },
    });
    m = commit(m, {
      type: "create_tag_style",
      styleId: "ts-pill",
      name: "Terminal Pill",
      lines: ["{mark} | {cfm}"],
      columns: ["{mark}", "{cfm}"],
      textSizeMm: 2.2,
      box: "pill",
      leader: false,
    });
    m = commit(m, {
      type: "add_drawing_item",
      itemId: "tag-1",
      ownerId: "v-plan",
      shape: "tag",
      points: [{ x: 2500, y: 2500 }],
      tag: { elementId: "diff-1", template: "fields", leader: false, styleId: "ts-pill" },
    });

    const item = m.elements["tag-1"] as DrawingItem;
    const view = m.elements["v-plan"] as ViewElement;
    expect(tagColumns(m, item.tag!)).toEqual(["S2", "210"]);

    const prims: Primitive[] = [];
    drawTag({ model: m, view, toPaper: (p) => ({ x: p.x / 48, y: p.y / 48 }), scale: 48, prims }, item);

    const texts = prims.filter((p): p is Extract<Primitive, { kind: "text" }> => p.kind === "text");
    expect(texts.map((t) => t.text)).toEqual(["S2", "210"]);
    // Side-by-side: same Y, S2 strictly left of 210.
    expect(texts[0]!.at.y).toBeCloseTo(texts[1]!.at.y, 4);
    expect(texts[0]!.at.x).toBeLessThan(texts[1]!.at.x);

    // Full-height vertical divider line strictly between S2 and 210.
    const lines = prims.filter((p): p is Extract<Primitive, { kind: "line" }> => p.kind === "line");
    const expectedHeight = 2.2 + 1.2 + 1;
    const dividers = lines.filter(
      (l) =>
        Math.abs(l.a.x - l.b.x) < 1e-4 &&
        l.a.x > texts[0]!.at.x &&
        l.a.x < texts[1]!.at.x &&
        Math.abs(Math.abs(l.b.y - l.a.y) - expectedHeight) < 1e-3,
    );
    expect(dividers.length).toBe(1);

    // A style from an old file may hold text or a number here; the tag still draws.
    const stored = (columns: unknown): ModelState => {
      const state = JSON.parse(JSON.stringify(m));
      state.elements["ts-pill"].entry.columns = columns;
      return state;
    };
    expect(tagColumns(stored("AB"), item.tag!)).toEqual(["A", "B"]);
    expect(tagColumns(stored(42), item.tag!)).toBeNull();

    // Clearing columns via update_tag_style restores vertical lines mode.
    m = commit(m, { type: "update_tag_style", styleId: "ts-pill", columns: [] });
    expect(tagColumns(m, item.tag!)).toBeNull();
    const primsAfter: Primitive[] = [];
    drawTag({ model: m, view, toPaper: (p) => ({ x: p.x / 48, y: p.y / 48 }), scale: 48, prims: primsAfter }, item);
    const textsAfter = primsAfter.filter((p): p is Extract<Primitive, { kind: "text" }> => p.kind === "text");
    expect(textsAfter.map((t) => t.text)).toEqual(["S2 | 210"]);
  });
});
