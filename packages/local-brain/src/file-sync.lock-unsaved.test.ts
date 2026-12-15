import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { configureTestGitRepository } from '../../../test-support/configure-git-fixture.test-helper.ts';
import { LocalGitFence } from './git-fence.ts';
import { type LocalBrainRuntime, openLocalBrainRuntime } from './runtime.ts';

let folder: string;
let stateRoot: string;
let runtime: LocalBrainRuntime | undefined;
const errors: unknown[] = [];

function git(...args: string[]): void {
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], {
    cwd: folder,
    stdio: 'pipe',
    env: {
      ...Object.fromEntries(
        Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')),
      ),
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1',
    },
  });
}

async function canonicalText(
  active: LocalBrainRuntime,
  documentName: DocumentPath,
): Promise<string> {
  const document = new Y.Doc();
  type LoadPayload = Parameters<
    NonNullable<typeof active.storage.collaborationPersistence.extension.onLoadDocument>
  >[0];
  try {
    await active.storage.collaborationPersistence.extension.onLoadDocument?.({
      document,
      documentName,
    } as unknown as LoadPayload);
    return document.getText('source').toString();
  } finally {
    document.destroy();
  }
}

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'ok-lock-unsaved-'));
  stateRoot = await mkdtemp(join(tmpdir(), 'ok-lock-unsaved-state-'));
  errors.length = 0;
  git('init', '-q', '-b', 'main');
  configureTestGitRepository(folder);
  await writeFile(join(folder, 'note.md'), 'one\n');
  git('add', 'note.md');
  git('commit', '-q', '-m', 'main');
});

afterEach(async () => {
  vi.restoreAllMocks();
  await runtime?.close();
  runtime = undefined;
  await rm(folder, { recursive: true, force: true });
  await rm(stateRoot, { recursive: true, force: true });
});

async function syncedRuntime(): Promise<LocalBrainRuntime> {
  runtime = await openLocalBrainRuntime({
    folder,
    projectDir: folder,
    stateRoot,
    resident: async () => undefined,
    invalidateResident: async () => undefined,
    onError: (error) => {
      errors.push(error);
    },
  });
  const deadline = Date.now() + 15_000;
  while ((await runtime.files.reconcile()).fenced !== undefined) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for folder sync to run');
    await sleep(25);
  }
  return runtime;
}

describe('while the branch lock could not be saved', () => {
  test('a targeted refresh takes nothing in', async () => {
    const active = await syncedRuntime();
    vi.spyOn(LocalGitFence.prototype, 'persisted').mockResolvedValue(false);
    await writeFile(join(folder, 'note.md'), 'outside\n');

    await expect(active.files.recheckDocuments([storedDocumentPath('note.md')])).rejects.toThrow(
      'The branch lock could not be saved',
    );
    expect(await canonicalText(active, storedDocumentPath('note.md'))).toBe('one\n');
  });

  test('an agent write takes its file in only after the lock is saved', async () => {
    const active = await syncedRuntime();
    const persisted = vi.spyOn(LocalGitFence.prototype, 'persisted').mockResolvedValue(false);
    await writeFile(join(folder, 'note.md'), 'outside\n');

    expect(await active.files.takeInBeforeAgentWrite(storedDocumentPath('note.md'), 5_000)).toEqual(
      {
        kind: 'deferred',
      },
    );
    expect(await canonicalText(active, storedDocumentPath('note.md'))).toBe('one\n');

    persisted.mockRestore();
    const afterSave = await active.files.takeInBeforeAgentWrite(
      storedDocumentPath('note.md'),
      5_000,
    );
    expect(['taken-in', 'none']).toContain(afterSave.kind);
    expect(await canonicalText(active, storedDocumentPath('note.md'))).toBe('outside\n');
  });
});
