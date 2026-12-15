export function landedFileName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}
