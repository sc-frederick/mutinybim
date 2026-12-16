/** Index case-folded text in source order, including repeated rows. */
export function indexSubstrings<T>(rows: readonly T[], textOf: (row: T) => string) {
  const grams = new Map<string, number[]>();
  const text = rows.map(row => textOf(row).toLowerCase());
  text.forEach((value, pos) => {
    for (let i = 0; i + 3 <= value.length; i++) {
      const key = value.slice(i, i + 3);
      const list = grams.get(key);
      if (!list) grams.set(key, [pos]);
      else if (list.at(-1) !== pos) list.push(pos);
    }
  });

  // The rarest three-character fragment gives a superset of the matches.
  // Verify the full literal, including punctuation. Short terms scan cached text.
  return (needle: string): T[] => {
    let candidates: readonly number[] | undefined;
    for (let i = 0; i + 3 <= needle.length; i++) {
      const list = grams.get(needle.slice(i, i + 3));
      if (!list) return [];
      if (!candidates || list.length < candidates.length) candidates = list;
    }
    const matches: T[] = [];
    for (const pos of candidates ?? text.keys()) {
      const row = rows[pos];
      if (row !== undefined && text[pos]?.includes(needle)) matches.push(row);
    }
    return matches;
  };
}
