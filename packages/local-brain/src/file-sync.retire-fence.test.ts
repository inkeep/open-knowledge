import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { GIT_INDEX_LOCK } from '@inkeep/openknowledge-core/git-repository';
import { createResidentRetirementOwner } from '@inkeep/openknowledge-server';
import { parseDocId } from '@inkeep/openknowledge-server/storage-runtime';
import { ARCHIVE_OFF } from '@inkeep/openknowledge-sqlite-storage/archive/archive-mode';
import { createBrainStorageProviders as createProjectStorageProviders } from '@inkeep/openknowledge-sqlite-storage/brain-storage';
import { applyLocalBrainMigrations as applyLocalProjectMigrations } from '@inkeep/openknowledge-sqlite-storage/db/migrate';
import {
  type NodeBrainDb as NodeProjectDb,
  openNodeSqliteDb,
} from '@inkeep/openknowledge-sqlite-storage/db/open';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { LocalFileSync, type PendingResidentRetirements, passHolds } from './file-sync.ts';
import {
  GIT_TRANSITION_FENCE,
  type GitFenceObservation,
  GitTransitionDuringPass,
  type LocalGitFence,
} from './git-fence.ts';
import { LocalBrainImport } from './import.ts';
import { identifyRoot } from './inventory.ts';
import { LocalProjector } from './projector.ts';

let folder: string;
let state: string;
let db: NodeProjectDb;
let importer: LocalBrainImport;
let bindingId: string;
let brainId: string;
let projector: LocalProjector;

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'ok-filesync-retire-fence-'));
  state = await mkdtemp(join(tmpdir(), 'ok-filesync-retire-fence-state-'));
  db = openNodeSqliteDb(':memory:');
  await applyLocalProjectMigrations(db);
  brainId = randomUUID();
  bindingId = randomUUID();
  const generation = randomUUID();
  await writeFile(join(folder, 'note.md'), '# Note\n\nText.\n');
  importer = await LocalBrainImport.open({
    db,
    folder,
    stateDir: state,
    projectId: brainId,
    bindingId,
    generation,
    filter: { isExcluded: () => false, isDirExcluded: () => false },
    versionCeiling: 2,
    locatorFormatVersion: 1,
  });
  await importer.stage();
  await importer.activate(async () => {});
  projector = new LocalProjector({ db, folder, bindingId });
});

afterEach(async () => {
  importer.close();
  db.close();
  await rm(folder, { recursive: true, force: true });
  await rm(state, { recursive: true, force: true });
});

function fence(observation: GitFenceObservation) {
  return {
    observe: () => observation,
    accept: () => {},
    assertUnchanged: () => {
      throw new GitTransitionDuringPass();
    },
    persisted: async () => true,
    historyMark: () => undefined,
    operationMark: () => '',
    learnNestedRoot: () => false,
  } as unknown as LocalGitFence;
}

async function rig(
  gitFence: LocalGitFence | undefined,
  retirePendingResidents: () => Promise<PendingResidentRetirements>,
  pendingResidentRetirements: () => PendingResidentRetirements,
) {
  const storage = await createProjectStorageProviders({
    archive: ARCHIVE_OFF,
    db,
    brainId,
    holderId: randomUUID(),
  });
  const lease = await storage.lease.acquire();
  const sync = new LocalFileSync({
    db,
    storage,
    root: await identifyRoot(folder),
    bindingId,
    filter: { isExcluded: () => false, isDirExcluded: (path) => path === '.openknowledge' },
    projector,
    publishResident: async () => undefined,
    ...(gitFence === undefined ? {} : { gitFence }),
    retirePendingResidents,
    pendingResidentRetirements,
  });
  return { sync, storage, lease };
}

const BLOCK = {
  name: 'note',
  docId: 'doc-1',
  epoch: 'epoch-1',
  reason: 'veto',
  removal: 'deleted-upstream',
  attempts: 0,
  faults: 0,
  failed: false,
} as const;

test('a fenced pass reports the pending retirements and performs no attempt', async () => {
  const attempts: string[] = [];
  const pending: PendingResidentRetirements = { retired: [], blocked: [BLOCK] };
  const { sync, storage, lease } = await rig(
    fence({ kind: 'busy', reasons: [GIT_INDEX_LOCK] }),
    async () => {
      attempts.push('drain');
      return { retired: [], blocked: [BLOCK] };
    },
    () => pending,
  );
  try {
    const pass = await sync.reconcile();
    expect(pass.fenced).toEqual({ reasons: [GIT_INDEX_LOCK] });
    expect(pass.pendingRetirements).toEqual({ retired: [], blocked: [BLOCK] });
    expect(attempts).toEqual([]);
  } finally {
    await sync.close();
    await storage.collaborationPersistence.drain?.(5000);
    await lease.release();
  }
});

test('an admitted pass drains only after the fence is accepted and checked, and a later transition keeps the drained outcome', async () => {
  const marks: string[] = [];
  let checks = 0;
  const orderedFence = {
    observe: () => ({ kind: 'steady', context: 'context' }),
    accept: () => {
      marks.push('accept');
    },
    assertUnchanged: () => {
      checks += 1;
      marks.push(`assert:${checks}`);
      if (checks > 1) throw new GitTransitionDuringPass();
    },
    persisted: async () => true,
    historyMark: () => undefined,
    operationMark: () => '',
    learnNestedRoot: () => false,
  } as unknown as LocalGitFence;
  let blocked: PendingResidentRetirements['blocked'] = [BLOCK];
  const { sync, storage, lease } = await rig(
    orderedFence,
    async () => {
      marks.push('drain');
      blocked = [];
      return { retired: ['note'], blocked };
    },
    () => ({ retired: [], blocked }),
  );
  try {
    const pass = await sync.reconcile();
    expect(marks.slice(0, 3)).toEqual(['accept', 'assert:1', 'drain']);
    expect(pass.fenced).toEqual({ reasons: [GIT_TRANSITION_FENCE] });
    expect(pass.pendingRetirements).toEqual({ retired: ['note'], blocked: [] });
  } finally {
    await sync.close();
    await storage.collaborationPersistence.drain?.(5000);
    await lease.release();
  }
});

test('a faulting retirement holds only its own page while the pass still reconciles the other files', async () => {
  type RetirementOptions = Parameters<typeof createResidentRetirementOwner>[0];
  type RetiredDocument = Parameters<
    ReturnType<typeof createResidentRetirementOwner>['record']
  >[0]['document'];
  const closed: string[] = [];
  const owner = createResidentRetirementOwner({
    host: {
      documents: new Map(),
      shouldUnloadDocument: () => true,
      unloadDocument: async () => {},
    } as unknown as RetirementOptions['host'],
    sessions: {
      closeForDocument: async (document) => {
        closed.push(document.name);
      },
    },
  });
  const detached = {
    name: 'retired',
    isDestroyed: false,
    getConnections: () => [],
    getConnectionsCount: () => 0,
  } as unknown as RetiredDocument;
  owner.record({
    document: detached,
    name: 'retired',
    lifetime: { docId: parseDocId('doc-retired'), epoch: 'epoch-retired' },
    removal: 'deleted-upstream',
    cause: 'veto',
  });
  const { sync, storage, lease } = await rig(
    undefined,
    () => owner.drain(),
    () => owner.report(),
  );
  try {
    await writeFile(join(folder, 'other.md'), '# Other\n\nNew text.\n');
    await writeFile(join(folder, 'note.md'), '# Note\n\nEdited text.\n');

    const pass = await sync.reconcile();

    expect(closed).toEqual(['retired']);
    expect(pass.accepted).toBe(2);
    expect(storage.docRegistry.idForPath(storedDocumentPath('other.md'))).toBeDefined();
    expect(pass.pendingRetirements).toEqual({
      retired: [],
      blocked: [
        expect.objectContaining({
          name: 'retired',
          docId: 'doc-retired',
          attempts: 1,
          faults: 1,
          failed: false,
        }),
      ],
    });
    expect(passHolds(pass).documents).toEqual(['doc-retired']);
  } finally {
    await sync.close();
    await storage.collaborationPersistence.drain?.(5000);
    await lease.release();
  }
});

test('a blocked unbound retirement keeps pendingRetirements populated without holding any document id in passHolds', async () => {
  const unboundBlock = {
    name: 'dest',
    docId: undefined,
    epoch: undefined,
    reason: 'veto',
    removal: undefined,
    attempts: 1,
    faults: 0,
    failed: false,
  } as const;
  const { sync, storage, lease } = await rig(
    undefined,
    async () => ({ retired: [], blocked: [unboundBlock] }),
    () => ({ retired: [], blocked: [unboundBlock] }),
  );
  try {
    const pass = await sync.reconcile();
    expect(pass.pendingRetirements).toEqual({ retired: [], blocked: [unboundBlock] });
    expect(passHolds(pass).documents).toEqual([]);
  } finally {
    await sync.close();
    await storage.collaborationPersistence.drain?.(5000);
    await lease.release();
  }
});
