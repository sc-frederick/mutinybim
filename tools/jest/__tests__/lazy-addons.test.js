/** @jest-environment node */
import { visualAssetOf } from "@permitzip/bim-kernel";
import { PackSet, installedFirstPartyPacks } from "@permitzip/bim-kernel/packs";

test("Jest loads the first-party add-ons only when a set needs its base", () => {
  const entry = require.resolve("@permitzip/bim-first-party");
  const set = PackSet.create([]);
  expect(require.cache[entry]).toBeUndefined();
  expect(set.has("electrical")).toBe(true);
  expect(require.cache[entry]).toBeDefined();
  expect(set.pack("mechanical")).toBe(installedFirstPartyPacks().find((pack) => pack.manifest.id === "mechanical"));
  expect(visualAssetOf("electrical.cable_tray_ladder", set)?.id).toBe("electrical.cable_tray_ladder");
  expect(set.pins()).toEqual([]);
});
