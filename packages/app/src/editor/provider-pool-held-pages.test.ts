import { randomUUID } from 'node:crypto';
import { setTimeout as wait } from 'node:timers/promises';
import { parseHocuspocusAuthToken } from '@inkeep/openknowledge-server';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import {
  initialSyncStatus,
  type SyncDotModel,
  type SyncDotStatus,
  type SyncFacts,
  stepSyncStatus,
} from '../lib/sync-status';
import type { ClientPersistenceProvider, FullStateFlush } from './client-persistence';
import { ProviderPool, type ResumedHeldPage } from './provider-pool.test-helper';
import { type RecoveredEdit, readRecoveredEdits, saveRecoveredEdit } from './recovered-edits';
import { currentRecoveryFailure } from './recovery-failure';
import { localBrainScope } from './stored-names.test-helper';

const copyWrites = vi.hoisted(() => ({
  held: false,
  waiting: [] as Array<() => void>,
  failingSaves: 0,
  failingRemovals: 0,
  removalsHeld: false,
  removalsWaiting: [] as Array<() => void>,
  failsRemoval: null as null | (() => boolean),
}));
const offered = vi.hoisted(() => ({ copies: [] as Array<{ documentPath: string; id: string }> }));

vi.mock('./recovered-edits', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./recovered-edits')>();
  return {
    ...actual,
    saveRecoveredEdit: async (...args: Parameters<typeof actual.saveRecoveredEdit>) => {
      if (copyWrites.held && args[1].heldBy !== undefined)
        await new Promise<void>((resume) => copyWrites.waiting.push(resume));
      if (copyWrites.failingSaves > 0 && args[1].heldBy !== undefined) {
        copyWrites.failingSaves -= 1;
        throw new Error('copy write failed');
      }
      return actual.saveRecoveredEdit(...args);
    },
    removeRecoveredEdit: async (...args: Parameters<typeof actual.removeRecoveredEdit>) => {
      if (copyWrites.failsRemoval?.() === true) throw new Error('copy removal failed');
      if (copyWrites.failingRemovals > 0) {
        copyWrites.failingRemovals -= 1;
        throw new Error('copy removal failed');
      }
      if (copyWrites.removalsHeld)
        await new Promise<void>((resume) => copyWrites.removalsWaiting.push(resume));
      return actual.removeRecoveredEdit(...args);
    },
  };
});

vi.mock('./recovered-edits-notice', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./recovered-edits-notice')>();
  return {
    ...actual,
    showRecoveredEdit: (...args: Parameters<typeof actual.showRecoveredEdit>) => {
      offered.copies.push({ documentPath: args[1].documentPath, id: args[1].id });
      actual.showRecoveredEdit(...args);
    },
  };
});

const DUMMY_WS = 'ws://localhost:1/collab';
const RECOVERY_SCOPE = { namespace: null, storageScope: localBrainScope() };
const NOW = 1_000_000;
const HEALTHY: SyncFacts = {
  brain: 'cloud',
  connection: 'synced',
  pending: [],
  unreadable: [],
  creating: [],
  created: [],
  settingUp: false,
  setupFailed: false,
  movingToCloud: false,
  keptPages: [],
  recoveryFailed: false,
  problems: [],
  account: null,
  accessPaused: false,
};

const pools = new Set<ProviderPool>();

afterEach(() => {
  copyWrites.held = false;
  copyWrites.failingSaves = 0;
  copyWrites.failingRemovals = 0;
  copyWrites.removalsHeld = false;
  copyWrites.failsRemoval = null;
  for (const resume of copyWrites.waiting.splice(0)) resume();
  for (const resume of copyWrites.removalsWaiting.splice(0)) resume();
  vi.restoreAllMocks();
  for (const pool of pools) pool.dispose();
  pools.clear();
});

function openPool(): ProviderPool {
  const pool = new ProviderPool(3, DUMMY_WS);
  pools.add(pool);
  return pool;
}

function disposePool(pool: ProviderPool): void {
  pools.delete(pool);
  pool.dispose();
}

async function waitUntil(done: () => boolean | Promise<boolean>, what: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (!(await done())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await wait(10);
  }
}

function typeKeystrokes(fragment: Y.XmlFragment, text: string): void {
  const paragraph = new Y.XmlElement('paragraph');
  const content = new Y.XmlText();
  paragraph.insert(0, [content]);
  fragment.push([paragraph]);
  for (const [index, character] of [...text].entries()) content.insert(index, character);
}

function heldDocument(pool: ProviderPool, documentPath: string): Y.Doc {
  const entry = pool.peek(documentPath);
  if (entry?.kind !== 'active') throw new Error(`${documentPath} is not open in the pool`);
  return entry.provider.document;
}

function openHeldPage(pool: ProviderPool, documentPath: string, text: string): void {
  pool.holdUntilCreated(documentPath);
  pool.open(documentPath);
  pool.setActive(documentPath);
  typeKeystrokes(heldDocument(pool, documentPath).getXmlFragment('default'), text);
}

async function recoveryCopiesOf(
  documentPath: string,
): Promise<Array<Pick<RecoveredEdit, 'markdown' | 'reason'>>> {
  return (await readRecoveredEdits(RECOVERY_SCOPE))
    .filter((edit) => edit.documentPath === documentPath)
    .map(({ markdown, reason }) => ({ markdown, reason }));
}

async function heldCopyIds(documentPath: string): Promise<string[]> {
  return (await readRecoveredEdits(RECOVERY_SCOPE)).flatMap((edit) =>
    edit.documentPath === documentPath && edit.heldBy !== undefined ? [edit.id] : [],
  );
}

async function heldPageCopyLocks(): Promise<string[]> {
  const { held = [] } = await navigator.locks.query();
  return held.flatMap(({ name }) =>
    name?.startsWith('ok-held-page-copy:') === true ? [name] : [],
  );
}

function reported(
  warnings: { mock: { calls: unknown[][] } },
  event: string,
  documentPath: string,
): boolean {
  return warnings.mock.calls.some(
    ([line]) => String(line).includes(`"event":"${event}"`) && String(line).includes(documentPath),
  );
}

async function offeredByNextWindow(): Promise<Array<{ documentPath: string; id: string }>> {
  const marker = await saveRecoveredEdit(RECOVERY_SCOPE, {
    documentPath: `marker-${randomUUID()}`,
    branch: 'main',
    markdown: 'Marker\n',
    reason: 'merge-unavailable',
    editorKind: undefined,
  });
  offered.copies.length = 0;
  openPool();
  await waitUntil(
    () => offered.copies.some(({ id }) => id === marker.id),
    'the next window to offer the copies it read',
  );
  return [...offered.copies];
}

function dotReadingHolds(pool: ProviderPool, initial: Partial<SyncFacts>) {
  let notified = false;
  pool.addUnsyncedWorkListener(() => {
    notified = true;
  });
  const holds = (): Pick<SyncFacts, 'creating' | 'created'> => {
    const { awaiting, created } = pool.heldNewPages();
    return { creating: awaiting, created };
  };
  let facts: SyncFacts = { ...HEALTHY, ...initial, ...holds() };
  let model: SyncDotModel = initialSyncStatus(facts, NOW);
  const set = (next: Partial<SyncFacts>) => {
    facts = { ...facts, ...next };
    model = stepSyncStatus(model, { kind: 'facts', facts }, NOW);
  };
  return {
    status: (): SyncDotStatus => model.status,
    set,
    readHoldsIfNotified: () => {
      if (!notified) return;
      notified = false;
      set(holds());
    },
  };
}

function refusal(documentPath: string) {
  return {
    kind: 'create-failed',
    documentPath,
    detail: null,
    keptIn: 'window',
    attempt: 'refused',
  } as const;
}

describe('what the sync dot reads of new pages a pool holds until they are created', () => {
  test('a held draft claims the created document ID before the provider first syncs', async () => {
    const pool = openPool();
    const documentPath = `untitled-${randomUUID()}`;
    const moved = `${documentPath}-moved`;
    const documentId = randomUUID();
    openHeldPage(pool, documentPath, 'Draft');
    expect(pool.moveAwaitingCreate(documentPath, moved, () => {})).toBe(true);
    const entry = pool.peek(moved);
    if (entry?.kind !== 'active') throw new Error('Expected a held editor');
    pool.releaseCreated(moved, documentId);
    expect(entry.provider.document.getXmlFragment('default').toString()).toContain('Draft');
    expect(parseHocuspocusAuthToken(await entry.provider.getToken())?.expectedDocumentId).toBe(
      documentId,
    );
  });

  test('when the create committed without an ID, the editor text becomes a recovery copy', async () => {
    const pool = openPool();
    const documentPath = `untitled-${randomUUID()}`;
    openHeldPage(pool, documentPath, 'Unsynced text');
    expect(pool.noteCreateRefused(documentPath, { committed: true })).toBe('abandoned');
    await expect
      .poll(() => recoveryCopiesOf(documentPath))
      .toEqual([{ markdown: 'Unsynced text\n', reason: 'created-page-not-saved' }]);
  });

  test('offline, a page created once back online says back online', () => {
    const pool = openPool();
    const documentPath = `untitled-${randomUUID()}`;
    const dot = dotReadingHolds(pool, { connection: 'offline' });

    pool.holdUntilCreated(documentPath);
    dot.readHoldsIfNotified();
    dot.set({ connection: 'synced' });
    pool.releaseCreated(documentPath);
    dot.readHoldsIfNotified();

    expect(dot.status()).toEqual({ kind: 'back-online', pages: 1 });
  });

  test('offline, a page under the name of a page created earlier, refused and closed, ends with nothing saved', () => {
    const pool = openPool();
    const documentPath = `untitled-${randomUUID()}`;
    pool.holdUntilCreated(documentPath);
    pool.releaseCreated(documentPath);
    const dot = dotReadingHolds(pool, { connection: 'offline' });

    expect(pool.holdUntilCreated(documentPath)).toBe(true);
    pool.open(documentPath);
    dot.readHoldsIfNotified();
    expect(dot.status()).toEqual({
      kind: 'offline',
      pages: [],
      creating: [documentPath],
      lastSyncedAt: null,
    });
    dot.set({ connection: 'synced', problems: [refusal(documentPath)] });
    expect(pool.noteCreateRefused(documentPath)).toBe('kept');
    pool.close(documentPath);
    dot.set({ problems: [] });
    dot.readHoldsIfNotified();

    expect(pool.documentPathsAwaitingCreate()).toEqual([]);
    expect(dot.status()).toEqual({ kind: 'hidden' });
  });

  test('offline, a page that moves to a free name and is created between two reads counts once', () => {
    const pool = openPool();
    const taken = `untitled-${randomUUID()}`;
    const free = `${taken}-2`;
    const dot = dotReadingHolds(pool, { connection: 'offline' });

    pool.holdUntilCreated(taken);
    dot.readHoldsIfNotified();
    dot.set({ connection: 'synced' });
    expect(pool.moveAwaitingCreate(taken, free, () => {})).toBe(true);
    pool.releaseCreated(free);
    dot.readHoldsIfNotified();

    expect(dot.status()).toEqual({ kind: 'back-online', pages: 1 });
  });
});

describe('the recovery copy of a new page a pool holds until it is created', () => {
  test('a copy that fails to be kept after its page was created leaves no recovery failure', async () => {
    const pool = openPool();
    const documentPath = `untitled-${randomUUID()}`;
    openHeldPage(pool, documentPath, 'Hidden as it landed');
    const warnings = vi.spyOn(console, 'warn');
    copyWrites.held = true;
    copyWrites.failingSaves = 1;

    pool.flushOnHide();
    await waitUntil(() => copyWrites.waiting.length === 1, 'the copy write to start');
    pool.releaseCreated(documentPath);
    copyWrites.held = false;
    copyWrites.waiting.pop()?.();
    await waitUntil(
      () => reported(warnings, 'ok-pool-held-page-copy-failed', documentPath),
      'the copy write to fail',
    );

    expect(currentRecoveryFailure()).toBeNull();
  });

  test("Try again after a new page moved keeps the page's newest text under its new name", async () => {
    const pool = openPool();
    const taken = `untitled-${randomUUID()}`;
    const free = `${taken}-2`;
    openHeldPage(pool, taken, 'Moved after a failure');
    await waitUntil(
      async () => (await heldCopyIds(taken)).length === 1,
      'the copy written as the text was typed',
    );
    const warnings = vi.spyOn(console, 'warn');
    copyWrites.failingSaves = 1;
    pool.flushOnHide();
    await waitUntil(
      () =>
        reported(warnings, 'ok-pool-held-page-copy-failed', taken) &&
        currentRecoveryFailure() !== null,
      'the failed copy to be reported',
    );

    expect(pool.moveAwaitingCreate(taken, free, () => {})).toBe(true);
    typeKeystrokes(heldDocument(pool, free).getXmlFragment('default'), 'Newer');
    currentRecoveryFailure()?.keepAgain?.();
    await waitUntil(() => currentRecoveryFailure() === null, 'Try again to keep the copy');

    expect(await recoveryCopiesOf(free)).toEqual([
      { markdown: 'Moved after a failure\n\nNewer\n', reason: 'page-not-created' },
    ]);
    expect(await recoveryCopiesOf(taken)).toEqual([]);
    pool.releaseCreated(free);
    expect(await recoveryCopiesOf(free)).toEqual([
      { markdown: 'Moved after a failure\n\nNewer\n', reason: 'page-not-created' },
    ]);
    expect(await heldPageCopyLocks()).toHaveLength(1);
  });

  test('a create key whose copy fails to be written is reported and not counted as kept, and the next send writes it again', async () => {
    const pool = openPool();
    const documentPath = `untitled-${randomUUID()}`;
    openHeldPage(pool, documentPath, 'Key first');
    await waitUntil(
      async () => (await heldCopyIds(documentPath)).length === 1,
      'the copy written as the text was typed',
    );
    const key = randomUUID();
    copyWrites.failingSaves = 1;

    await pool.noteCreateKey(documentPath, key);
    expect(currentRecoveryFailure()).not.toBeNull();

    await pool.noteCreateKey(documentPath, key);
    expect(
      (await readRecoveredEdits(RECOVERY_SCOPE)).find((edit) => edit.documentPath === documentPath)
        ?.resume?.idempotencyKey,
    ).toBe(key);
    expect(currentRecoveryFailure()).toBeNull();
  });

  test("a created page's copy stays until the page's own copy on this device has stored its text, then goes", async () => {
    const heldFlushes: Array<() => void> = [];
    const pageCopy: ClientPersistenceProvider = {
      whenSynced: Promise.resolve('loaded' as const),
      synced: true,
      destroy: async () => {},
      clearData: async () => {},
      storeUpdate: async () => {},
      flushFullState: () =>
        new Promise<FullStateFlush>((stored) => {
          heldFlushes.push(() => stored('loaded-into-document'));
        }),
    };
    const pool = new ProviderPool(3, DUMMY_WS, {
      persistenceFactory: () => pageCopy,
      peekStoredLineageEpoch: async () => null,
    });
    pools.add(pool);
    onTestFinished(() => {
      for (const stored of heldFlushes.splice(0)) stored();
    });
    pool.setExpectedServerInstanceId('server-instance');
    const documentPath = `untitled-${randomUUID()}`;
    openHeldPage(pool, documentPath, 'Stored on this device');
    await waitUntil(
      async () => (await heldCopyIds(documentPath)).length === 1,
      'the copy written as the text was typed',
    );

    pool.releaseCreated(documentPath);
    await waitUntil(
      () => heldFlushes.length === 1,
      "the page's own copy on this device to start storing its text",
    );
    expect(await heldCopyIds(documentPath)).toHaveLength(1);

    heldFlushes.shift()?.();
    await waitUntil(
      async () => (await heldCopyIds(documentPath)).length === 0,
      "the copy to go once the page's own copy has stored the text",
    );
    expect(await recoveryCopiesOf(documentPath)).toEqual([]);
  });

  test("a created page's copy stays when its own copy on this device fails to store the text", async () => {
    let flushes = 0;
    const failedFlush = Promise.withResolvers<void>();
    const pageCopy: ClientPersistenceProvider = {
      whenSynced: Promise.resolve('loaded' as const),
      synced: true,
      destroy: async () => {},
      clearData: async () => {},
      storeUpdate: async () => {},
      flushFullState: () => {
        flushes += 1;
        if (flushes > 1) return Promise.resolve('loaded-into-document' as const);
        const failed = Promise.reject(new Error('flushFullState transaction aborted'));
        failed.catch(() => failedFlush.resolve());
        return failed;
      },
    };
    const pool = new ProviderPool(3, DUMMY_WS, {
      persistenceFactory: () => pageCopy,
      peekStoredLineageEpoch: async () => null,
    });
    pools.add(pool);
    pool.setExpectedServerInstanceId('server-instance');
    const documentPath = `untitled-${randomUUID()}`;
    openHeldPage(pool, documentPath, 'Kept on failure');
    await waitUntil(
      async () => (await heldCopyIds(documentPath)).length === 1,
      'the copy written as the text was typed',
    );

    pool.releaseCreated(documentPath);
    await failedFlush.promise;
    await wait(0);
    typeKeystrokes(heldDocument(pool, documentPath).getXmlFragment('default'), 'Still kept');

    await waitUntil(
      async () =>
        (await recoveryCopiesOf(documentPath)).some(
          ({ markdown }) => markdown === 'Kept on failure\n\nStill kept\n',
        ),
      'the copy to keep taking the text typed after the failed store',
    );
    expect(await heldCopyIds(documentPath)).toHaveLength(1);
  });

  test('a created page whose text has not reached the server, closed with its pool, leaves one recovery copy and none that would create it again', async () => {
    const pool = openPool();
    const documentPath = `untitled-${randomUUID()}`;
    openHeldPage(pool, documentPath, 'Not saved yet');
    await pool.prepareForNavigation();
    expect(await heldCopyIds(documentPath)).toHaveLength(1);

    pool.releaseCreated(documentPath);
    expect(await heldPageCopyLocks()).toHaveLength(1);
    disposePool(pool);

    await waitUntil(
      async () => (await heldPageCopyLocks()).length === 0,
      'the closed pool to let go of the copy',
    );
    await waitUntil(
      async () => (await heldCopyIds(documentPath)).length === 0,
      'the copy of the page being created to give way to its recovery copy',
    );
    const offered = await offeredByNextWindow();
    expect(offered.filter(({ documentPath: name }) => name === documentPath)).toHaveLength(1);
    expect(await recoveryCopiesOf(documentPath)).toEqual([
      { markdown: 'Not saved yet\n', reason: 'created-page-not-saved' },
    ]);
  });

  test('a page closed with its pool, whose superseded copy cannot be removed then, lets go of its lock once a later try removes it', async () => {
    const pool = openPool();
    const documentPath = `untitled-${randomUUID()}`;
    openHeldPage(pool, documentPath, 'First');
    await pool.prepareForNavigation();
    const warnings = vi.spyOn(console, 'warn');
    copyWrites.failsRemoval = () =>
      !reported(warnings, 'ok-pool-held-page-copy-left-behind', documentPath);
    typeKeystrokes(heldDocument(pool, documentPath).getXmlFragment('default'), 'Second');
    await pool.prepareForNavigation();

    disposePool(pool);
    await waitUntil(
      () => reported(warnings, 'ok-pool-held-page-copy-left-behind', documentPath),
      'the superseded copy left behind to be reported',
    );
    await waitUntil(
      async () => (await heldPageCopyLocks()).length === 0,
      'a later try to remove the superseded copy and let go of the lock',
    );

    expect(await recoveryCopiesOf(documentPath)).toEqual([
      { markdown: 'First\n\nSecond\n', reason: 'page-not-created' },
    ]);
  });

  test.each([
    [
      'closing its focused tab',
      (pool: ProviderPool, documentPath: string) => {
        expect(pool.noteCreateRefused(documentPath)).toBe('kept');
        pool.close(documentPath);
        pool.setVisiblePaths(new Set());
        pool.clearActive();
      },
    ],
    [
      'a refusal after its tab closed, while the editor still holds the page',
      (pool: ProviderPool, documentPath: string) => {
        pool.close(documentPath);
        pool.setVisiblePaths(new Set());
        pool.clearActive();
        expect(pool.noteCreateRefused(documentPath)).toBe('abandoned');
      },
    ],
  ])(
    'a refused page given up by %s leaves no page open and keeps its text as a recovery copy',
    async (_, giveUp) => {
      const pool = openPool();
      const documentPath = `untitled-${randomUUID()}`;
      openHeldPage(pool, documentPath, 'Refused text');
      pool.setVisiblePaths(new Set([documentPath]));
      pool.setActivityPaths(new Set([documentPath]));

      giveUp(pool, documentPath);

      expect(pool.peek(documentPath)).toBeNull();
      expect(pool.getActivePath()).toBeNull();
      expect(pool.documentPathsAwaitingCreate()).toEqual([]);
      await waitUntil(
        async () =>
          (await heldCopyIds(documentPath)).length === 0 &&
          (await recoveryCopiesOf(documentPath)).length === 1 &&
          (await heldPageCopyLocks()).length === 0,
        'the text to be kept as a recovery copy and the copy of the page being created to be let go',
      );
      expect(await recoveryCopiesOf(documentPath)).toEqual([
        { markdown: 'Refused text\n', reason: 'page-not-created' },
      ]);
    },
  );
});

describe('a copy of a new page that a crashed window had already created', () => {
  async function keepCopyOfCreatedPage(
    documentPath: string,
    key: string,
    create: 'sending' | 'answered' = 'answered',
  ): Promise<number> {
    const firstSentAt = Date.now() - 60_000;
    const created = new Y.Doc();
    typeKeystrokes(created.getXmlFragment('default'), 'Typed after it was created');
    await saveRecoveredEdit(RECOVERY_SCOPE, {
      documentPath,
      branch: '_unknown_',
      markdown: 'Typed after it was created\n',
      reason: 'created-page-not-saved',
      editorKind: undefined,
      heldBy: `ok-held-page-copy:${randomUUID()}`,
      heldState: Y.encodeStateAsUpdate(created),
      resume: { create, idempotencyKey: key, keyFirstSentAt: firstSentAt },
    });
    created.destroy();
    return firstSentAt;
  }

  test('records on its copy, as soon as the create is answered, that the page was created', async () => {
    const pool = openPool();
    const documentPath = `untitled-${randomUUID()}`;
    openHeldPage(pool, documentPath, 'Typed before the answer');
    const key = randomUUID();
    await pool.noteCreateKey(documentPath, key);
    await pool.prepareForNavigation();

    pool.releaseCreated(documentPath);

    await waitUntil(
      async () =>
        (await readRecoveredEdits(RECOVERY_SCOPE)).some(
          (edit) => edit.documentPath === documentPath && edit.resume?.create === 'answered',
        ),
      'the copy to record that the create was answered',
    );
    expect(
      (await readRecoveredEdits(RECOVERY_SCOPE))
        .filter((edit) => edit.documentPath === documentPath)
        .map(({ reason, resume }) => ({ reason, resume: resume?.idempotencyKey })),
    ).toEqual([{ reason: 'created-page-not-saved', resume: key }]);
  });

  test.each(['sending', 'answered'] as const)(
    'is offered as a recovery copy once its %s create key is forgotten',
    async (state) => {
      const documentPath = `untitled-${randomUUID()}`;
      await keepCopyOfCreatedPage(documentPath, randomUUID(), state);
      offered.copies.length = 0;
      const pool = openPool();
      const resumed: ResumedHeldPage[] = [];
      onTestFinished(
        pool.resumeHeldPages({
          freeName: (name) => `${name}-2`,
          keyStillRemembered: () => false,
          resumed: (page) => resumed.push(page),
        }),
      );

      await waitUntil(
        () =>
          resumed.length > 0 ||
          offered.copies.some(({ documentPath: name }) => name === documentPath),
        'the next window to create the page again or offer its copy',
      );

      expect(resumed).toEqual([]);
      expect(pool.documentPathsAwaitingCreate()).toEqual([]);
      expect(await recoveryCopiesOf(documentPath)).toEqual([
        { markdown: 'Typed after it was created\n', reason: 'created-page-not-saved' },
      ]);
    },
  );

  test('is created again only under the key the server still remembers, and a refusal offers it as a recovery copy instead of moving it or offering Try again', async () => {
    const documentPath = `untitled-${randomUUID()}`;
    const key = randomUUID();
    const firstSentAt = await keepCopyOfCreatedPage(documentPath, key);
    const pool = openPool();
    pool.open(documentPath);
    pool.setActive(documentPath);
    const { promise: resumed, resolve } = Promise.withResolvers<ResumedHeldPage>();
    onTestFinished(
      pool.resumeHeldPages({
        freeName: (name) => `${name}-2`,
        keyStillRemembered: () => true,
        resumed: resolve,
      }),
    );

    expect(await resumed).toEqual({
      documentPath,
      createKey: { kind: 'answered', idempotencyKey: key, firstSentAt },
    });
    expect(pool.moveAwaitingCreate(documentPath, `${documentPath}-2`, () => {})).toBe(false);
    expect(pool.noteCreateRefused(documentPath)).toBe('abandoned');
    expect(pool.documentPathsAwaitingCreate()).toEqual([]);
    expect(pool.peek(documentPath)?.kind).toBe('active');
    expect(pool.getActivePath()).toBe(documentPath);
    await waitUntil(
      async () => (await heldCopyIds(documentPath)).length === 0,
      'the copy of the page being created to give way to its recovery copy',
    );
    expect(await recoveryCopiesOf(documentPath)).toEqual([
      { markdown: 'Typed after it was created\n', reason: 'created-page-not-saved' },
    ]);
  });

  test('refused after its tab closed, while the editor still holds the page, leaves no page open and is offered as a recovery copy', async () => {
    const documentPath = `untitled-${randomUUID()}`;
    const key = randomUUID();
    const firstSentAt = await keepCopyOfCreatedPage(documentPath, key);
    const pool = openPool();
    pool.open(documentPath);
    pool.setActive(documentPath);
    pool.setVisiblePaths(new Set([documentPath]));
    pool.setActivityPaths(new Set([documentPath]));
    const { promise: resumed, resolve } = Promise.withResolvers<ResumedHeldPage>();
    onTestFinished(
      pool.resumeHeldPages({
        freeName: (name) => `${name}-2`,
        keyStillRemembered: () => true,
        resumed: resolve,
      }),
    );
    expect(await resumed).toEqual({
      documentPath,
      createKey: { kind: 'answered', idempotencyKey: key, firstSentAt },
    });

    pool.close(documentPath);
    pool.setVisiblePaths(new Set());
    pool.clearActive();
    expect(pool.documentPathsAwaitingCreate()).toEqual([documentPath]);
    expect(pool.peek(documentPath)?.kind).toBe('active');

    expect(pool.noteCreateRefused(documentPath)).toBe('abandoned');
    expect(pool.peek(documentPath)).toBeNull();
    expect(pool.getActivePath()).toBeNull();
    expect(pool.documentPathsAwaitingCreate()).toEqual([]);
    await waitUntil(
      async () =>
        (await heldCopyIds(documentPath)).length === 0 &&
        (await recoveryCopiesOf(documentPath)).length === 1 &&
        (await heldPageCopyLocks()).length === 0,
      'the text to be kept as a recovery copy and the copy of the page being created to be let go',
    );
    expect(await recoveryCopiesOf(documentPath)).toEqual([
      { markdown: 'Typed after it was created\n', reason: 'created-page-not-saved' },
    ]);
  });
});
