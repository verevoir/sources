/**
 * Groups the names in a listing that differ only by case. The listing is what
 * `git ls-files -z` prints: whole paths, each ended by a NUL, so none is quoted.
 *
 * @param {string} listing
 * @returns {string[][]} one array for each group, empty when there is none
 */
export function namesDifferingOnlyByCase(listing) {
  const groups = new Map();
  // A set, because git lists a path once for each side of an unresolved merge.
  for (const name of new Set(listing.split('\0').filter(Boolean))) {
    const folded = name.toLowerCase();
    groups.set(folded, [...(groups.get(folded) ?? []), name]);
  }
  return [...groups.values()].filter((names) => names.length > 1);
}
