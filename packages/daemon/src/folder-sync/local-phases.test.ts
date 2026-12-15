import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FolderSyncReceipt } from '@inkeep/openknowledge-core/public-api';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { CustodyStore } from '../custody-store.ts';
import { CustodyLocalPhases, type LocalPhaseHost } from './local-phases.ts';
import { ManifestBuilder, SnapshotIndex } from './manifest.ts';

const WORKSPACE = 'workspace-1';
const FOLDER = '99999999-9999-4999-8999-999999999999';
const DOC = '11111111-1111-4111-8111-111111111111';

let dir: string;
let custody: CustodyStore;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'local-phases-'));
  custody = CustodyStore.open(join(dir, 'custody.db'));
});

afterEach(() => {
  custody.close();
  rmSync(dir, { recursive: true, force: true });
});

function renameOperation() {
  const builder = new ManifestBuilder(
    new SnapshotIndex([
      {
        index: 0,
        subject: { kind: 'path', path: 'old.md' },
        kind: 'document',
        item: { kind: 'document', itemId: DOC },
        version: 'ofs1.doc-v0',
        path: 'old.md',
        parent: { kind: 'root' },
        pathVersion: 'ofs1.path-doc',
        content: { source: '# Old\n', digest: `sha256:${'a'.repeat(64)}`, length: 6 },
      },
      {
        index: 1,
        subject: { kind: 'path', path: 'moved.md' },
        kind: 'absent',
        path: 'moved.md',
        parent: { kind: 'folder', folderId: FOLDER },
        pathVersion: 'ofs1.absent-moved.md',
      },
    ]),
  );
  builder.rename(
    'document_rename',
    'old.md',
    'moved.md',
    { kind: 'document', itemId: DOC },
    'ofs1.doc-v0',
    null,
  );
  const [operation] = builder.operations();
  if (operation?.kind !== 'document_rename') throw new Error('the builder produced no rename');
  return operation;
}

const renameReceipt: FolderSyncReceipt = {
  item: { kind: 'document', itemId: DOC },
  result: { state: 'present', path: 'moved.md', version: 'ofs1.doc-v1' },
  produced: [],
  commitId: 'commit',
};

function host(refused: string): LocalPhaseHost {
  const unexpected = (name: string) => () => {
    throw new Error(`${name} is not part of a rename's local settlement`);
  };
  return {
    custody,
    workspaceId: WORKSPACE,
    boundFolder: dir,
    assertAdmitted: (relPath) => {
      if (relPath === refused) throw new Error(`${relPath} is outside the synced folder`);
    },
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    nextSeq: () => 2,
    noteAssetCloudChange: unexpected('noteAssetCloudChange'),
    dropBinding: () => undefined,
    clearStuck: unexpected('clearStuck'),
    relocateStuck: () => undefined,
    completePageCreate: unexpected('completePageCreate'),
    documentKey: unexpected('documentKey'),
    settleCreatedPage: unexpected('settleCreatedPage'),
    settleDiskLink: unexpected('settleDiskLink'),
  };
}

test('a recovered automatic rename whose destination has left the synced folder does not move the page there', async () => {
  writeFileSync(join(dir, 'moved.md'), '# Old\n');
  custody.commitMapping({ workspaceId: WORKSPACE, docId: DOC }, 1, {
    relPath: 'old.md',
    contentHash: 'hash-of-old',
  });

  await expect(
    new CustodyLocalPhases(host('moved.md')).settleAutomatic(renameOperation(), renameReceipt),
  ).rejects.toThrow('moved.md is outside the synced folder');

  expect(custody.findMappingByPath(WORKSPACE, 'old.md')?.docId).toBe(DOC);
  expect(custody.findMappingByPath(WORKSPACE, 'moved.md')).toBeNull();
});

test('a recovered automatic rename inside the synced folder moves the page to its new name', async () => {
  writeFileSync(join(dir, 'moved.md'), '# Old\n');
  custody.commitMapping({ workspaceId: WORKSPACE, docId: DOC }, 1, {
    relPath: 'old.md',
    contentHash: 'hash-of-old',
  });

  await expect(
    new CustodyLocalPhases(host('elsewhere.md')).settleAutomatic(renameOperation(), renameReceipt),
  ).resolves.toBe('done');

  expect(custody.findMappingByPath(WORKSPACE, 'moved.md')?.docId).toBe(DOC);
  expect(custody.findMappingByPath(WORKSPACE, 'old.md')).toBeNull();
});
