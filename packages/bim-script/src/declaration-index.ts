import { indexSubstrings } from "./substring-index";

/** Full declarations need no search index until a caller asks for lines. */
export function declarationText(text: string) {
  let find: ((needle: string) => string[]) | undefined;
  return {
    text,
    matches(needle: string) {
      find ??= indexSubstrings(text.split("\n"), line => line);
      return find(needle);
    },
  };
}

interface CommandText {
  readonly type: string;
  readonly text: string;
}

function compare(a: CommandText, b: CommandText): number {
  return a.type.localeCompare(b.type);
}

/**
 * Kernel commands and add-ons each form a sorted run. Index them separately
 * so a new model only pays for its add-ons. Keep the final line out of the
 * index since only the last command across both runs receives a semicolon.
 */
export function commandSection(commands: readonly CommandText[]) {
  function buildIndex() {
    const rows = commands.flatMap(({ type, text }) => text.split("\n").map(line => ({ type, text: line })));
    const last = rows.pop();
    const find = indexSubstrings(rows, row => row.text);
    return (needle: string, terminate: boolean) => {
      const hits = find(needle);
      if (last) {
        const text = terminate ? last.text + ";" : last.text;
        if (text.toLowerCase().includes(needle)) hits.push({ type: last.type, text });
      }
      return hits;
    };
  }
  let find: ReturnType<typeof buildIndex> | undefined;
  return {
    commands,
    matches(needle: string, terminate: boolean) {
      find ??= buildIndex();
      return find(needle, terminate);
    },
  };
}

type Section = ReturnType<typeof commandSection>;

/** A stable sort merges the two runs, preserving line order within each command. */
export function combineCommands(kernel: Section, extra: Section) {
  const k = kernel.commands.at(-1);
  const e = extra.commands.at(-1);
  const extraLast = e !== undefined && (!k || compare(k, e) <= 0);
  return {
    text() {
      return [...kernel.commands, ...extra.commands].sort(compare).map(row => row.text).join("\n") + ";";
    },
    matches(needle: string): string[] {
      if (!k && !e) return ";".includes(needle) ? [";"] : [];
      const hits = kernel.matches(needle, !extraLast);
      const added = extra.matches(needle, extraLast);
      const merged = added.length ? hits.concat(added).sort(compare) : hits;
      return merged.map(row => row.text);
    },
  };
}
