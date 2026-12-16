/**
 * @jest-environment node
 * @mutinybim-bare-kernel
 */
import { z } from "zod";
import { COMMAND_POINT } from "@permitzip/bim-kernel";
import { PACK_CONTRACT_VERSION, PACK_READ_POINT, PackSet, contribute, definePack, withPackSet } from "@permitzip/bim-kernel/packs";
import { kitDeclarationLines, kitDeclarations, kitOptions, scriptCommands, searchCommands, searchReference } from "../src/reference";

// Two model scopes can have identical manifests but different contributions.
function fixture(field: string): PackSet {
  const manifest = { id: "scopeprobe", name: "Discovery fixture", version: "1.0.0", kernel: `^${PACK_CONTRACT_VERSION}` };
  const type = "scopeprobe_edit";
  return PackSet.create([definePack(manifest, [
    contribute(COMMAND_POINT, [{
      type, schema: z.object({ type: z.literal(type), [field]: z.string() }),
      execute() { throw new Error("Discovery must not run a command"); },
    }]),
    contribute(PACK_READ_POINT, [{
      id: "scopeprobe.read", label: field,
      run() { throw new Error("Discovery must not run a read"); },
    }]),
  ])]);
}

it("keeps declarations, command options and read labels in the same pack scope across repeated lookups", () => {
  const left = fixture("westmarker");
  const right = fixture("eastmarker");
  const entry = {
    name: "scopeprobe.edit", signature: 'edit(spec: Extract<EditCommand, { type: "scopeprobe_edit" }>): void',
    example: "", summary: "", topics: [],
  };
  function check(visible: string, hidden: string) {
    expect(kitOptions(entry)).toEqual([visible]);
    expect(kitDeclarationLines(visible).join("\n")).toContain(visible);
    expect(kitDeclarationLines(hidden)).toEqual([]);
    expect(searchReference(visible)).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "command", name: "scopeprobe_edit", options: [visible] }),
      expect.objectContaining({ kind: "read", name: "scopeprobe.read", label: visible }),
    ]));
    expect(searchReference(hidden)).toEqual([]);
    expect(searchCommands(visible)[0]?.type).toBe("scopeprobe_edit");
    expect(searchCommands(hidden)).toEqual([]);
  }
  withPackSet(left, () => {
    check("westmarker", "eastmarker");
    withPackSet(right, () => check("eastmarker", "westmarker"));
    check("westmarker", "eastmarker");
  });
  expect(kitOptions(entry)).toEqual([]);
  expect(kitDeclarationLines("scopeprobe")).toEqual([]);
  expect(searchReference("scopeprobe")).toEqual([]);
  expect(searchCommands("scopeprobe")).toEqual([]);
});

it.each([10, 1_000])("keeps the intended hits ahead of %i partial matches", count => {
  const manifest = { id: "catalog", name: "Large catalog", version: "1.0.0", kernel: `^${PACK_CONTRACT_VERSION}` };
  const reads = Array.from({ length: count }, (_, i) => ({
    id: `catalog.entry_${i}`,
    label: i % 2 ? "metric" : "window",
    run() { throw new Error("Discovery must not run a read"); },
  }));
  const set = PackSet.create([definePack(manifest, [contribute(PACK_READ_POINT, reads)])]);
  withPackSet(set, () => {
    expect(searchReference("metric window width", 3).map(hit => hit.name)).toContain("building.window");
    expect(searchReference(`catalog.entry_${count - 1}`, 1)[0]?.name).toBe(`catalog.entry_${count - 1}`);
    expect(searchReference("catalog.*", 3)).toHaveLength(count);
  });
});

it("keeps the shared catalog independent of add-on command fields", () => {
  // Function options can follow Extract<EditCommand, …> through a prelude
  // alias. Every such reference must be resolvable on the bare kernel.
  const kernel = new Set(scriptCommands().map(c => c.type));
  const types = kitDeclarations().matchAll(/Extract\s*<\s*EditCommand\s*,\s*\{\s*type:\s*["'](\w+)["']/g);
  const required = Array.from(types, match => match[1]);
  expect(required.length).toBeGreaterThan(0);
  expect(required.filter(type => !type || !kernel.has(type))).toEqual([]);
});
