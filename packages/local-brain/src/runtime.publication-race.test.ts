import { existsSync, rmSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { publicationArtifactPrefix } from '../../daemon/src/publication-artifact.test-helper.ts';
import type { PublicationPath } from './publication-path.test-helper.ts';
import { type LocalBrainRuntime, openLocalBrainRuntime } from './runtime.ts';

const userDeletion = vi.hoisted(() => ({
  armed: undefined as
    | {
        readonly file: string;
        readonly when:
          | 'writing'
          | 'renaming'
          | 'landed'
          | 'swapping'
          | 'swapped'
          | 'linking'
          | 'linked';
      }
    | undefined,
  path: 'platform' as PublicationPath,
}));

vi.mock('@inkeep/openknowledge-daemon', async (importOriginal) => {
  const { forcingPublicationPath } = await import('./publication-path.test-helper.ts');
  return forcingPublicationPath(
    await importOriginal<typeof import('@inkeep/openknowledge-daemon')>(),
    () => userDeletion.path,
  );
});

vi.mock('@inkeep/openknowledge-server', async (importOriginal) => {
  const server = await importOriginal<typeof import('@inkeep/openknowledge-server')>();
  return {
    ...server,
    tracedWriteFile: async (...args: Parameters<typeof server.tracedWriteFile>) => {
      await server.tracedWriteFile(...args);
      const [path] = args;
      const armed = userDeletion.armed;
      if (
        armed?.when === 'writing' &&
        basename(path).startsWith(publicationArtifactPrefix(armed.file, 'draft'))
      ) {
        userDeletion.armed = undefined;
        rmSync(join(dirname(path), armed.file));
      }
    },
    tracedRename: async (...args: Parameters<typeof server.tracedRename>) => {
      const [from, to] = args;
      if (userDeletion.armed?.when === 'renaming' && basename(from) === userDeletion.armed.file) {
        userDeletion.armed = undefined;
        rmSync(from);
      }
      await server.tracedRename(...args);
      if (userDeletion.armed?.when === 'landed' && basename(to) === userDeletion.armed.file) {
        userDeletion.armed = undefined;
        rmSync(to);
      }
    },
    tracedLink: async (...args: Parameters<typeof server.tracedLink>) => {
      const [existing] = args;
      if (
        userDeletion.armed?.when === 'linking' &&
        basename(existing) === userDeletion.armed.file
      ) {
        userDeletion.armed = undefined;
        rmSync(existing);
      }
      await server.tracedLink(...args);
      if (userDeletion.armed?.when === 'linked' && basename(existing) === userDeletion.armed.file) {
        userDeletion.armed = undefined;
        rmSync(existing);
      }
    },
    tracedExchange: async (...args: Parameters<typeof server.tracedExchange>) => {
      const [, to] = args;
      if (userDeletion.armed?.when === 'swapping' && basename(to) === userDeletion.armed.file) {
        userDeletion.armed = undefined;
        rmSync(to);
      }
      const swapped = await server.tracedExchange(...args);
      if (userDeletion.armed?.when === 'swapped' && basename(to) === userDeletion.armed.file) {
        userDeletion.armed = undefined;
        rmSync(to);
      }
      return swapped;
    },
  };
});

const swapping = process.platform !== 'win32';

let folder: string;
let stateRoot: string;
let runtime: LocalBrainRuntime | undefined;
const errors: unknown[] = [];

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'ok-local-publication-race-'));
  stateRoot = await mkdtemp(join(tmpdir(), 'ok-local-publication-race-state-'));
  errors.length = 0;
  userDeletion.armed = undefined;
  userDeletion.path = 'platform';
  await writeFile(join(folder, 'note.md'), 'seen by the user');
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
});

afterEach(async () => {
  await runtime?.close();
  runtime = undefined;
  await rm(folder, { recursive: true, force: true });
  await rm(stateRoot, { recursive: true, force: true });
});

async function writeThroughApp(active: LocalBrainRuntime, content: string): Promise<void> {
  const document = new Y.Doc();
  type LoadPayload = Parameters<
    NonNullable<typeof active.storage.collaborationPersistence.extension.onLoadDocument>
  >[0];
  await active.storage.collaborationPersistence.extension.onLoadDocument?.({
    document,
    documentName: storedDocumentPath('note.md'),
  } as unknown as LoadPayload);
  try {
    await active.storage.collaborationPersistence.captureAgentWrite?.({
      document,
      origin: { source: 'agent', agentId: 'publication-race' },
      documentName: storedDocumentPath('note.md'),
      attribution: { actor: 'agent-publication-race', session: 'race', summary: undefined },
      mutate: (doc) => {
        const text = doc.getText('source');
        text.delete(0, text.length);
        text.insert(0, content);
      },
    });
  } finally {
    document.destroy();
  }
}

async function conflictReasons(active: LocalBrainRuntime): Promise<string[]> {
  return (
    await active.project.db.query<{ reason: string }>('SELECT reason FROM conflict_record')
  ).rows.map((row) => row.reason);
}

async function comesBackWithTheWrite(
  when: 'writing' | 'renaming' | 'swapping' | 'linking' | 'linked',
  path: PublicationPath,
  returns: 'on-the-next-pass' | 'at-once' = 'on-the-next-pass',
): Promise<void> {
  if (!runtime) throw new Error('runtime did not open');
  userDeletion.path = path;
  const id = runtime.storage.docRegistry.idForPath(storedDocumentPath('note.md'));
  expect(id).toBeDefined();
  userDeletion.armed = { file: 'note.md', when };
  await writeThroughApp(runtime, 'written by the app');
  await runtime.files.reconcile();
  expect(userDeletion.armed).toBeUndefined();
  expect(existsSync(join(folder, 'note.md'))).toBe(returns === 'at-once');

  expect(await runtime.files.reconcile()).toMatchObject({
    conflicts: [],
    namespaceChanges: [],
    projection: { conflicts: [] },
  });
  expect(await readFile(join(folder, 'note.md'), 'utf8')).toBe('written by the app');
  expect(runtime.storage.docRegistry.idForPath(storedDocumentPath('note.md'))).toBe(id);
  expect(await runtime.files.reconcile()).toMatchObject({
    conflicts: [],
    namespaceChanges: [],
    projection: { conflicts: [] },
  });
  expect(await readFile(join(folder, 'note.md'), 'utf8')).toBe('written by the app');
  expect(await conflictReasons(runtime)).toEqual([]);
  expect(errors).toEqual([]);
}

async function staysDeleted(when: 'landed' | 'swapped', path: PublicationPath): Promise<void> {
  if (!runtime) throw new Error('runtime did not open');
  userDeletion.path = path;
  userDeletion.armed = { file: 'note.md', when };
  await writeThroughApp(runtime, 'written by the app');
  await runtime.files.reconcile();
  expect(userDeletion.armed).toBeUndefined();
  expect(existsSync(join(folder, 'note.md'))).toBe(false);

  expect(await runtime.files.reconcile()).toMatchObject({
    namespaceChanges: [],
    projection: { conflicts: [] },
  });
  expect(existsSync(join(folder, 'note.md'))).toBe(false);
  expect(runtime.storage.docRegistry.idForPath(storedDocumentPath('note.md'))).toBeUndefined();
  expect(await conflictReasons(runtime)).toEqual([]);
  expect(errors).toEqual([]);
}

test.each([
  ['while an app write is written beside it', 'writing', 'platform'],
  ['as an app write is renamed over it', 'renaming', 'two-step'],
] as const)(
  'a file deleted %s comes back with the write it never showed and records no conflict',
  async (_, when, path) => comesBackWithTheWrite(when, path),
);

test('a file deleted right after an app write lands stays deleted and its document is removed', () =>
  staysDeleted('landed', 'two-step'));

describe('the same deletions when the app write replaces the file through a hard link', () => {
  test('a file deleted just before the link comes back with the write it never showed and records no conflict', () =>
    comesBackWithTheWrite('linking', 'link'));

  test('a file deleted between the link and the rename is replaced by the write at once and records no conflict', () =>
    comesBackWithTheWrite('linked', 'link', 'at-once'));

  test('a file deleted right after the rename lands stays deleted and its document is removed', () =>
    staysDeleted('landed', 'link'));
});

describe.runIf(swapping)('the same deletions when the app write is swapped into place', () => {
  test('a file deleted just before the swap comes back with the write it never showed and records no conflict', () =>
    comesBackWithTheWrite('swapping', 'exchange'));

  test('a file deleted right after the swap stays deleted and its document is removed', () =>
    staysDeleted('swapped', 'exchange'));
});
