import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const faults = vi.hoisted(() => ({ release: 0, temporaryRemoval: 0, metadata: 0 }));

vi.mock('@inkeep/openknowledge-server', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@inkeep/openknowledge-server')>();
  return {
    ...actual,
    removeLockIfUnchanged: (path: string, text: string) => {
      if (basename(path) === '.lock' && faults.release > 0) {
        faults.release--;
        throw Object.assign(new Error('resource busy'), { code: 'EBUSY' });
      }
      return actual.removeLockIfUnchanged(path, text);
    },
    tracedRename: async (from: string, to: string) => {
      if (basename(to) === 'local.json' && faults.metadata > 0) {
        faults.metadata--;
        throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
      }
      return actual.tracedRename(from, to);
    },
    tracedRm: async (path: string, options?: Parameters<typeof actual.tracedRm>[1]) => {
      if (basename(path).startsWith('.lock-') && faults.temporaryRemoval > 0) {
        faults.temporaryRemoval--;
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      }
      return actual.tracedRm(path, options);
    },
  };
});

const { aliasClaimOwner, changeLocalAlias, readImportedMetadata, recordImportedBrain } =
  await import('./brain-metadata.ts');

let brainsRoot: string;

beforeEach(async () => {
  brainsRoot = await mkdtemp(join(tmpdir(), 'ok-local-alias-cleanup-'));
  faults.release = 0;
  faults.temporaryRemoval = 0;
  faults.metadata = 0;
});

afterEach(async () => {
  await rm(brainsRoot, { recursive: true, force: true });
});

async function importedBrain(folderName: string): Promise<string> {
  const brainId = randomUUID();
  await mkdir(join(brainsRoot, brainId), { recursive: true });
  await recordImportedBrain({
    projectsRoot: brainsRoot,
    projectId: brainId,
    contentRoot: join('/work', folderName),
  });
  return brainId;
}

const aliasLock = () => join(brainsRoot, '.aliases', '.lock');

test('an alias change that committed still answers changed when releasing the alias lock fails', async () => {
  const notes = await importedBrain('notes');
  faults.release = 1;
  expect(
    await changeLocalAlias({ projectsRoot: brainsRoot, projectId: notes, alias: 'journal' }),
  ).toEqual({
    kind: 'changed',
    alias: 'journal',
  });
  expect(faults.release).toBe(0);
  expect(readImportedMetadata(brainsRoot, notes)?.alias).toBe('journal');
  expect(aliasClaimOwner(brainsRoot, 'journal')).toBe(notes);
  expect(
    await changeLocalAlias({
      projectsRoot: brainsRoot,
      projectId: notes,
      alias: 'diary',
      lockWaitMs: 50,
    }),
  ).toEqual({ kind: 'changed', alias: 'diary' });
});

test('an alias lock left behind by a failed release is released later without another alias change', async () => {
  const notes = await importedBrain('notes');
  faults.release = 1;
  await changeLocalAlias({ projectsRoot: brainsRoot, projectId: notes, alias: 'journal' });
  expect(faults.release).toBe(0);
  expect(existsSync(aliasLock())).toBe(true);
  await vi.waitFor(() => expect(existsSync(aliasLock())).toBe(false), {
    timeout: 5_000,
    interval: 50,
  });
});

test('a failed metadata write gives a former alias back to the brain that held it', async () => {
  const notes = await importedBrain('notes');
  await changeLocalAlias({ projectsRoot: brainsRoot, projectId: notes, alias: 'journal' });
  const drafts = await importedBrain('drafts');
  faults.metadata = 1;
  await expect(
    changeLocalAlias({ projectsRoot: brainsRoot, projectId: drafts, alias: 'notes' }),
  ).rejects.toMatchObject({ code: 'ENOSPC' });
  expect(faults.metadata).toBe(0);
  expect(aliasClaimOwner(brainsRoot, 'notes')).toBe(notes);
  expect(readImportedMetadata(brainsRoot, drafts)?.alias).toBe('drafts');
});

test('a failed metadata write leaves a new alias unclaimed', async () => {
  const notes = await importedBrain('notes');
  faults.metadata = 1;
  await expect(
    changeLocalAlias({ projectsRoot: brainsRoot, projectId: notes, alias: 'journal' }),
  ).rejects.toMatchObject({ code: 'ENOSPC' });
  expect(faults.metadata).toBe(0);
  expect(aliasClaimOwner(brainsRoot, 'journal')).toBeUndefined();
  expect(readImportedMetadata(brainsRoot, notes)?.alias).toBe('notes');
});

test('a lock record that cannot be removed after taking the lock does not stop the change or keep the lock', async () => {
  const notes = await importedBrain('notes');
  faults.temporaryRemoval = 1;
  expect(
    await changeLocalAlias({ projectsRoot: brainsRoot, projectId: notes, alias: 'journal' }),
  ).toEqual({
    kind: 'changed',
    alias: 'journal',
  });
  expect(faults.temporaryRemoval).toBe(0);
  expect(
    await changeLocalAlias({
      projectsRoot: brainsRoot,
      projectId: notes,
      alias: 'diary',
      lockWaitMs: 50,
    }),
  ).toEqual({ kind: 'changed', alias: 'diary' });
});
