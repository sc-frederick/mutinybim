/** @jest-environment node */
// A door's handing field that throws: each rule that reads it says its check didn't run, and never passes the door.
import { fieldProviderRegistry } from "@permitzip/bim-kernel";
import { runPackLint, withPackSet } from "@permitzip/bim-pack";
import { doorHanding, LAYOUT_RULE_IDS, readHanding, RULE_IDS } from "../src";
import { apply, emptyModel, level, openingsSet, saveSet, setValues, wall } from "./helpers/model";

const set = openingsSet();
const doorOf = (values: Record<string, unknown>) => ({ type: "create_hosted", elementId: "D-1", kind: "opening", openingType: "door", mark: "D-1", hostId: "W-1", s: 1500, side: 1, size: { widthMm: 900, heightMm: 2100 }, values });
const model = (values: Record<string, unknown>) =>
  apply(set, emptyModel("openings-handing-fails"), [level, wall("W-1", 0), doorOf(values), saveSet("HW-1", { handed: "RH" }), setValues(["D-1"], { "openings.hardware_set": "HW-1" })]);

const findings = (m: ReturnType<typeof model>, rule: string) =>
  runPackLint(m, set).filter((f) => f.rule === rule).map((f) => [f.elementIds, f.subject, f.message]);

function failHanding(): void {
  const field = withPackSet(set, () => fieldProviderRegistry().field("arch.door", "handing"));
  if (!field?.read) throw new Error("The Architecture add-on has no handing field to break.");
  jest.spyOn(field, "read").mockImplementation(() => {
    throw new Error("provider failed");
  });
}
afterEach(() => jest.restoreAllMocks());

it("the handing rule reports that it didn't run", () => {
  const m = model({ "architecture.door_operation": "SINGLE_SWING_LEFT" });
  failHanding();
  expect(findings(m, RULE_IDS.handingMismatch)).toEqual([[["D-1"], "not-checked", "D-1: handing not checked against hardware set HW-1 (RH). The check failed: provider failed"]]);
});

it("the swing rule reports that it didn't run for a door that takes its hinge side from its handing", () => {
  const m = model({});
  failHanding();
  expect(findings(m, LAYOUT_RULE_IDS.swingPlanOverlap)).toEqual([[["D-1"], "not-checked", "D-1: leaf swing not checked for furniture or casework. The check failed: provider failed"]]);
});

it("the swing rule still runs for a door whose operation gives the hinge side", () => {
  const m = model({ "architecture.door_operation": "SINGLE_SWING_LEFT" });
  failHanding();
  expect(findings(m, LAYOUT_RULE_IDS.swingPlanOverlap)).toEqual([]);
});

it("the public readers answer without throwing", () => {
  const { elements } = model({});
  const door = elements["D-1"];
  if (!door) throw new Error("The model has no door.");
  failHanding();
  expect(withPackSet(set, () => [readHanding(elements, door), doorHanding(elements, door)])).toEqual([{ s: "error" }, null]);
});
