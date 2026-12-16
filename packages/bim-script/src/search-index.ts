import { indexSubstrings } from "./substring-index";

/**
 * The reference search's scoring, and an index that gives the same scores
 * without reading every document on every query.
 *
 * A document is a list of weighted text fields. Against a query's words and
 * its whole phrase, a field adds its weight for each query word among its
 * own words, and twice its weight when it holds the phrase (longer than 3
 * characters) as a substring. A document that matches more than one
 * distinct query word gets 4 more for each extra word.
 *
 * `scoreFields` reads one document directly; `buildSearchIndex` reads a
 * fixed list once and answers with only the documents that score.
 */

/** One searchable text and what a match in it is worth. */
export interface SearchField {
  readonly text: string;
  readonly weight: number;
}

/** Splits a field or a query into its search words. */
export type Tokenize = (text: string) => readonly string[];

/** A phrase this long or shorter is too short to count as a substring match. */
const PHRASE_MIN_EXCLUSIVE = 3;
const EXTRA_WORD_BONUS = 4;

/** One document's score, read directly from its fields. */
export function scoreFields(query: readonly string[], phrase: string, fields: readonly SearchField[], tokenize: Tokenize): number {
  let total = 0;
  const matched = new Set<string>();
  for (const f of fields) {
    const have = new Set(tokenize(f.text));
    for (const q of query) {
      if (have.has(q)) {
        total += f.weight;
        matched.add(q);
      }
    }
    if (phrase.length > PHRASE_MIN_EXCLUSIVE && f.text.toLowerCase().includes(phrase)) total += f.weight * 2;
  }
  if (matched.size > 1) total += (matched.size - 1) * EXTRA_WORD_BONUS;
  return total;
}

/** A fixed list of documents, scored by position. */
export interface SearchIndex {
  /** Every document that scores above zero, by position, with the same score `scoreFields` gives. A new map the caller owns. */
  score(query: readonly string[], phrase: string): Map<number, number>;
}

interface Posting {
  readonly doc: number;
  readonly weight: number;
}

/** Sum field weights once per document and word. Phrase bonuses remain per field. */
export function buildSearchIndex(docs: readonly (readonly SearchField[])[], tokenize: Tokenize): SearchIndex {
  const postings = new Map<string, Posting[]>();
  const phrases: (Posting & { readonly text: string })[] = [];
  docs.forEach((fields, doc) => {
    const weights = new Map<string, number>();
    for (const { text, weight } of fields) {
      for (const word of new Set(tokenize(text))) weights.set(word, (weights.get(word) ?? 0) + weight);
      if (text) phrases.push({ doc, text, weight });
    }
    for (const [word, weight] of weights) {
      const list = postings.get(word);
      if (list) list.push({ doc, weight });
      else postings.set(word, [{ doc, weight }]);
    }
  });
  const matchingFields = indexSubstrings(phrases, field => field.text);

  return {
    score(query, phrase) {
      const totals = new Map<number, number>();
      const counted = new Set<string>();
      for (const word of query) {
        for (const { doc, weight } of postings.get(word) ?? []) {
          const previous = totals.get(doc);
          const bonus = previous !== undefined && !counted.has(word) ? EXTRA_WORD_BONUS : 0;
          totals.set(doc, (previous ?? 0) + weight + bonus);
        }
        counted.add(word);
      }
      if (phrase.length > PHRASE_MIN_EXCLUSIVE) {
        for (const { doc, weight } of matchingFields(phrase)) {
          totals.set(doc, (totals.get(doc) ?? 0) + weight * 2);
        }
      }
      return totals;
    },
  };
}
