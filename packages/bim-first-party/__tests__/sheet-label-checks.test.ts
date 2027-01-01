/**
 * @jest-environment node
 *
 * `withoutSheetLabels` leaves two slow checks out of a test that reads only other rules' findings, or only errors.
 * That is exact only while these hold: if one fails, take the helper out of the tests it no longer suits.
 */
import { activeLintRules, DEFAULT_LINT_CONFIG, type RuleDef } from "@permitzip/bim-lint";
import { installFirstPartyAddOns } from "../src/index";
import { SHOWCASE_RULE_SETTINGS } from "../src/seed/showcase";
import { SHEET_LABEL_RULES, withoutSheetLabels } from "../testing/showcase";

installFirstPartyAddOns();
const rules = activeLintRules();
const labelRules = SHEET_LABEL_RULES.map((id) => rules.find((r) => r.id === id));

it("leaves out only checks that stand alone: none settles, softens or is softened by another", () => {
  for (const rule of labelRules) {
    expect(rule).toMatchObject({ scope: "document", kinds: ["sheet"] } satisfies Partial<RuleDef>);
    expect([rule?.settles, rule?.softens, rule?.onUnreadBody, rule?.runOnModel]).toEqual([undefined, undefined, undefined, undefined]);
  }
  expect(rules.filter((r) => r.softens && SHEET_LABEL_RULES.some((id) => id === r.softens))).toEqual([]);
});

it("leaves out only warnings, which the Showcase's own settings don't raise", () => {
  expect(labelRules.map((r) => r?.severity)).toEqual(["warning", "warning"]);
  expect(Object.keys(SHOWCASE_RULE_SETTINGS).filter((id) => SHEET_LABEL_RULES.some((rule) => rule === id))).toEqual([]);
});

it("keeps what a config already left out", () => {
  expect(withoutSheetLabels({ ...DEFAULT_LINT_CONFIG, disabled_rules: ["clash-hard"] }).disabled_rules).toEqual(["clash-hard", ...SHEET_LABEL_RULES]);
});
