/** @jest-environment node */
// SPDX-License-Identifier: Apache-2.0
import { readOptInInventory } from "../src/packs/opt-in-list";

it("keeps the three named fields of each add-on, in order", () => {
  const text = JSON.stringify([{ version: "1.2.0", id: "openings", package: "@acme/openings", note: "x" }, { package: "", id: "b", version: "" }]);
  expect(readOptInInventory(text)).toEqual([{ package: "@acme/openings", id: "openings", version: "1.2.0" }, { package: "", id: "b", version: "" }]);
  expect(readOptInInventory("[]")).toEqual([]);
});

it.each(["null", "{}", "[null]", '["a"]', '[{ "package": "a", "id": "b" }]', '[{ "package": "a", "id": "b", "version": 1 }]'])("refuses %s", (text) => {
  expect(() => readOptInInventory(text)).toThrow("isn't a list of { package, id, version }");
});

it("says when the file isn't JSON", () => {
  expect(() => readOptInInventory("[")).toThrow("isn't JSON");
});
