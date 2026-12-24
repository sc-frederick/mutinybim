/** Whether a list has exactly as many numbers as the tuple `T`: `hasLength<readonly [number, number]>(list, 2)`. */
export function hasLength<T extends readonly number[]>(list: readonly number[], length: T["length"]): list is T {
  return list.length === length;
}
