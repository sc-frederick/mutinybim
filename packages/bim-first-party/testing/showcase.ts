import { copyOfShowcase, createShowcaseDemoModel } from "@permitzip/bim-first-party/seed";
import { DEFAULT_LINT_CONFIG, LintEngine, type Finding, type LintConfig, type LintRunOptions } from "@permitzip/bim-lint";
import { buildSheetSceneFor, commandSchema, executeCommand, UNDERLAY_VECTORS_KIND, underlayVectorsIdOf, withUpgradePolicy, type ModelState } from "@permitzip/bim-kernel";

/** Construct the full campus once per suite, in a hook rather than inside a
 * test's timeout. Each call is a detached copy (copyOfShowcase), so every host
 * has independent records, revisions, approvals and private notes. No mesh,
 * connector or route is omitted. */
export function withShowcaseFixture(): (modelId?: string) => ModelState {
  beforeAll(() => { copyOfShowcase(); });
  return (modelId = "showcase-demo") => copyOfShowcase(modelId);
}

/**
 * What `ids` name, what those name in turn, and nothing else: whole, but a small part of the Showcase.
 * A preview and a save each index every element for clashes, so on the full
 * Showcase the tests that save took longer with every sheet added to it.
 */
export function cutTo(model: ModelState, ids: readonly string[]): ModelState {
  const kept = new Set(ids);
  const keepNamed = (value: unknown): void => {
    if (typeof value === "string") {
      if (Object.hasOwn(model.elements, value)) kept.add(value);
    } else if (value && typeof value === "object") Object.values(value).forEach(keepNamed);
  };
  // A Set's loop also visits what it gains. Linked drawing keys are derived
  // from digests, so the id itself never appears in the drawing's fields.
  for (const id of kept) {
    const el = model.elements[id];
    if (el?.kind === "drawing_underlay") {
      const vectorsId = underlayVectorsIdOf(el);
      if (vectorsId) kept.add(vectorsId);
    }
    if (String(el?.kind) !== UNDERLAY_VECTORS_KIND) keepNamed(el);
  }
  return {
    ...model,
    elements: Object.fromEntries(Object.entries(model.elements).filter(([id]) => kept.has(id))),
    connections: model.connections.filter((c) => kept.has(c.a.elementId) && kept.has(c.b.elementId)),
  };
}

/** Showcase groups reserved for a sheet are hidden in the default walk.
 * Exercise their real guest projection through a saved view showing the selected study groups. */
export const GUEST_STUDY = "guest-study";
export function guestStudy(modelId: string, groupId: string, ...alsoShow: string[]): ModelState {
  const model = copyOfShowcase(modelId);
  const result = withUpgradePolicy(() => true, () => executeCommand(model, commandSchema.parse({
    type: "create_view", viewId: GUEST_STUDY, viewType: "three_d", name: "Shared study",
    props: { cropView: false, groupDisplay: Object.fromEntries([groupId, ...alsoShow].map((id) => [id, "show"])) },
  })));
  if (!result.ok) throw new Error(result.error.message);
  return result.model;
}

/** The schedules and notes on a sheet that run over one another. The sheet proof compares their words, not their frames, and a frame drawn over a title hides it. */
export function blocksOver(model: ModelState, sheetId: string): string[] {
  const boxes = Object.entries(buildSheetSceneFor(model, sheetId, { projectName: "Showcase" }).itemBounds ?? {});
  return boxes.flatMap(([a, p], i) => boxes.slice(i + 1).flatMap(([b, q]) => (
    Math.min(p.x + p.w, q.x + q.w) - Math.max(p.x, q.x) > 0.1 && Math.min(p.y + p.h, q.y + q.h) - Math.max(p.y, q.y) > 0.1 ? [`${a} and ${b}`] : []
  )));
}

/**
 * `config` without the two checks that print every sheet to read its labels. On the Showcase they are most of a full
 * check's time. Every other check still runs, and neither of these settles or softens another's finding, so the rest
 * are what a full check gives. For a test that reads only other rules' findings, or only errors: these two warn.
 * sheet-label-checks.test.ts holds both claims.
 */
export const SHEET_LABEL_RULES = ["labels-collide-on-sheet", "label-outside-room"] as const;
export function withoutSheetLabels(config: LintConfig): LintConfig {
  return { ...config, disabled_rules: [...config.disabled_rules, ...SHEET_LABEL_RULES] };
}

declare global {
  /** `make()`, worked out by the first test file of a Jest run to ask for `name` and read by the others. Set by tools/jest/setup.cjs. */
  var oncePerRun: <T>(name: string, make: () => T) => T;
}

/** What the two label checks find on the Showcase as built. Worked out once per Jest run, because it prints every sheet. */
export function showcaseLabelFindings(): readonly Finding[] {
  return globalThis.oncePerRun("label-findings", () => {
    const engine = new LintEngine();
    engine.build(createShowcaseDemoModel(), []);
    return engine.check({ config: DEFAULT_LINT_CONFIG, onlyRules: SHEET_LABEL_RULES, projectName: "Showcase" });
  });
}

/** A full check by an engine that has read the Showcase as built. A changed model needs `checkEdited`. */
export function checkAsBuilt(engine: LintEngine, options: LintRunOptions): Finding[] {
  return [...engine.check({ ...options, config: withoutSheetLabels(options.config) }), ...showcaseLabelFindings()];
}

/** A full check by an engine that has read a changed Showcase, except that only `sheetId` is printed to read its labels. */
export function checkEdited(engine: LintEngine, options: LintRunOptions, sheetId: string): Finding[] {
  return [...engine.check({ ...options, config: withoutSheetLabels(options.config) }), ...engine.check({ ...options, onlyRules: SHEET_LABEL_RULES, ids: [sheetId] })];
}
