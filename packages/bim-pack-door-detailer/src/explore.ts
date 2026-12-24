/**
 * A small explicit-state explorer: breadth-first search over a `Spec`, the way TLC explores a model with one worker.
 *
 * It mirrors what TLC counts, so the two can be compared number for number:
 * - "generated" is the initial states plus every successor produced, repeats and self-loops included;
 * - "distinct" is the number of different states reached;
 * - actions are tried in the order of the TLA+ `Next` disjuncts, and new states are queued first in, first out, so a
 *   counterexample is a shortest one (TLC's breadth-first search gives a shortest one too).
 *
 * The TLA+ model stays the authority. What this explorer says about a port is evidence only for the configurations
 * whose complete graph a test holds byte-identical to the graph TLC dumped from the TLA+ source (see
 * canonical-graph.ts); for any other constants it is a literal transcription, not a checked one.
 *
 * Not TLC's semantics in general: no CONSTRAINT or ACTION_CONSTRAINT, no fairness or liveness, one worker's order only,
 * and deadlock is checked only when asked (`checkDeadlock`; TLC checks it by default unless a cfg says
 * CHECK_DEADLOCK FALSE).
 */

export type Value = boolean | number | string;
export type State = Readonly<Record<string, Value>>;

/** One disjunct of `Next`: every successor it allows from `s` (none when it is disabled). */
export interface Action<S extends State> {
  readonly name: string;
  next(s: S): readonly S[];
}

export interface Invariant<S extends State> {
  readonly name: string;
  holds(s: S): boolean;
}

/** A property `[][A]_vars`: checked on every step that changes a variable (a stuttering step satisfies it). */
export interface ActionProperty<S extends State> {
  readonly name: string;
  holds(from: S, to: S): boolean;
}

export interface Spec<S extends State> {
  /** Every variable, so a state's key is the same however its record was built. */
  readonly variables: readonly string[];
  readonly init: readonly S[];
  /** `Next`'s disjuncts, in the order the TLA+ source lists them. */
  readonly actions: readonly Action<S>[];
  readonly invariants: readonly Invariant<S>[];
  readonly actionProperties: readonly ActionProperty<S>[];
}

/** One step of a counterexample: the action taken to reach `state` (null for the initial state). */
export interface Step<S extends State> {
  readonly action: string | null;
  readonly state: S;
}

export interface Violation<S extends State> {
  readonly property: string;
  /** "deadlock": a state with no successor at all (property "Deadlock"), only with `checkDeadlock`. */
  readonly kind: "invariant" | "action" | "deadlock";
  /** A shortest behaviour that ends in the violation, initial state first. Its length is TLC's "witness states". */
  readonly trace: readonly Step<S>[];
}

export interface ExploreOptions {
  /** Stop at the first violation, as TLC does without `-continue`. Default false: explore the whole graph. */
  readonly stopAtFirstViolation?: boolean;
  /** Refuse to explore past this many distinct states (a lint budget guard). Default 100,000. */
  readonly maxStates?: number;
  /**
   * Report a reachable state with no successor, as TLC does by default (exit 11, "Deadlock reached"). Default false.
   * A self-loop is a successor, so a state whose only move is to stay put is not a deadlock.
   */
  readonly checkDeadlock?: boolean;
}

export interface Exploration<S extends State> {
  readonly variables: readonly string[];
  /** Distinct states, in the order they were found. */
  readonly states: readonly S[];
  /** Indexes of the initial states. */
  readonly initial: readonly number[];
  /** Every successor produced, in the order produced: [from, action index, to]. Repeats are kept. */
  readonly transitions: readonly (readonly [number, number, number])[];
  readonly actionNames: readonly string[];
  readonly generated: number;
  readonly distinct: number;
  /** Breadth-first levels, counting the initial states as level 1 (TLC's "depth of the complete state graph search"). */
  readonly depth: number;
  /** False when the search stopped at a violation or at the state budget. */
  readonly complete: boolean;
  /** The first violation of each property, in the order found: each is a shortest counterexample for its property. */
  readonly violations: readonly Violation<S>[];
}

export class StateBudgetExceeded extends Error {
  constructor(readonly limit: number) {
    super(`the model has more than ${limit} distinct states`);
  }
}

export function stateKey(variables: readonly string[], s: State): string {
  return JSON.stringify(variables.map((v) => {
    const value = s[v];
    if (value === undefined) throw new Error(`state has no variable ${v}`);
    return value;
  }));
}

/** A distinct state with how it was first reached: `action` from `from`, both null for an initial state. */
interface Found<S extends State> extends Step<S> {
  readonly index: number;
  readonly level: number;
  readonly from: Found<S> | null;
}

type TrieNode<S extends State> = Map<Value, TrieNode<S> | Found<S>>;

export function explore<S extends State>(spec: Spec<S>, options: ExploreOptions = {}): Exploration<S> {
  const maxStates = options.maxStates ?? 100_000;
  const stopEarly = options.stopAtFirstViolation === true;
  const vars = spec.variables;
  const innerNames = vars.slice(0, -1);
  const lastName = vars.at(-1);
  const root: TrieNode<S> = new Map();
  let onlyState: Found<S> | undefined;
  const found: Found<S>[] = [];
  const initial: number[] = [];
  const transitions: [number, number, number][] = [];
  const violations: Violation<S>[] = [];
  const broken = new Set<string>();
  let generated = 0;
  let stopped = false;

  const traceTo = (end: Found<S>): Step<S>[] => {
    const out: Step<S>[] = [];
    for (let at: Found<S> | null = end; at !== null; at = at.from) out.push({ action: at.action, state: at.state });
    return out.reverse();
  };

  /** Checks a newly found state's invariants, in the spec's order. True when the search must stop. */
  const checkState = (node: Found<S>): boolean => {
    for (const inv of spec.invariants) {
      if (broken.has(inv.name) || inv.holds(node.state)) continue;
      broken.add(inv.name);
      violations.push({ property: inv.name, kind: "invariant", trace: traceTo(node) });
      if (stopEarly) return true;
    }
    return false;
  };

  const record = (state: S, from: Found<S> | null, action: string | null): Found<S> => {
    if (found.length >= maxStates) throw new StateBudgetExceeded(maxStates);
    const node: Found<S> = { state, action, index: found.length, level: from === null ? 1 : from.level + 1, from };
    found.push(node);
    return node;
  };

  /** The found state equal to `s`, recorded now if it is new. */
  const reach = (s: S, from: Found<S> | null, action: string | null): Found<S> => {
    if (lastName === undefined) return (onlyState ??= record(s, from, action));
    let node = root;
    for (const vName of innerNames) {
      const value = s[vName];
      if (value === undefined) throw new Error(`state has no variable ${vName}`);
      let next = node.get(value) as TrieNode<S> | undefined;
      if (next === undefined) {
        next = new Map();
        node.set(value, next);
      }
      node = next;
    }
    const lastValue = s[lastName];
    if (lastValue === undefined) throw new Error(`state has no variable ${lastName}`);
    const known = node.get(lastValue) as Found<S> | undefined;
    if (known !== undefined) return known;
    const added = record(s, from, action);
    node.set(lastValue, added);
    return added;
  };

  for (const s of spec.init) {
    generated++;
    const before = found.length;
    const node = reach(s, null, null);
    if (found.length === before) continue;
    initial.push(node.index);
    if (checkState(node)) {
      stopped = true;
      break;
    }
  }

  const actions = spec.actions.map((action, index) => ({ action, index }));
  const actionProps = spec.actionProperties;
  // `found` is the queue too: the loop reaches the states added while it runs.
  search: for (const from of found) {
    if (stopped) break;
    const { state: source, index: head } = from;
    let successors = 0;
    for (const { action, index } of actions) {
      for (const state of action.next(source)) {
        generated++;
        successors++;
        const before = found.length;
        const to = reach(state, from, action.name);
        transitions.push([head, index, to.index]);
        if (found.length > before && checkState(to)) {
          stopped = true;
          break search;
        }
        // A found state already stands for the full variable tuple, including stuttering steps.
        if (to === from) continue;
        for (const prop of actionProps) {
          if (broken.has(prop.name) || prop.holds(source, state)) continue;
          broken.add(prop.name);
          violations.push({ property: prop.name, kind: "action", trace: [...traceTo(from), { action: action.name, state }] });
          if (stopEarly) {
            stopped = true;
            break search;
          }
        }
      }
    }
    if (successors === 0 && options.checkDeadlock === true && !broken.has("Deadlock")) {
      broken.add("Deadlock");
      violations.push({ property: "Deadlock", kind: "deadlock", trace: traceTo(from) });
      if (stopEarly) stopped = true;
    }
  }

  return {
    variables: vars,
    states: found.map((f) => f.state),
    initial,
    transitions,
    actionNames: spec.actions.map((a) => a.name),
    generated,
    distinct: found.length,
    depth: found.reduce((m, f) => Math.max(m, f.level), 0),
    complete: !stopped,
    violations,
  };
}

/** True when the action has a successor from `s` (TLA+ `ENABLED`). */
export function enabled<S extends State>(action: Action<S>, s: S): boolean {
  return action.next(s).length > 0;
}
