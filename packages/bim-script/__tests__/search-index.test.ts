/**
 * @jest-environment node
 * @mutinybim-bare-kernel
 */
import { buildSearchIndex, scoreFields, searchQuery, type SearchField } from "../src/search-index";
import { KIT_ENTRIES, searchReference } from "../src/reference";

const tokenize = (text: string) => [...new Set(text.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 1))];

/** A deterministic generator (mulberry32), so a failure reproduces. */
function seeded(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const VOCAB = ["pipe", "Duct", "riser", "cap", "capEnd", "vent", "slope", "plumbing", "sheet", "roof", "top", "unit", "rtu", "wall", "level"];

it("scores every document exactly as the direct scorer, including phrases, repeated words and missing trigrams", () => {
  const rand = seeded(1091);
  const pick = () => VOCAB[Math.floor(rand() * VOCAB.length)] ?? "pipe";
  const text = (n: number) => Array.from({ length: n }, pick).join(rand() < 0.3 ? "_" : " ");
  const docs: SearchField[][] = Array.from({ length: 300 }, () =>
    Array.from({ length: 1 + Math.floor(rand() * 4) }, () => ({ text: text(Math.floor(rand() * 6)), weight: 1 + Math.floor(rand() * 4) })));
  const index = buildSearchIndex(docs, tokenize);
  const queries: [string[], string][] = [[[], ""], [["zzz"], "zzz"], [["pipe", "pipe"], "pipe pipe"], [[], "duct riser"], [[], "ct ri"], [["cap"], "capend"]];
  for (let i = 0; i < 200; i++) {
    const phrase = text(1 + Math.floor(rand() * 3)).toLowerCase();
    queries.push([tokenize(phrase), rand() < 0.2 ? phrase.slice(1, -1) : phrase]);
  }
  for (const [q, phrase] of queries) {
    const query = searchQuery(q, phrase, [index]);
    const want = new Map<number, number>();
    docs.forEach((fields, pos) => {
      const s = scoreFields(query, fields, tokenize);
      if (s > 0) want.set(pos, s);
    });
    const got = index.score(query);
    expect([...got].sort((a, b) => a[0] - b[0])).toEqual([...want].sort((a, b) => a[0] - b[0]));
  }
});

it("gives the rarer word more weight across the active indexes", () => {
  const docs = (names: string[]) => names.map(text => [{ text, weight: 1 }]);
  const kit = buildSearchIndex(docs(["panel", "disconnect"]), tokenize);
  const pack = buildSearchIndex(docs(["panel board", "panel loads"]), tokenize);
  const phrase = "panel disconnect";
  const query = searchQuery(tokenize(phrase), phrase, [kit, pack]);
  const scores = kit.score(query);
  expect(scores.get(1)).toBeGreaterThan(scores.get(0) ?? Infinity);
});

it.each([
  ["equipment.place", "equipment.place"],
  ["DOCUMENTS.VIEWTEMPLATE()", "documents.viewTemplate"],
  ["view_template", "documents.viewTemplate"],
  ["view template spec", "ViewTemplateSpec"],
  ["plansymbolprimitive", "PlanSymbolPrimitive"],
  ["create level", "create_level"],
  ["LOCK_ELEMENTS", "lock_elements"],
  ["Rooftop unit", "Rooftop unit"],
  ["rooftop-unit", "rooftop-unit"],
  ["units.in_", "units.in_"],
])("puts the named entry first for %s", (query, name) => {
  expect(searchReference(query)[0]?.name).toBe(name);
});

it("answers repeated searches the same way once the indexes are warm", () => {
  for (const query of ["plumbing.", "cap end", "capEnd", "lock categories", "how do i make a rooftop unit"]) {
    const first = searchReference(query, 5);
    expect(first.length).toBeGreaterThan(0);
    expect(searchReference(query, 5)).toEqual(first);
  }
});

it("widens a namespace search to every function in the namespace", () => {
  const inNs = KIT_ENTRIES.filter((e) => e.name.toLowerCase().startsWith("plumbing.")).map((e) => e.name);
  expect(inNs.length).toBeGreaterThan(8);
  const names = searchReference("PLUMBING.*").map((h) => h.name);
  expect(names.length).toBe(inNs.length);
  expect(names).toEqual(expect.arrayContaining(inNs));
});
