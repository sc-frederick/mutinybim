import type { KitEntry } from "./reference-entries";

// Index only the immutable built-in entries. Recipes and add-on reads depend on
// the active pack set and must still be resolved in the caller's context.
export function indexFunctions(entries: readonly KitEntry[]) {
  const rows = entries.map(entry => ({ key: entry.name.toLowerCase(), entry }));
  rows.sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);

  function lowerBound(key: string): number {
    let low = 0;
    let high = rows.length;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      if (rows[mid]!.key < key) low = mid + 1;
      else high = mid;
    }
    return low;
  }

  return {
    find(name: string): KitEntry | undefined {
      const key = name.trim().toLowerCase();
      const row = rows[lowerBound(key)];
      return row?.key === key ? row.entry : undefined;
    },
    // A page costs O(log n + page size), even for a late offset. No full
    // result list, function bodies or examples cross the discovery boundary.
    list(prefix: string, offset = 0) {
      if (!Number.isSafeInteger(offset) || offset < 0) throw new RangeError("Expected a nonnegative integer offset");
      const key = prefix.trim().toLowerCase();
      const start = lowerBound(key) + offset;
      const names: string[] = [];
      for (let i = start; i < start + 32 && rows[i]?.key.startsWith(key); i++) {
        names.push(rows[i]!.entry.name);
      }
      const more = rows[start + names.length]?.key.startsWith(key);
      return { names, next: more ? offset + names.length : null };
    },
  };
}
