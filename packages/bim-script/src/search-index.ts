import { indexSubstrings } from "./substring-index";

/**
 * A whole name wins over a short name, then word and phrase matches.
 * Each distinct query word earns the sum of its matching field weights
 * plus one inverse-document-frequency contribution across the active
 * catalog. A literal phrase longer than three characters earns twice each
 * matching field's weight. Both paths score postings in query order.
 */

/** The first field names the entry. */
export interface SearchField {
  readonly text: string;
  readonly weight: number;
}

type Tokenize = (text: string) => readonly string[];

/** An exact full name outranks every text score; an exact name without its namespace comes next. */
export const EXACT_NAME = Infinity;
export const EXACT_SHORT_NAME = Number.MAX_VALUE;

/** Ignore separators between words but preserve the distinction between in and in_. */
export function nameKey(name: string): string {
  return name.toLowerCase().replace(/[.\s_-]+(?=\w)/g, "");
}

/** Each dotted namespace may be omitted, as in ctx.decisions.query or decisions.query. */
export function nameKeys(name: string): string[] {
  const keys = [nameKey(name)];
  for (let dot = name.indexOf("."); dot >= 0; dot = name.indexOf(".", dot + 1)) {
    keys.push(nameKey(name.slice(dot + 1)));
  }
  return keys;
}

/** Pool posting lengths without copying the shared catalog into each pack. */
export function searchQuery(words: readonly string[], phrase: string, indexes: readonly SearchIndex[]) {
  const size = indexes.reduce((n, index) => n + index.size, 0);
  const terms = new Map<string, number>();
  for (const word of words) {
    const count = indexes.reduce((n, index) => n + index.frequency(word), 0);
    terms.set(word, Math.log((size + 1) / (count + 1)));
  }
  // Name keys bypass stemming, stop words and the minimum phrase length.
  if (phrase) terms.set("=" + nameKey(phrase), 0);
  return { terms, phrase };
}

type Query = ReturnType<typeof searchQuery>;

export interface SearchIndex {
  readonly size: number;
  frequency(word: string): number;
  score(query: Query): Map<number, number>;
}

interface Posting {
  readonly doc: number;
  readonly weight: number;
}

function weightsOf(fields: readonly SearchField[], tokenize: Tokenize) {
  const weights = new Map<string, number>();
  for (const { text, weight } of fields) {
    for (const word of new Set(tokenize(text))) weights.set(word, (weights.get(word) ?? 0) + weight);
  }
  const name = fields[0]?.text ?? "";
  // Reserve two ranks above every possible text score, independent of query length.
  if (name) nameKeys(name).forEach((key, i) => weights.set("=" + key, i === 0 ? EXACT_NAME : EXACT_SHORT_NAME));
  return weights;
}

function score({ terms, phrase }: Query, lookup: (word: string) => readonly Posting[], matches: (phrase: string) => readonly Posting[]) {
  const totals = new Map<number, number>();
  for (const [word, idf] of terms) {
    for (const { doc, weight } of lookup(word)) totals.set(doc, (totals.get(doc) ?? 0) + weight + idf);
  }
  if (phrase.length > 3) {
    for (const { doc, weight } of matches(phrase)) totals.set(doc, (totals.get(doc) ?? 0) + weight * 2);
  }
  return totals;
}

/** A single document needs no trigram index. */
export function scoreFields(query: Query, fields: readonly SearchField[], tokenize: Tokenize): number {
  const weights = weightsOf(fields, tokenize);
  const lookup = (word: string) => {
    const weight = weights.get(word);
    return weight ? [{ doc: 0, weight }] : [];
  };
  const matches = (phrase: string) => fields
    .filter(f => f.text.toLowerCase().includes(phrase))
    .map(f => ({ doc: 0, weight: f.weight }));
  return score(query, lookup, matches).get(0) ?? 0;
}

export function buildSearchIndex(docs: readonly (readonly SearchField[])[], tokenize: Tokenize): SearchIndex {
  const postings = new Map<string, Posting[]>();
  const phrases: (Posting & { readonly text: string })[] = [];
  docs.forEach((fields, doc) => {
    for (const [word, weight] of weightsOf(fields, tokenize)) {
      const list = postings.get(word);
      if (list) list.push({ doc, weight });
      else postings.set(word, [{ doc, weight }]);
    }
    for (const { text, weight } of fields) if (text) phrases.push({ doc, text, weight });
  });
  const matchingFields = indexSubstrings(phrases, field => field.text);
  return {
    size: docs.length,
    frequency: word => postings.get(word)?.length ?? 0,
    score: query => score(query, word => postings.get(word) ?? [], matchingFields),
  };
}
