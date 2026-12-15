import { resolve } from 'node:path';
import { assertBrainContentScope } from './brain-content-scope.ts';
import type { DocExtensions } from './doc-extensions.ts';
import { isWithinDir } from './path-utils.ts';

export function safeContentPath(
  docExtensions: Pick<DocExtensions, 'docNameToRelativePath'>,
  documentName: string,
  contentDir: string,
): string {
  if (documentName.includes('\x00')) {
    throw new Error(`Invalid document name: ${documentName}`);
  }
  const relativePath = docExtensions.docNameToRelativePath(documentName);
  const filePath = resolve(contentDir, relativePath);
  if (!isWithinDir(filePath, contentDir)) {
    throw new Error(`Invalid document name: ${documentName}`);
  }
  assertBrainContentScope(filePath, contentDir);
  return filePath;
}

export function isWithinContentDir(p: string, contentDir: string): boolean {
  return isWithinDir(p, contentDir);
}
