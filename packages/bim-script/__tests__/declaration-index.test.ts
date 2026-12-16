/**
 * @jest-environment node
 * @mutinybim-bare-kernel
 */
import { z } from "zod";
import { COMMAND_POINT, type PackCommandDef } from "@permitzip/bim-kernel";
import {
  PACK_CONTRACT_VERSION,
  PackSet,
  contribute,
  definePack,
  installFirstPartyPacks,
  withPackSet,
} from "@permitzip/bim-kernel/packs";
import { FIRST_PARTY_ADDONS } from "@permitzip/bim-first-party";
import { combineCommands, commandSection, declarationText } from "../src/declaration-index";
import { kitDeclarationLines, kitDeclarations } from "../src/reference";

function bruteForceLines(text: string, term: string): string[] {
  const needle = term.trim().toLowerCase();
  if (!needle) return [];
  return text.split("\n").filter((line) => line.toLowerCase().includes(needle));
}

function makeCommandDef(type: string, extraField: string, claims?: PackCommandDef["claims"]): PackCommandDef {
  return {
    type,
    schema: z.object({ type: z.literal(type), [extraField]: z.string() }),
    execute() { throw new Error("Discovery must not execute a command"); },
    ...(claims ? { claims } : {}),
  };
}

function makePack(id: string, version: string, defs: readonly PackCommandDef[]) {
  return definePack(
    { id, name: `Pack ${id}`, version, kernel: `^${PACK_CONTRACT_VERSION}` },
    defs.length > 0 ? [contribute(COMMAND_POINT, defs)] : [],
  );
}

it("preserves source order, casing, punctuation, Unicode and duplicate rows", () => {
  const lines = ["FooBar:", "foobar:", "  poché & Café — 45°", "FooBar:", "aaaaaa", "🚀_tag:"];
  const index = declarationText(lines.join("\n"));
  for (const needle of ["foo", "foo:", "aaaa", "é", "🚀_", "a", "ab", "missing"]) {
    expect(index.matches(needle)).toEqual(bruteForceLines(index.text, needle));
  }
  index.matches("foo").push("tampered");
  expect(index.matches("foo")).toEqual(["FooBar:", "foobar:", "FooBar:"]);
});

it("can place the closing semicolon on either section, including single-line commands", () => {
  const middle = commandSection([{ type: "mid", text: "middle" }]);
  const empty = commandSection([]);
  const outer = commandSection([{ type: "a", text: "first" }, { type: "z", text: "last" }]);
  expect(combineCommands(empty, empty).matches(";")).toEqual([";"]);
  expect(combineCommands(middle, empty).matches(";")).toEqual(["middle;"]);
  expect(combineCommands(middle, outer).matches(";")).toEqual(["last;"]);
  expect(combineCommands(outer, middle).text()).toEqual("first\nmiddle\nlast;");
});

it("finds a rare declaration and every repeated line among 50,000 rows", () => {
  const lines = Array.from({ length: 10_000 }, (_, i) =>
    ['  | {', `    type: "cmd_${i}";`, "    id: string;", "    label?: string;", "  }"].join("\n"));
  const index = declarationText(lines.join("\n"));
  expect(index.matches("cmd_9876")).toEqual(['    type: "cmd_9876";']);
  expect(index.matches("id:")).toHaveLength(10_000);
});

describe("kitDeclarations and kitDeclarationLines", () => {
  const parityTerms = [
    "ScriptContext",
    "PartBuilder",
    "EditCommand",
    "  WALL  ",
    "building.wall",
    "thermalMassMode",
    "TitleSignatureField",
    "Record<string, unknown>",
    '"@permitzip/bim-script"',
    "poché",
    "POCHÉ",
    "  }",
    "  };",
    "};",
    "|",
    ": ",
    "[]",
    "?: ",
    ";",
    "__no_declaration_matches_this__",
    "wall\nslab",
  ];

  it("matches brute-force line filtering on bare kernel declarations and returns [] for blank input", () => {
    const text = kitDeclarations();
    expect(kitDeclarations()).toBe(text);

    for (const term of parityTerms) {
      expect(kitDeclarationLines(term)).toEqual(bruteForceLines(text, term));
    }
    expect(kitDeclarationLines("")).toEqual([]);
    expect(kitDeclarationLines("   \t\n  ")).toEqual([]);
  });

  it("isolates PackSets across withPackSet, identical revisions, sort boundaries, claims, and firm rows", () => {
    const setFirst = PackSet.create([makePack("aa", "1.0.0", [makeCommandDef("aaa_before_all_kernel", "firstUniqueField")])]);
    const setMid = PackSet.create([makePack("mm", "1.0.0", [makeCommandDef("mmm_between_kernel", "midUniqueField")])]);
    const setLast = PackSet.create([makePack("zz", "1.0.0", [makeCommandDef("zzzz_after_all_kernel", "lastUniqueField")])]);

    // Same revision ("dup@1.0.0") with completely different commands must stay isolated.
    const setRevA = PackSet.create([makePack("dup", "1.0.0", [makeCommandDef("dup_variant_one", "revOneField")])]);
    const setRevB = PackSet.create([makePack("dup", "1.0.0", [makeCommandDef("dup_variant_two", "revTwoField")])]);
    expect(setRevA.revision).toBe(setRevB.revision);

    // Claims extend existing commands and do not add a declaration.
    const setFiltered = PackSet.create([
      makePack("flt", "1.0.0", [
        makeCommandDef("flt_claimed_cmd", "claimedHiddenField", { command: "slide_branch", kinds: ["flt.duct"] }),
        makeCommandDef("flt_visible_cmd", "visibleField"),
      ]),
    ]);

    // Firm command contribution.
    const setFirm = PackSet.create([], {
      firm: [contribute(COMMAND_POINT, [makeCommandDef("firm:custom_cmd", "firmCustomField")])],
    });

    const checkScope = (set: PackSet, extraTerms: readonly string[]) => {
      withPackSet(set, () => {
        const text = kitDeclarations();
        for (const term of [...parityTerms, ...extraTerms]) {
          expect(kitDeclarationLines(term)).toEqual(bruteForceLines(text, term));
        }
      });
    };

    checkScope(setFirst, ["aaa_before_all_kernel", "firstUniqueField", "zzzz_after_all_kernel"]);
    checkScope(setMid, ["mmm_between_kernel", "midUniqueField", "aaa_before_all_kernel"]);
    checkScope(setLast, ["zzzz_after_all_kernel", "lastUniqueField", "aaa_before_all_kernel"]);
    checkScope(setRevA, ["dup_variant_one", "revOneField", "dup_variant_two", "revTwoField"]);
    checkScope(setRevB, ["dup_variant_one", "revOneField", "dup_variant_two", "revTwoField"]);
    withPackSet(setFiltered, () => {
      expect(kitDeclarationLines("claimedHiddenField")).toEqual([]);
      expect(kitDeclarationLines("visibleField").length).toBeGreaterThan(0);
    });
    checkScope(setFiltered, ["flt_claimed_cmd", "claimedHiddenField", "flt_visible_cmd", "visibleField"]);
    checkScope(setFirm, ["firm:custom_cmd", "firmCustomField"]);

    // Verify nesting and throw restoration.
    withPackSet(setFirst, () => {
      expect(kitDeclarationLines("firstUniqueField").length).toBeGreaterThan(0);
      expect(kitDeclarationLines("lastUniqueField")).toEqual([]);
      expect(() =>
        withPackSet(setLast, () => {
          expect(kitDeclarationLines("lastUniqueField").length).toBeGreaterThan(0);
          expect(kitDeclarationLines("firstUniqueField")).toEqual([]);
          throw new Error("abort nested scope");
        }),
      ).toThrow("abort nested scope");
      expect(kitDeclarationLines("firstUniqueField").length).toBeGreaterThan(0);
      expect(kitDeclarationLines("lastUniqueField")).toEqual([]);
    });

    // Outside any scope, none of the scoped pack commands leak into BUILTIN_PACK_SET.
    expect(kitDeclarationLines("firstUniqueField")).toEqual([]);
    expect(kitDeclarationLines("lastUniqueField")).toEqual([]);
    expect(kitDeclarationLines("firmCustomField")).toEqual([]);
  });

  it("invalidates cached declarations and index when installFirstPartyPacks mutates the base", () => {
    // Warm BUILTIN_PACK_SET before first-party installation.
    const bareText = kitDeclarations();
    const bareElectrical = kitDeclarationLines("set_circuit_breaker");

    installFirstPartyPacks(FIRST_PARTY_ADDONS);

    // BUILTIN_PACK_SET is the same object and revision, yet now includes first-party commands.
    const fullText = kitDeclarations();
    expect(fullText.length).toBeGreaterThan(bareText.length);
    for (const term of parityTerms) {
      expect(kitDeclarationLines(term)).toEqual(bruteForceLines(fullText, term));
    }

    // Verify at least one newly added first-party command line is now discovered.
    const bareSet = new Set(bareText.split("\n"));
    const addedTypeLine = fullText
      .split("\n")
      .find((l) => !bareSet.has(l) && /^\s*type:\s*"[a-z0-9_]+";$/.test(l));
    if (!addedTypeLine) throw new Error("Expected an installed command");
    expect(kitDeclarationLines(addedTypeLine)).toEqual(bruteForceLines(fullText, addedTypeLine));
    expect(bareElectrical.length).toBeLessThanOrEqual(kitDeclarationLines("set_circuit_breaker").length);
  });
});
