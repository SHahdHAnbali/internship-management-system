/**
 * Searching a table already loaded in the browser (the API returned every row): the query is trimmed and compared
 * without regard to case, in Arabic and English alike. Nothing else is folded (no hamza or diacritic normalization), so
 * a value matches only when it contains the typed text.
 */
export const searchKey = (query: string) => query.trim().toLocaleLowerCase();

/** True when `key` (from `searchKey`) is empty, or one of the given values contains it. Absent values never match. */
export function matchesSearch(
  key: string,
  values: readonly (string | null | undefined)[],
): boolean {
  return !key || values.some((value) => !!value && value.toLocaleLowerCase().includes(key));
}
