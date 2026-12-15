import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export function writeSyncedFolderRegistry(
  stateRoot: string,
  bindings: readonly { readonly folder: string; readonly projectUrl: string }[],
): void {
  mkdirSync(join(stateRoot, 'background'), { recursive: true });
  writeFileSync(
    join(stateRoot, 'background', 'folder-bindings.json'),
    JSON.stringify({
      version: 1,
      bindings: bindings.map((binding) => ({ ...binding, principalId: null })),
    }),
  );
}
