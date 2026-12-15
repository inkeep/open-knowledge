export function formatToolList(labels: readonly string[], locale: string): string {
  return new Intl.ListFormat(locale || undefined, {
    style: 'long',
    type: 'conjunction',
  }).format(labels);
}

export function formatUnitList(parts: readonly string[], locale: string): string {
  return new Intl.ListFormat(locale || undefined, {
    style: 'short',
    type: 'unit',
  }).format(parts);
}

export function formatAlternativeList(labels: readonly string[], locale: string): string {
  return new Intl.ListFormat(locale || undefined, {
    style: 'long',
    type: 'disjunction',
  }).format(labels);
}
