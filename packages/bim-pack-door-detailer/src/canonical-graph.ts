/**
 * One canonical form for a complete state graph, whether TLC dumped it (`-dump dot,actionlabels`) or the TypeScript
 * explorer built it. Two graphs are the same model behaviour exactly when their canonical JSON is byte-identical.
 *
 * Lossless for the labelled transition relation, and deterministic:
 * - variables are sorted by name, and each state is the tuple of its values in that order;
 * - states are sorted by their JSON tuple, comparing UTF-16 code units (no locale, so every Node gives one order);
 * - each column is a dictionary of the values that occur, and states store dictionary indexes;
 * - every labelled transition is kept, self-loops included, as [from, action, to], sorted; a transition produced more
 *   than once is kept once in the graph. Beside the graph (not in its JSON, so the graph format is unchanged), the
 *   total of occurrences lets "generated" be checked, and `repeated` lists each edge produced more than once with its
 *   count. Only MAG-1 has such edges: TLC follows each true disjunct of a guard as its own branch (src/models/mag1.ts).
 *
 * scripts/tlc-graph.mjs is the plain-JavaScript twin used where TLC runs; a test holds the two to the same output.
 */
import { consecutivePairs } from "@permitzip/bim-kernel/sequences";
import { z } from "zod";
import type { Exploration, State, Value } from "./explore";

export const GRAPH_FORMAT = "door-detailer-graph-v1";

export interface CanonicalGraph {
  readonly format: typeof GRAPH_FORMAT;
  readonly variables: readonly string[];
  readonly columns: readonly (readonly Value[])[];
  readonly actions: readonly string[];
  readonly initial: number;
  readonly states: readonly (readonly number[])[];
  readonly edges: readonly (readonly [number, number, number])[];
}

export interface Canonicalized {
  readonly graph: CanonicalGraph;
  /** Every transition produced, repeats included. TLC's "states generated" is this plus the initial states. */
  readonly occurrences: number;
  /** Each edge produced more than once, as [index into graph.edges, times produced], by index. */
  readonly repeated: readonly (readonly [number, number])[];
}

/**
 * A canonical graph bigger than this is pinned by its SHA-256 in TLC's receipt instead of being committed as a file
 * (scripts/tlc-graph.mjs holds the same number, and check.mjs uses that one).
 */
export const GRAPH_FILE_LIMIT_BYTES = 512 * 1024;

const byCodeUnits = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function fail(message: string): never {
  throw new Error(`canonical graph: ${message}`);
}

/** A variable's value, read back from its JSON text. */
const valueSchema: z.ZodType<Value> = z.union([z.boolean(), z.number(), z.string()]);

/** The core: states by id, labelled transitions by id, and the initial state's id. */
export function canonicalize(records: ReadonlyMap<string, State>, transitions: readonly (readonly [string, string, string])[], initial: readonly string[]): Canonicalized {
  const [start] = initial;
  if (start === undefined || initial.length !== 1) fail(`expected exactly one initial state, found ${initial.length}`);
  const first = records.values().next();
  if (first.done) fail("no states");
  const variables = Object.keys(first.value).sort(byCodeUnits);
  const want = JSON.stringify(variables);
  const nodes = [...records].map(([id, s]) => {
    const cells = Object.entries(s).sort(([a], [b]) => byCodeUnits(a, b));
    if (JSON.stringify(cells.map(([name]) => name)) !== want) fail(`state ${id} has other variables`);
    const tuple = cells.map(([, value]) => value);
    const codes: number[] = [];
    return { id, tuple, text: JSON.stringify(tuple), codes };
  });
  nodes.sort((a, b) => byCodeUnits(a.text, b.text));
  for (const [previous, node] of consecutivePairs(nodes)) if (node.text === previous.text) fail("two ids name the same state");
  const order = new Map(nodes.map((n, i) => [n.id, i]));
  // Column by column, so each state's codes come out in the variables' order.
  const columns = variables.map((_, i) => {
    const holders = Map.groupBy(nodes, (n) => JSON.stringify(n.tuple[i]));
    return [...holders].sort(([a], [b]) => byCodeUnits(a, b)).map(([text, group], code) => {
      for (const n of group) n.codes.push(code);
      return valueSchema.parse(JSON.parse(text));
    });
  });
  const steps = new Map<string, [from: number, to: number][]>();
  for (const [from, label, to] of transitions) {
    const a = order.get(from);
    const b = order.get(to);
    if (a === undefined || b === undefined) fail(`transition ${from} -> ${to} names an unknown state`);
    const taken = steps.get(label);
    if (taken) taken.push([a, b]);
    else steps.set(label, [[a, b]]);
  }
  const byAction = [...steps].sort(([a], [b]) => byCodeUnits(a, b));
  const produced = new Map<string, { readonly edge: [number, number, number]; times: number }>();
  for (const [action, [, taken]] of byAction.entries()) {
    for (const [a, b] of taken) {
      const edge: [number, number, number] = [a, action, b];
      const key = edge.join(",");
      const known = produced.get(key);
      if (known) known.times++;
      else produced.set(key, { edge, times: 1 });
    }
  }
  const edges = [...produced.values()].sort(({ edge: x }, { edge: y }) => x[0] - y[0] || x[1] - y[1] || x[2] - y[2]);
  const init = order.get(start);
  if (init === undefined) fail("the initial state is not a state");
  return {
    graph: {
      format: GRAPH_FORMAT,
      variables,
      columns,
      actions: byAction.map(([label]) => label),
      initial: init,
      states: nodes.map((n) => n.codes),
      edges: edges.map((e) => e.edge),
    },
    occurrences: transitions.length,
    repeated: edges.flatMap(({ times }, i): [number, number][] => (times > 1 ? [[i, times]] : [])),
  };
}

/** The explorer's complete graph in canonical form. Refuses a search that stopped early. */
export function canonicalFromExploration(x: Exploration<State>): Canonicalized {
  if (!x.complete) fail("the exploration stopped before the graph was complete");
  const records = new Map(x.states.map((s, i) => [String(i), s] as const));
  const transitions = x.transitions.map(([a, act, b]) => {
    const name = x.actionNames[act];
    if (name === undefined) fail(`transition ${a} -> ${b} names an unknown action`);
    return [String(a), name, String(b)] as const;
  });
  return canonicalize(records, transitions, x.initial.map(String));
}

const QUOTED = '("(?:\\\\.|[^"\\\\])*")';
const NODE = new RegExp(`^(-?\\d+) \\[label=${QUOTED}(?:,tooltip=${QUOTED})?(,style = filled)?\\];?$`);
const EDGE = new RegExp(`^(-?\\d+) -> (-?\\d+) \\[label=${QUOTED},color="black",fontcolor="black"\\];$`);
const FIELD = /^\/\\ (\w+) = (.+)$/;

/** The text of a quoted token in TLC's output. */
const unquote = (quoted: string): string => z.string().parse(JSON.parse(quoted));

/** A TLC state value as text: booleans, whole numbers and strings (all STR-1 uses). Anything else is refused. */
export function parseTlcValue(text: string): Value {
  if (text === "TRUE") return true;
  if (text === "FALSE") return false;
  if (/^-?\d+$/.test(text)) return Number(text);
  if (/^"(?:\\.|[^"\\])*"$/.test(text)) return unquote(text);
  return fail(`unsupported TLC value ${text.slice(0, 40)}`);
}

/** A TLC state label ("/\ x = 1\n/\ y = TRUE") as a record. */
export function parseTlcState(label: string): State {
  const s: Record<string, Value> = {};
  for (const line of label.split("\n")) {
    const [, name, value] = FIELD.exec(line) ?? [];
    if (name === undefined || value === undefined) fail(`unparsed TLC field ${line.slice(0, 40)}`);
    if (Object.hasOwn(s, name)) fail(`variable ${name} twice in one state`);
    s[name] = parseTlcValue(value);
  }
  return s;
}

/** TLC's `-dump dot,actionlabels` output in canonical form. */
export function canonicalFromDot(dot: string): Canonicalized {
  const records = new Map<string, State>();
  const transitions: [string, string, string][] = [];
  const initial: string[] = [];
  for (const line of dot.split("\n")) {
    const [, from, to, action] = EDGE.exec(line) ?? [];
    if (from !== undefined && to !== undefined && action !== undefined) {
      transitions.push([from, unquote(action), to]);
      continue;
    }
    const [, id, quoted, tooltip, filled] = NODE.exec(line) ?? [];
    if (id !== undefined && quoted !== undefined) {
      const label = unquote(quoted);
      if (tooltip !== undefined && unquote(tooltip) !== label) fail("a TLC tooltip differs from its state label");
      if (records.has(id)) fail(`TLC id ${id} twice`);
      records.set(id, parseTlcState(label));
      if (filled) initial.push(id);
      continue;
    }
    if (line.includes("label=")) fail(`unparsed TLC record ${line.slice(0, 60)}`);
  }
  return canonicalize(records, transitions, initial);
}

export function serializeGraph(g: CanonicalGraph): string {
  return `${JSON.stringify(g)}\n`;
}

/** Decode a canonical state back to a record (for replaying a stored graph). */
export function decodeState(g: CanonicalGraph, i: number): State {
  const coded = g.states[i];
  if (!coded) fail(`no state ${i}`);
  return Object.fromEntries(g.variables.map((v, k) => {
    const code = coded[k];
    const value = code === undefined ? undefined : g.columns[k]?.[code];
    if (value === undefined) fail(`state ${i} has no value for ${v}`);
    return [v, value];
  }));
}
