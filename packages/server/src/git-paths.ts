export function splitNulSeparatedPaths(out: string): string[] {
  return out.split('\0').filter((path) => path.length > 0);
}
