import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { localStateRootFor } from '@inkeep/openknowledge-core/server';
import type { FolderOwnerLookup } from '@inkeep/openknowledge-local-brain';

function electronSqliteBindingRoot(): string | undefined {
  if (!process.versions.electron) return undefined;
  const root = resolve(
    dirname(
      createRequire(import.meta.url).resolve(
        '@inkeep/openknowledge-sqlite-storage/db/native-binding',
      ),
    ),
    '../../native',
  );
  return existsSync(root) ? root : undefined;
}

export function createFolderQuestion(input: {
  readonly env: NodeJS.ProcessEnv;
  readonly onStateRootIgnored: (message: string) => void;
  readonly onNativeBindingError: (message: string) => void;
}): (folder: string) => Promise<FolderOwnerLookup> {
  return async (folder) => {
    const { lookupFolderOwner } = await import('@inkeep/openknowledge-local-brain');
    const nativeBindingRoot = electronSqliteBindingRoot();
    return lookupFolderOwner(folder, {
      stateRoot: localStateRootFor(folder, input.env, input.onStateRootIgnored),
      ...(nativeBindingRoot === undefined
        ? {}
        : { nativeBindingRoot, onNativeBindingError: input.onNativeBindingError }),
    });
  };
}
