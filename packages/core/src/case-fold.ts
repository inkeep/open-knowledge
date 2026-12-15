export function foldCase(value: string): string {
  return value.normalize('NFC').toLowerCase().toUpperCase().toLowerCase();
}

export function portableNameKey(segment: string): string {
  if (
    segment.length === 0 ||
    segment === '.' ||
    segment === '..' ||
    segment.includes('/') ||
    segment.includes('\0')
  )
    throw new Error(`Name cannot be projected safely: ${segment}`);
  return foldCase(segment).normalize('NFC');
}
