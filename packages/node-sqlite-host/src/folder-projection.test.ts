import {
  BrainFolderGoneError,
  LocalFileSyncClosedError,
  type LocalFileSyncPass,
} from '@inkeep/openknowledge-local-brain';
import { getLogger } from '@inkeep/openknowledge-server';
import { afterEach, expect, test, vi } from 'vitest';
import { createFolderProjection, type PassScope } from './folder-projection.ts';

const projected: LocalFileSyncPass = {
  accepted: 0,
  conflicts: [],
  namespaceChanges: [],
  shadowed: [],
  projection: { settled: 0, conflicts: [] },
};

afterEach(() => {
  vi.restoreAllMocks();
});

function loggedOutcomes(): () => unknown[] {
  const log = getLogger('local-folder-host');
  const warn = vi.spyOn(log, 'warn');
  const info = vi.spyOn(log, 'info');
  return () =>
    [...warn.mock.calls, ...info.mock.calls].map(([fields]) =>
      typeof fields === 'object' && fields !== null && 'outcome' in fields
        ? fields.outcome
        : undefined,
    );
}

test('a failed drain resolves its caller false, logs it, and a later pass still runs', async () => {
  const outcomes = loggedOutcomes();
  let refuseDrain = true;
  const reconcile = vi.fn(async () => projected);
  const projection = createFolderProjection({
    drain: async () => {
      if (refuseDrain) throw new Error('drain refused');
      return true;
    },
    reconcile,
    stop: () => undefined,
    quiesce: async () => undefined,
  });
  projection.noteCommit();
  await expect(projection.project(60_000, 0)).resolves.toBe(false);
  expect(outcomes()).toEqual(['projection-drain-failed']);
  expect(reconcile).not.toHaveBeenCalled();
  refuseDrain = false;
  await expect(projection.project(60_000, 0)).resolves.toBe(true);
  expect(reconcile).toHaveBeenCalledTimes(1);
});

test('a failed reconcile pass resolves its caller false, logs it, and the next pass still runs', async () => {
  const outcomes = loggedOutcomes();
  const reconcile = vi
    .fn<() => Promise<LocalFileSyncPass>>()
    .mockRejectedValueOnce(new Error('reconcile refused'))
    .mockResolvedValue(projected);
  const projection = createFolderProjection({
    drain: async () => true,
    reconcile,
    stop: () => undefined,
    quiesce: async () => undefined,
  });
  projection.noteCommit();
  await expect(projection.project(60_000, 0)).resolves.toBe(false);
  expect(outcomes()).toEqual(['projection-failed']);
  await expect(projection.project(60_000, 0)).resolves.toBe(true);
  expect(reconcile).toHaveBeenCalledTimes(2);
});

test('a pass that meets a gone folder refuses its caller without claiming a later pass retries', async () => {
  const outcomes = loggedOutcomes();
  const projection = createFolderProjection({
    drain: async () => true,
    reconcile: async () => {
      throw new BrainFolderGoneError('/notes', 'missing');
    },
    stop: () => undefined,
    quiesce: async () => undefined,
  });
  projection.noteCommit();
  await expect(projection.projectVerdict(60_000, 0)).resolves.toEqual({
    settled: false,
    reason: 'the folder this host serves is gone or is another folder, so nothing is written to it',
  });
  projection.noteCommit();
  await expect(projection.project(60_000, 1)).resolves.toBe(false);
  expect(outcomes()).toEqual([]);
});

test('a pass fenced by Git resolves its caller false, says Git holds it, and a clean pass releases it', async () => {
  const outcomes = loggedOutcomes();
  const fenced: LocalFileSyncPass = { ...projected, fenced: { reasons: ['MERGE_HEAD'] } };
  const reconcile = vi
    .fn<() => Promise<LocalFileSyncPass>>()
    .mockResolvedValueOnce(fenced)
    .mockResolvedValue(projected);
  const projection = createFolderProjection({
    drain: async () => true,
    reconcile,
    stop: () => undefined,
    quiesce: async () => undefined,
  });
  projection.noteCommit();
  await expect(projection.project(60_000, 0)).resolves.toBe(false);
  await expect(projection.project(60_000, 0)).resolves.toBe(true);
  expect(outcomes()).toEqual(['projection-held-for-git', 'projection-released']);
});

test('a pass the file sync stops at shutdown resolves its caller false without logging a failure', async () => {
  const outcomes = loggedOutcomes();
  const projection = createFolderProjection({
    drain: async () => true,
    reconcile: async () => {
      throw new LocalFileSyncClosedError();
    },
    stop: () => undefined,
    quiesce: async () => undefined,
  });
  projection.noteCommit();
  await expect(projection.project(60_000, 0)).resolves.toBe(false);
  expect(outcomes()).toEqual([]);
});

test('a pass that still projects but leaves namespace changes is logged once as held and once when they clear', async () => {
  const outcomes = loggedOutcomes();
  const held: LocalFileSyncPass = {
    ...projected,
    namespaceChanges: ['excluded.md'],
    held: ['held-document'],
  };
  const reconcile = vi
    .fn<() => Promise<LocalFileSyncPass>>()
    .mockResolvedValueOnce(held)
    .mockResolvedValueOnce(held)
    .mockResolvedValue(projected);
  const projection = createFolderProjection({
    drain: async () => true,
    reconcile,
    stop: () => undefined,
    quiesce: async () => undefined,
  });
  projection.noteCommit();
  await expect(projection.project(60_000, 0)).resolves.toBe(false);
  await expect(projection.project(60_000, 0)).resolves.toBe(false);
  await expect(projection.project(60_000, 0)).resolves.toBe(true);
  expect(outcomes()).toEqual(['projection-held', 'projection-released']);
});

test('a pass holding a document for an unreadable file reports projected, names the file, and logs again only when the hold changes', async () => {
  const log = getLogger('local-folder-host');
  const warn = vi.spyOn(log, 'warn');
  const info = vi.spyOn(log, 'info');
  const unreadable: LocalFileSyncPass = {
    ...projected,
    conflicts: ['broken-document'],
    unreadable: ['broken.md'],
  };
  const reconcile = vi
    .fn<() => Promise<LocalFileSyncPass>>()
    .mockResolvedValueOnce(unreadable)
    .mockResolvedValueOnce(unreadable)
    .mockResolvedValueOnce({ ...unreadable, unreadable: ['broken.md', 'second.md'] })
    .mockResolvedValue(projected);
  const projection = createFolderProjection({
    drain: async () => true,
    reconcile,
    stop: () => undefined,
    quiesce: async () => undefined,
  });
  projection.noteCommit();
  for (let pass = 0; pass < 4; pass++)
    await expect(projection.project(60_000, 0)).resolves.toBe(true);
  expect(warn.mock.calls.map(([fields]) => fields)).toEqual([
    {
      outcome: 'projection-held',
      lateCallers: 0,
      heldDocuments: 1,
      documents: ['broken-document'],
      replacedFolders: 0,
      folders: [],
      unreadableFiles: 1,
      unreadable: ['broken.md'],
      unplacedPaths: 0,
      namespaceChanges: [],
    },
    {
      outcome: 'projection-held',
      lateCallers: 0,
      heldDocuments: 1,
      documents: ['broken-document'],
      replacedFolders: 0,
      folders: [],
      unreadableFiles: 2,
      unreadable: ['broken.md', 'second.md'],
      unplacedPaths: 0,
      namespaceChanges: [],
    },
  ]);
  expect(info.mock.calls.map(([fields]) => fields)).toEqual([
    { outcome: 'projection-released', lateCallers: 0 },
  ]);
});

test('a hold larger than the logged lists reports its full counts beside the first entries', async () => {
  const log = getLogger('local-folder-host');
  const warn = vi.spyOn(log, 'warn');
  const documents = Array.from(
    { length: 22 },
    (_, index) => `held-${String(index).padStart(2, '0')}`,
  );
  const unreadable = Array.from({ length: 25 }, (_, index) => `broken-${index}.md`);
  const namespaceChanges = Array.from({ length: 30 }, (_, index) => `unplaced-${index}.md`);
  const carriedBy = (carrier: number) => documents.filter((_, index) => index % 3 === carrier);
  const reconcile = vi.fn(async () => ({
    ...projected,
    conflicts: carriedBy(0),
    held: carriedBy(1),
    projection: { settled: 0, conflicts: [...carriedBy(2), documents[0]] },
    unreadable,
    namespaceChanges,
  }));
  const projection = createFolderProjection({
    drain: async () => true,
    reconcile,
    stop: () => undefined,
    quiesce: async () => undefined,
  });
  projection.noteCommit();
  await expect(projection.project(60_000, 0)).resolves.toBe(false);
  expect(warn.mock.calls.map(([fields]) => fields)).toEqual([
    {
      outcome: 'projection-held',
      lateCallers: 0,
      heldDocuments: 22,
      documents: documents.slice(0, 20),
      replacedFolders: 0,
      folders: [],
      unreadableFiles: 25,
      unreadable: unreadable.slice(0, 20),
      unplacedPaths: 30,
      namespaceChanges: namespaceChanges.slice(0, 20),
    },
  ]);
});

test('a pass whose only hold is a replaced folder is logged as held and released once the folder clears', async () => {
  const log = getLogger('local-folder-host');
  const warn = vi.spyOn(log, 'warn');
  const info = vi.spyOn(log, 'info');
  const replaced: LocalFileSyncPass = {
    ...projected,
    projection: {
      settled: 1,
      conflicts: [],
      heldFolders: [{ folderId: 'folder-a', relPath: 'a', reason: 'folder-replaced' }],
    },
  };
  const reconcile = vi
    .fn<() => Promise<LocalFileSyncPass>>()
    .mockResolvedValueOnce(replaced)
    .mockResolvedValueOnce(replaced)
    .mockResolvedValue(projected);
  const projection = createFolderProjection({
    drain: async () => true,
    reconcile,
    stop: () => undefined,
    quiesce: async () => undefined,
  });
  projection.noteCommit();
  for (let pass = 0; pass < 3; pass++)
    await expect(projection.project(60_000, 0)).resolves.toBe(true);
  expect(warn.mock.calls.map(([fields]) => fields)).toEqual([
    {
      outcome: 'projection-held',
      lateCallers: 0,
      heldDocuments: 0,
      documents: [],
      replacedFolders: 1,
      folders: ['a'],
      unreadableFiles: 0,
      unreadable: [],
      unplacedPaths: 0,
      namespaceChanges: [],
    },
  ]);
  expect(info.mock.calls.map(([fields]) => fields)).toEqual([
    { outcome: 'projection-released', lateCallers: 0 },
  ]);
});

const unwrittenPass: LocalFileSyncPass = {
  ...projected,
  conflicts: ['doc-a'],
  projection: {
    settled: 1,
    conflicts: ['doc-a'],
    failedPublications: [
      {
        docId: 'doc-a',
        relPath: 'a.md',
        code: 'EBUSY',
        message: "EBUSY: resource busy or locked, rename 'a.md' -> 'a.md.publication-capture.tmp'",
      },
    ],
    heldFolders: [
      {
        folderId: 'folder-moved',
        relPath: 'sub',
        reason: 'publication-failed',
        failure: {
          code: 'EBUSY',
          message: "EBUSY: resource busy or locked, rename 'sub' -> 'moved'",
        },
      },
      {
        folderId: 'folder-moved',
        relPath: 'moved',
        reason: 'publication-failed',
        failure: {
          code: 'EBUSY',
          message: "EBUSY: resource busy or locked, rename 'sub' -> 'moved'",
        },
      },
      {
        folderId: 'folder-next',
        relPath: 'next',
        reason: 'publication-failed',
        failure: {
          message: 'Folder rename conflicts with local files',
          needs: { kind: 'old-folder-on-disk', relPath: 'prev' },
        },
      },
      { folderId: 'folder-replaced', relPath: 'replaced', reason: 'folder-replaced' },
    ],
  },
};

test('a pass holding pages and folders it could not write logs them by name and error, apart from replaced folders', async () => {
  const log = getLogger('local-folder-host');
  const warn = vi.spyOn(log, 'warn');
  const reconcile = vi
    .fn<() => Promise<LocalFileSyncPass>>()
    .mockResolvedValueOnce(unwrittenPass)
    .mockResolvedValue(projected);
  const projection = createFolderProjection({
    drain: async () => true,
    reconcile,
    stop: () => undefined,
    quiesce: async () => undefined,
  });
  projection.noteCommit();
  await expect(projection.project(60_000, 0)).resolves.toBe(true);

  expect(warn.mock.calls.map(([fields]) => fields)).toEqual([
    {
      outcome: 'projection-held',
      lateCallers: 0,
      heldDocuments: 0,
      documents: [],
      replacedFolders: 1,
      folders: ['replaced'],
      unreadableFiles: 0,
      unreadable: [],
      unplacedPaths: 0,
      namespaceChanges: [],
      unwrittenPaths: 2,
      unwritten: [
        'a.md (EBUSY: resource busy or locked)',
        'moved/ (EBUSY: resource busy or locked)',
      ],
      pathsAwaitingDiskChange: 1,
      awaitingDiskChange: [
        'next/ (Folder rename conflicts with local files; the folder prev is still on disk next to next)',
      ],
    },
  ]);
});

test('a refused projection names the pages and folders it could not write, apart from replaced folders', async () => {
  const reconcile = vi
    .fn<() => Promise<LocalFileSyncPass>>()
    .mockResolvedValue({ ...unwrittenPass, namespaceChanges: ['unplaced.md'] });
  const projection = createFolderProjection({
    drain: async () => true,
    reconcile,
    stop: () => undefined,
    quiesce: async () => undefined,
  });

  expect(await projection.projectVerdict(60_000, undefined)).toEqual({
    settled: false,
    reason:
      'unplaced paths: unplaced.md; replaced folders: replaced; files and folders OpenKnowledge could not write, retried on every pass: a.md (EBUSY: resource busy or locked), moved/ (EBUSY: resource busy or locked); files and folders OpenKnowledge cannot write until they change on disk: next/ (Folder rename conflicts with local files; the folder prev is still on disk next to next)',
  });
});

test('a refused projection answers with the paths or error that held it, and a settled one with no reason', async () => {
  const unplaced = '.agents/skills/bundle/scripts/run.ts';
  const held: LocalFileSyncPass = { ...projected, namespaceChanges: [unplaced], held: ['held'] };
  const reconcile = vi
    .fn<() => Promise<LocalFileSyncPass>>()
    .mockResolvedValueOnce(held)
    .mockRejectedValueOnce(new Error('reconcile refused'))
    .mockResolvedValue(projected);
  const projection = createFolderProjection({
    drain: async () => true,
    reconcile,
    stop: () => undefined,
    quiesce: async () => undefined,
  });
  expect(await projection.projectVerdict(60_000, undefined)).toEqual({
    settled: false,
    reason: expect.stringContaining(`unplaced paths: ${unplaced}`),
  });
  expect(await projection.projectVerdict(60_000, undefined)).toEqual({
    settled: false,
    reason: expect.stringContaining('reconcile refused'),
  });
  expect(await projection.projectVerdict(60_000, undefined)).toEqual({ settled: true });
});

test('a caller whose budget ends before the pass finishes reads that the pass did not finish in time', async () => {
  let release: (pass: LocalFileSyncPass) => void = () => undefined;
  const reconcile = vi.fn(() => {
    const { promise, resolve } = Promise.withResolvers<LocalFileSyncPass>();
    release = resolve;
    return promise;
  });
  const projection = createFolderProjection({
    drain: async () => true,
    reconcile,
    stop: () => undefined,
    quiesce: async () => undefined,
  });
  expect(await projection.projectVerdict(10, undefined)).toEqual({
    settled: false,
    reason: 'the projection pass did not finish within 10 ms',
  });
  release(projected);
  await projection.close(60_000);
});

const stoppedPass: LocalFileSyncPass = {
  ...projected,
  projection: { settled: 0, conflicts: [], stopped: true },
};

function pendingPass() {
  let finish: (pass: LocalFileSyncPass) => void = () => undefined;
  const reconcile = vi.fn(() => {
    const { promise, resolve } = Promise.withResolvers<LocalFileSyncPass>();
    finish = resolve;
    return promise;
  });
  return { reconcile, finish: (pass: LocalFileSyncPass) => finish(pass) };
}

test('closing during a pass that outlives the budget stops it, and its caller learns it did not settle', async () => {
  const outcomes = loggedOutcomes();
  const held: LocalFileSyncPass = { ...projected, conflicts: ['held-document'] };
  const pass = pendingPass();
  const reconcile = vi
    .fn<() => Promise<LocalFileSyncPass>>()
    .mockResolvedValueOnce(held)
    .mockImplementation(pass.reconcile);
  const stop = vi.fn(() => pass.finish(stoppedPass));
  const projection = createFolderProjection({
    drain: async () => true,
    reconcile,
    stop,
    quiesce: async () => undefined,
  });
  projection.noteCommit();
  await expect(projection.project(60_000, 0)).resolves.toBe(true);
  projection.noteCommit();
  const caller = projection.project(60_000, 1);
  await vi.waitFor(() => expect(pass.reconcile).toHaveBeenCalledTimes(1));

  await projection.close(20);

  expect(stop).toHaveBeenCalledTimes(1);
  await expect(caller).resolves.toBe(false);
  expect(outcomes()).toEqual(['projection-held', 'projection-stopped-at-shutdown']);
});

test('closing stops a file sync pass that no projection caller started', async () => {
  const outcomes = loggedOutcomes();
  const { promise: watcherPass, resolve: finish } = Promise.withResolvers<void>();
  const stop = vi.fn(() => finish());
  const projection = createFolderProjection({
    drain: async () => true,
    reconcile: async () => projected,
    stop,
    quiesce: () => watcherPass,
  });

  await projection.close(20);

  expect(stop).toHaveBeenCalledTimes(1);
  expect(outcomes()).toEqual(['projection-stopped-at-shutdown']);
});

test('a stopped pass neither brains nor settles', async () => {
  const projection = createFolderProjection({
    drain: async () => true,
    reconcile: async () => stoppedPass,
    stop: () => undefined,
    quiesce: async () => undefined,
  });
  projection.noteCommit();
  await expect(projection.project(60_000, 0)).resolves.toBe(false);
  await expect(projection.settle(60_000)).resolves.toBe(false);
});

test('closing gives up on a pass the stop does not reach and says so', async () => {
  const outcomes = loggedOutcomes();
  const pass = pendingPass();
  const stop = vi.fn();
  const projection = createFolderProjection({
    drain: async () => true,
    reconcile: pass.reconcile,
    stop,
    quiesce: async () => undefined,
  });
  projection.noteCommit();
  void projection.project(60_000, 0);
  await vi.waitFor(() => expect(pass.reconcile).toHaveBeenCalledTimes(1));

  await projection.close(20);

  expect(stop).toHaveBeenCalledTimes(1);
  expect(outcomes()).toContain('projection-stop-overdue');
  expect(outcomes()).not.toContain('projection-stopped-at-shutdown');
  pass.finish(projected);
});

test('closing during a pass that finishes within the budget leaves it running to the end', async () => {
  const outcomes = loggedOutcomes();
  const pass = pendingPass();
  const stop = vi.fn();
  const projection = createFolderProjection({
    drain: async () => true,
    reconcile: pass.reconcile,
    stop,
    quiesce: async () => undefined,
  });
  projection.noteCommit();
  const caller = projection.project(60_000, 0);
  await vi.waitFor(() => expect(pass.reconcile).toHaveBeenCalledTimes(1));

  const closing = projection.close(60_000);
  pass.finish(projected);
  await closing;

  expect(stop).not.toHaveBeenCalled();
  await expect(caller).resolves.toBe(true);
  expect(outcomes()).not.toContain('projection-stopped-at-shutdown');
});

test('settling store writes counts a pass that ran but held disk changes back, which projecting does not', async () => {
  const held: LocalFileSyncPass = {
    ...projected,
    namespaceChanges: ['excluded.md'],
    held: ['held-document'],
  };
  const fenced: LocalFileSyncPass = { ...projected, fenced: { reasons: ['MERGE_HEAD'] } };
  const reconcile = vi
    .fn<() => Promise<LocalFileSyncPass>>()
    .mockResolvedValueOnce(held)
    .mockResolvedValueOnce(held)
    .mockResolvedValueOnce(fenced)
    .mockResolvedValue(projected);
  const projection = createFolderProjection({
    drain: async () => true,
    reconcile,
    stop: () => undefined,
    quiesce: async () => undefined,
  });
  projection.noteCommit();
  await expect(projection.project(60_000, 0)).resolves.toBe(false);
  await expect(projection.settle(60_000)).resolves.toBe(true);
  await expect(projection.settle(60_000)).resolves.toBe(true);
  await expect(projection.settle(60_000)).resolves.toBe(true);
  expect(reconcile).toHaveBeenCalledTimes(4);
});

test('settling store writes fails when the drain fails, the pass fails or the deadline passes', async () => {
  const drainRefused = createFolderProjection({
    drain: async () => {
      throw new Error('drain refused');
    },
    reconcile: async () => projected,
    stop: () => undefined,
    quiesce: async () => undefined,
  });
  await expect(drainRefused.settle(60_000)).resolves.toBe(false);
  const passRefused = createFolderProjection({
    drain: async () => true,
    reconcile: async () => {
      throw new Error('reconcile refused');
    },
    stop: () => undefined,
    quiesce: async () => undefined,
  });
  await expect(passRefused.settle(60_000)).resolves.toBe(false);
  const stalled = createFolderProjection({
    drain: () => new Promise<boolean>(() => undefined),
    reconcile: async () => projected,
    stop: () => undefined,
    quiesce: async () => undefined,
  });
  await expect(stalled.settle(10)).resolves.toBe(false);
});

test('a drain that leaves the head mirror behind fails settling but not projecting', async () => {
  const reconcile = vi.fn(async () => projected);
  const projection = createFolderProjection({
    drain: async () => false,
    reconcile,
    stop: () => undefined,
    quiesce: async () => undefined,
  });
  await expect(projection.settle(60_000)).resolves.toBe(false);
  projection.noteCommit();
  await expect(projection.project(60_000, 0)).resolves.toBe(true);
  expect(reconcile).toHaveBeenCalledTimes(2);
});

test('a request projecting its own commits asks for a pass over those commits, and settling asks for the whole folder', async () => {
  const reconcile = vi.fn(async (_scope: PassScope) => projected);
  const projection = createFolderProjection({
    drain: async () => true,
    reconcile,
    stop: () => undefined,
    quiesce: async () => undefined,
  });
  projection.noteCommit();

  await expect(projection.project(60_000, 0)).resolves.toBe(true);
  await expect(projection.settle(60_000)).resolves.toBe(true);

  expect(reconcile.mock.calls).toEqual([['commits'], ['folder']]);
});

test('settling while a commits pass waits behind a running one widens the waiting pass to the whole folder', async () => {
  const scopes: PassScope[] = [];
  let finishFirst: (pass: LocalFileSyncPass) => void = () => undefined;
  const projection = createFolderProjection({
    drain: async () => true,
    reconcile: (scope) => {
      scopes.push(scope);
      if (scopes.length > 1) return Promise.resolve(projected);
      const { promise, resolve } = Promise.withResolvers<LocalFileSyncPass>();
      finishFirst = resolve;
      return promise;
    },
    stop: () => undefined,
    quiesce: async () => undefined,
  });
  projection.noteCommit();
  const first = projection.project(60_000, 0);
  await vi.waitFor(() => expect(scopes).toEqual(['commits']));
  projection.noteCommit();
  const second = projection.project(60_000, 1);
  const settled = projection.settle(60_000);

  finishFirst(projected);

  await expect(Promise.all([first, second, settled])).resolves.toEqual([true, true, true]);
  expect(scopes).toEqual(['commits', 'folder']);
});
