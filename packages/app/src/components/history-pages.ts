export function appendedOlderPage<Item>(
  shown: readonly Item[],
  page: readonly Item[],
  versionOf: (item: Item) => string,
): Item[] {
  const seen = new Set(shown.map(versionOf));
  return [...shown, ...page.filter((item) => !seen.has(versionOf(item)))];
}
