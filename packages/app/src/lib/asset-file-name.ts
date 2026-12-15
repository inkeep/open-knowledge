export function assetFileName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}
