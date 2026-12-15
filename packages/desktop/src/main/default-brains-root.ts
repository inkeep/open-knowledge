import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

export function resolveDefaultBrainsRoot(
  persistedParent: string | null,
  documentsDir: string,
  existsCheck: (p: string) => boolean = existsSync,
): string {
  if (persistedParent !== null) {
    try {
      if (existsCheck(persistedParent)) return persistedParent;
    } catch (err) {
      console.warn(
        '[default-brains-root] persisted lastUsedProjectParent existsCheck failed:',
        err,
      );
    }
  }
  return resolve(documentsDir, 'OpenKnowledge');
}
