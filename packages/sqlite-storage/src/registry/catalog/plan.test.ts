import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { DocId, ExecCatalogRequest } from '@inkeep/openknowledge-server/storage-runtime';
import { boundFolderIdentityForTest } from '@inkeep/openknowledge-server/testing';
import { expect, test, vi } from 'vitest';
import { NamespaceReplica } from '../namespace-replica.ts';
import { planExecCatalog } from './plan.ts';

const request: ExecCatalogRequest = {
  deletedDocs: [],
  deletedFolders: [],
  renamedDocs: [],
  createdFolders: [],
  createdDocs: [storedDocumentPath('notes.md')],
  createdAssets: [],
  attribution: { actor: 'tester', session: 'catalog-plan', summary: undefined },
};

function plannerDeps(
  replica: NamespaceReplica,
  overrides: { replicaDiverged: (e: unknown) => void },
) {
  return {
    ctx: { brainId: 'project', now: () => 1_700_000_000_000 },
    replica,
    bump: vi.fn(),
    storedPath: (path: DocumentPath) => path,
    discardUploadsUnder: () => [],
    discardUploadEntry: () => {
      throw new Error('the plan discarded an upload entry it never reserved');
    },
    notifyDiscards: vi.fn(),
    replicaApplied: vi.fn(),
    replicaDiverged: overrides.replicaDiverged,
    recordsAssetVersions: false,
    trashLifetimeMs: null,
  } satisfies Parameters<typeof planExecCatalog>[0];
}

test('a replica that cannot apply a committed plan is reported diverged and never published, though listeners are still notified', () => {
  const failure = new Error('the replica rejected the plan');
  const diverged: unknown[] = [];
  const replica = new Proxy(new NamespaceReplica(), {
    get: (target, property, receiver) => {
      if (property === 'addDoc')
        return () => {
          throw failure;
        };
      const value = Reflect.get(target, property, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as NamespaceReplica;
  const deps = plannerDeps(replica, { replicaDiverged: (error) => diverged.push(error) });

  const plan = planExecCatalog(deps, request);
  if (!plan.ok) throw new Error(`the plan refused: ${plan.reason}`);

  const settlement = plan.settle();

  expect(diverged).toEqual([failure]);
  expect(deps.replicaApplied).not.toHaveBeenCalled();
  expect(deps.bump).toHaveBeenCalledTimes(1);
  expect(deps.notifyDiscards).toHaveBeenCalledTimes(1);
  expect(settlement).toMatchObject({ deletedDocs: [], removedDocs: [], movedDocs: [] });
});

test('a plan the replica applied reports it applied before the listeners are notified', () => {
  const deps = plannerDeps(new NamespaceReplica(), { replicaDiverged: () => undefined });

  const plan = planExecCatalog(deps, request);
  if (!plan.ok) throw new Error(`the plan refused: ${plan.reason}`);

  plan.settle();

  expect(deps.replicaApplied).toHaveBeenCalledTimes(1);
  expect(deps.replicaApplied.mock.invocationCallOrder[0]).toBeLessThan(
    deps.bump.mock.invocationCallOrder[0] ?? Number.POSITIVE_INFINITY,
  );
});

test.each([
  {
    holder: 'the document the change names',
    holderId: 'doc-run',
    changes: [{ name: 'run.md', executable: true }],
  },
  { holder: 'a different document', holderId: 'doc-other', changes: null },
])(
  "a document mode change sets the bit only when the name's live document is the one it names: $holder",
  ({ holderId, changes }) => {
    const replica = new NamespaceReplica();
    replica.addDoc({
      id: holderId as DocId,
      parentFolderId: null,
      name: 'run.md',
      currentEpoch: 'epoch',
      executable: false,
      createdAt: 1_700_000_000_000,
    });
    const plan = planExecCatalog(plannerDeps(replica, { replicaDiverged: () => {} }), {
      ...request,
      createdDocs: [],
      executableDocs: [
        {
          id: 'doc-run' as DocId,
          name: storedDocumentPath('run.md'),
          executable: true,
          boundFolder: boundFolderIdentityForTest(),
        },
      ],
    });

    expect(plan.ok ? plan.executableChanges : null).toEqual(changes);
    if (!plan.ok) expect(plan).toMatchObject({ reason: 'not-found', subject: 'run.md' });
  },
);

test.each([
  { holder: 'the document the rename names', holderId: 'doc-a', ok: true },
  { holder: 'a different document', holderId: 'doc-b', ok: false },
])(
  'a staged rename that names its document moves the source only when that document holds the name: $holder',
  ({ holderId, ok }) => {
    const replica = new NamespaceReplica();
    replica.addDoc({
      id: holderId as DocId,
      parentFolderId: null,
      name: 'notes.md',
      currentEpoch: 'epoch',
      executable: false,
      createdAt: 1_700_000_000_000,
    });
    const plan = planExecCatalog(plannerDeps(replica, { replicaDiverged: () => {} }), {
      ...request,
      createdDocs: [],
      renamedDocs: [
        {
          from: storedDocumentPath('notes.md'),
          to: storedDocumentPath('moved.md'),
          expectedId: 'doc-a' as DocId,
        },
      ],
    });

    expect(plan.ok).toBe(ok);
    if (!plan.ok) expect(plan).toMatchObject({ reason: 'not-found', subject: 'notes.md' });
  },
);

test.each(['CON.md', 'aux/docs.md', 'x?.md', 'x/ /b.md', 'a//b.md', 'a.md.', 'a:b.md'])(
  'direct catalog plans refuse %s',
  (path) => {
    const deps = plannerDeps(new NamespaceReplica(), { replicaDiverged: vi.fn() });
    for (const operation of [
      { createdDocs: [storedDocumentPath(path)] },
      { createdFolders: [path] },
    ]) {
      expect(planExecCatalog(deps, { ...request, ...operation })).toMatchObject({
        ok: false,
        reason: 'invalid-name',
        subject: path,
      });
    }
  },
);
