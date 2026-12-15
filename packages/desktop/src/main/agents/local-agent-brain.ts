import { existsSync, realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { resolveCurrentNativeBinding } from '@inkeep/openknowledge-sqlite-storage/db/native-binding';
import type { AgentBrainIdentity } from './agent-brain.ts';

function canonical(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return resolve(path);
  }
}

function electronSqliteBinding(): string | undefined {
  if (!process.versions.electron) return undefined;
  const root = resolve(
    dirname(
      createRequire(import.meta.url).resolve(
        '@inkeep/openknowledge-sqlite-storage/db/native-binding',
      ),
    ),
    '../../native',
  );
  return existsSync(root) ? resolveCurrentNativeBinding(root) : undefined;
}

export async function localAgentBrainIdentity(
  brainPath: string,
  stateRoot: string,
): Promise<AgentBrainIdentity | null> {
  const { discoverLocalBrains } = await import('@inkeep/openknowledge-local-brain');
  const nativeBinding = electronSqliteBinding();
  const path = canonical(brainPath);
  for (const entry of discoverLocalBrains({
    stateRoot,
    ...(nativeBinding === undefined ? {} : { nativeBinding }),
  })) {
    if (entry.kind === 'imported' && canonical(entry.contentRoot) === path)
      return { kind: 'folder', projectId: entry.projectId };
  }
  return null;
}
