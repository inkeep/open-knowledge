export function isSafePath(documentPath: string): boolean {
  return !(
    documentPath.split('/').includes('..') ||
    documentPath.startsWith('/') ||
    documentPath.includes('\x00') ||
    documentPath.includes('\\')
  );
}
