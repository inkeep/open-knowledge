export function isSafeDocName(docName: string): boolean {
  return !(
    docName.split('/').includes('..') ||
    docName.startsWith('/') ||
    docName.includes('\x00') ||
    docName.includes('\\')
  );
}
