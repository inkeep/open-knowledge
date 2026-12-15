import { resolve } from 'node:path';
import { assertBrainContentScope } from './brain-content-scope.ts';
import { isWithinDir } from './path-utils.ts';

export function safeContentPath(documentName: string, contentDir: string): string {
  if (documentName.includes('\x00')) {
    throw new Error(`Invalid document name: ${documentName}`);
  }
  const filePath = resolve(contentDir, documentName);
  if (!isWithinDir(filePath, contentDir)) {
    throw new Error(`Invalid document name: ${documentName}`);
  }
  assertBrainContentScope(filePath, contentDir);
  return filePath;
}

export function isWithinContentDir(p: string, contentDir: string): boolean {
  return isWithinDir(p, contentDir);
}
