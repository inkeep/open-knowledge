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

for (const parents of ['shared', 'distinct']) {
  test.for([4_000, 8_000, 16_000])(
    `plans %i pages in request order with ${parents} parents`,
    async (size, { annotate }) => {
      const createdDocs = Array.from({ length: size }, (_, i) =>
        storedDocumentPath(`folder-${parents === 'shared' ? 0 : i}/page-${i}.md`),
      );
      const replica = new NamespaceReplica();
      const deps = plannerDeps(replica, {
        replicaDiverged: (error) => {
          throw error;
        },
      });
      const input = { ...request, createdDocs };
      const start = performance.now();
      const plan = planExecCatalog(deps, input);
      await annotate(
        `${parents} ${size} pages planned in ${(performance.now() - start).toFixed(3)} ms`,
      );

      if (!plan.ok) throw new Error(`the plan refused: ${plan.reason}`);
      expect([...plan.docIds.keys()]).toEqual(createdDocs);
      plan.settle();
      expect(
        Array.from(replica.walk())
          .filter(({ node }) => node.kind === 'doc')
          .map(({ path }) => path),
      ).toEqual(createdDocs);
    },
  );
}

test('a page moved twice frees its intermediate spelling for a new page', () => {
  const replica = new NamespaceReplica();
  const deps = plannerDeps(replica, {
    replicaDiverged: (error) => {
      throw error;
    },
  });
  const initial = planExecCatalog(deps, request);
  if (!initial.ok) throw new Error(initial.reason);
  initial.settle();
  const from = storedDocumentPath('notes.md');
  const staging = storedDocumentPath('new/Draft.md');
  const to = storedDocumentPath('new/final.md');
  const replacement = storedDocumentPath('new/draft.md');
  const plan = planExecCatalog(deps, {
    ...request,
    renamedDocs: [
      { from, to: staging },
      { from: staging, to },
    ],
    createdDocs: [replacement],
  });
  if (!plan.ok) throw new Error(plan.reason);

  expect([...plan.docIds.keys()]).toEqual([staging, to, replacement]);
  expect(plan.docIds.get(to)).toEqual(initial.docIds.get(from));
  plan.settle();
  expect(Array.from(replica.walk(), ({ path }) => path)).toEqual(['new', to, replacement]);
});

test.each([
  { path: 'nested/STRASSE.png', reason: 'case-clash', clashesWith: 'nested/Straße.png' },
  { path: 'nested/Straße.png', reason: 'name-collision' },
])('reports the first planned asset conflict at $path', ({ path, ...failure }) => {
  const deps = plannerDeps(new NamespaceReplica(), { replicaDiverged: vi.fn() });
  const file = { sha256: 'a'.repeat(64), ext: 'png', byteLength: 1, contentType: 'image/png' };
  const plan = planExecCatalog(deps, {
    ...request,
    importedAssets: ['other/STRASSE.png', 'nested/Straße.png', path].map((name) => ({
      ...file,
      path: name,
    })),
  });
  expect(plan).toEqual({ ok: false, subject: path, ...failure });
});

test('places moved folders parent first and preserves request order at the same depth', () => {
  const replica = new NamespaceReplica();
  const deps = plannerDeps(replica, {
    replicaDiverged: (error) => {
      throw error;
    },
  });
  const initial = planExecCatalog(deps, {
    ...request,
    createdDocs: ['a', 'b', 'c'].map((folder) => storedDocumentPath(`${folder}/page.md`)),
  });
  if (!initial.ok) throw new Error(initial.reason);
  initial.settle();

  const plan = planExecCatalog(deps, {
    ...request,
    createdDocs: [],
    renamedFolders: [
      { from: 'a', to: 'parent/child' },
      { from: 'b', to: 'peer' },
      { from: 'c', to: 'parent' },
    ],
  });
  if (!plan.ok) throw new Error(plan.reason);
  expect(plan.settle().movedDocs).toEqual([
    { from: 'b/page.md', to: 'peer/page.md' },
    { from: 'c/page.md', to: 'parent/page.md' },
    { from: 'a/page.md', to: 'parent/child/page.md' },
  ]);
});

test('an exact occupied name takes priority over an earlier case variant', () => {
  const replica = NamespaceReplica.fromRows(
    ['Photo.png', 'photo.png'].map((name) => ({ name, folderId: name, parentFolderId: null })),
    [],
  );
  const deps = plannerDeps(replica, { replicaDiverged: vi.fn() });
  const path = 'photo.png';
  expect(
    planExecCatalog(deps, {
      ...request,
      importedAssets: [
        { path, sha256: 'a'.repeat(64), ext: 'png', byteLength: 1, contentType: 'image/png' },
      ],
    }),
  ).toEqual({ ok: false, subject: path, reason: 'name-collision' });
});
