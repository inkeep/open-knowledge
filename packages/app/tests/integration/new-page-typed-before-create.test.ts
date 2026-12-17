import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import type { ResumedHeldPage } from '../../src/editor/provider-pool';
import { ProviderPool } from '../../src/editor/provider-pool.test-helper';
import {
  type RecoveredEdit,
  readRecoveredEdits,
  removeRecoveredEdit,
  saveRecoveredEdit,
} from '../../src/editor/recovered-edits';
import { currentRecoveryFailure } from '../../src/editor/recovery-failure';
import { localBrainScope } from '../../src/editor/stored-names.test-helper';
import { diskContent } from './disk-content.test-helper';
import {
  assertBridgeInvariant,
  createDocument,
  createdPath,
  createInspectableServer,
  createPageRequest,
  createTestClient,
  deletePageRequest,
  type InspectableServer,
  pollUntil,
  seedPoolServerInstanceId,
  serializeFragment,
  type TestClient,
} from './test-harness';

const copyWrites = vi.hoisted(() => ({
  held: false,
  waiting: [] as Array<() => void>,
  failingSaves: 0,
  failingRemovals: 0,
  beforeRead: null as null | (() => Promise<void>),
  failsRemoval: null as null | (() => Promise<boolean>),
}));
const offered = vi.hoisted(() => ({ copies: [] as Array<{ documentPath: string; id: string }> }));

vi.mock('../../src/editor/recovered-edits', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/editor/recovered-edits')>();
  return {
    ...actual,
    readRecoveredEdits: async (...args: Parameters<typeof actual.readRecoveredEdits>) => {
      const beforeRead = copyWrites.beforeRead;
      copyWrites.beforeRead = null;
      await beforeRead?.();
      return actual.readRecoveredEdits(...args);
    },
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
      if (copyWrites.failsRemoval !== null && (await copyWrites.failsRemoval()))
        throw new Error('copy removal failed');
      if (copyWrites.failingRemovals > 0) {
        copyWrites.failingRemovals -= 1;
        throw new Error('copy removal failed');
      }
      return actual.removeRecoveredEdit(...args);
    },
  };
});

vi.mock('../../src/editor/recovered-edits-notice', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/editor/recovered-edits-notice')>();
  return {
    ...actual,
    showRecoveredEdit: (...args: Parameters<typeof actual.showRecoveredEdit>) => {
      offered.copies.push({ documentPath: args[1].documentPath, id: args[1].id });
      actual.showRecoveredEdit(...args);
    },
  };
});

const TEST_TIMEOUT_MS = 60_000;
const RECOVERY_SCOPE = { namespace: null, storageScope: localBrainScope() };
const cleanups: Array<() => unknown> = [];

afterEach(async () => {
  copyWrites.held = false;
  copyWrites.failingSaves = 0;
  copyWrites.failingRemovals = 0;
  copyWrites.beforeRead = null;
  copyWrites.failsRemoval = null;
  vi.restoreAllMocks();
  for (const resume of copyWrites.waiting.splice(0)) resume();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  for (const edit of await readRecoveredEdits(RECOVERY_SCOPE))
    await removeRecoveredEdit(RECOVERY_SCOPE, edit.id);
}, 60_000);

function releaseCopyWrite(): void {
  copyWrites.waiting.pop()?.();
}

async function heldPageCopyLocks(): Promise<string[]> {
  const { held = [] } = await navigator.locks.query();
  return held.flatMap(({ name }) =>
    name?.startsWith('ok-held-page-copy:') === true ? [name] : [],
  );
}

async function offeredAfterMarker(): Promise<string[]> {
  const marker = await saveRecoveredEdit(RECOVERY_SCOPE, {
    documentPath: `marker-${randomUUID()}.md`,
    branch: 'main',
    markdown: 'Marker\n',
    reason: 'merge-unavailable',
    editorKind: undefined,
  });
  return [marker.id, marker.documentPath];
}

async function bootLocal(): Promise<InspectableServer> {
  const contentDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-new-page-held-')));
  cleanups.push(() => rmSync(contentDir, { recursive: true, force: true }));
  const server = await createInspectableServer({ contentDir, keepContentDir: true });
  cleanups.push(() => server.shutdown());
  return server;
}

async function openPool(
  server: InspectableServer,
  options: ConstructorParameters<typeof ProviderPool>[2] = {},
): Promise<ProviderPool> {
  const pool = new ProviderPool(3, `ws://127.0.0.1:${server.port}/collab`, options);
  cleanups.push(() => pool.dispose());
  await seedPoolServerInstanceId(server, pool);
  return pool;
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

async function attachesSettled(pool: ProviderPool, documentPath: string): Promise<void> {
  const entry = pool.peek(documentPath);
  if (entry?.kind !== 'active') throw new Error(`${documentPath} is not open in the pool`);
  await entry.persistenceAttachTask;
  await entry.persistence?.whenSynced;
}

async function recoveryCopiesOf(
  documentPath: string,
): Promise<Array<Pick<RecoveredEdit, 'markdown' | 'reason'>>> {
  return (await readRecoveredEdits(RECOVERY_SCOPE))
    .filter((edit) => edit.documentPath === documentPath)
    .map(({ markdown, reason }) => ({ markdown, reason }));
}

async function openSecondEditor(
  server: InspectableServer,
  documentPath: string,
): Promise<TestClient> {
  const client = await createTestClient(server.port, documentPath, {
    skipInvariantWatcher: true,
    resetOnCleanup: false,
    createOnStoreBacked: false,
  });
  cleanups.push(() => client.cleanup());
  return client;
}

async function resumableCopiesOf(documentPath: string): Promise<RecoveredEdit[]> {
  return (await readRecoveredEdits(RECOVERY_SCOPE)).filter(
    (edit) => edit.documentPath === documentPath && edit.resume !== undefined,
  );
}

async function openPoolThatCrashes(server: InspectableServer): Promise<ProviderPool> {
  const locks = navigator.locks;
  const request = locks.request.bind(locks);
  vi.spyOn(locks, 'request').mockImplementation(((name: string, ...rest: unknown[]) => {
    if (!name.startsWith('ok-held-page-copy:'))
      return (request as (...args: unknown[]) => Promise<unknown>)(name, ...rest);
    const callback = rest.at(-1) as (lock: Lock) => unknown;
    void callback({ name, mode: 'exclusive' });
    return Promise.resolve(undefined);
  }) as LockManager['request']);
  const pool = new ProviderPool(3, `ws://127.0.0.1:${server.port}/collab`, {});
  cleanups.push(() => pool.dispose());
  await seedPoolServerInstanceId(server, pool);
  return pool;
}

function crash(): void {
  vi.mocked(navigator.locks.request).mockRestore();
}

function besideName(documentPath: string): string {
  return documentPath.replace(/\.md$/, '-2.md');
}

function resumeHeldPagesOf(pool: ProviderPool, documentPath: string): Promise<ResumedHeldPage> {
  const { promise, resolve } = Promise.withResolvers<ResumedHeldPage>();
  cleanups.push(
    pool.resumeHeldPages({
      freeName: besideName,
      keyStillRemembered: () => true,
      resumed: (page) => {
        if (page.documentPath === documentPath || page.documentPath === besideName(documentPath))
          resolve(page);
      },
    }),
  );
  return promise;
}

async function waitsForHeldPageLock(): Promise<boolean> {
  const { pending = [] } = await navigator.locks.query();
  return pending.some(({ name }) => name?.startsWith('ok-held-page-copy:') === true);
}

describe('a new page typed into before the server has created it', () => {
  test(
    'sends nothing until the create lands, then the typed text reaches the server and another editor once',
    async () => {
      const server = await bootLocal();
      const pool = await openPool(server);
      const documentPath = `untitled-${randomUUID()}.md`;

      pool.holdUntilCreated(documentPath);
      pool.open(documentPath);
      pool.setActive(documentPath);
      const held = heldDocument(pool, documentPath);
      typeKeystrokes(held.getXmlFragment('default'), 'Typed before the page existed');
      expect(pool.documentPathsAwaitingCreate()).toEqual([documentPath]);
      expect(pool.documentPathsUncommitted()).not.toContain(documentPath);

      await createDocument(server.port, documentPath);
      const other = await openSecondEditor(server, documentPath);
      expect(serializeFragment(other.fragment)).toBe('');
      expect(other.ytext.toString()).toBe('');
      expect(pool.peek(documentPath)?.provider.isAttached).toBe(false);

      pool.releaseCreated(documentPath);
      await pollUntil(
        () => other.ytext.toString() === 'Typed before the page existed\n',
        15_000,
        25,
        'the second editor to receive the text typed before the create',
      );
      await pollUntil(
        () => pool.peek(documentPath)?.provider.unsyncedChanges === 0,
        10_000,
        25,
        'the server to acknowledge the held edits',
      );
      expect(other.fragment.toJSON()).toBe('<paragraph>Typed before the page existed</paragraph>');
      assertBridgeInvariant(other.ytext, other.fragment);
      expect(await diskContent(server, documentPath, ['Typed before the page existed'])).toBe(
        'Typed before the page existed\n',
      );
      expect(pool.documentPathsUncommitted()).not.toContain(documentPath);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'typed into only after the create answered, it still saves without the blank paragraph the server seeded',
    async () => {
      const server = await bootLocal();
      const pool = await openPool(server);
      const documentPath = `untitled-${randomUUID()}.md`;
      pool.holdUntilCreated(documentPath);
      pool.open(documentPath);
      pool.setActive(documentPath);
      await createDocument(server.port, documentPath);

      pool.releaseCreated(documentPath);
      typeKeystrokes(
        heldDocument(pool, documentPath).getXmlFragment('default'),
        'Typed after release',
      );

      expect(await diskContent(server, documentPath, ['Typed after release'])).toBe(
        'Typed after release\n',
      );
      const other = await openSecondEditor(server, documentPath);
      await pollUntil(
        () => other.fragment.toJSON() === '<paragraph>Typed after release</paragraph>',
        10_000,
        25,
        'the blank paragraph the server seeded to be gone',
      );
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'moved to a free name when another page took its name, it leaves that page untouched',
    async () => {
      const server = await bootLocal();
      const pool = await openPool(server);
      const stem = `untitled-${randomUUID()}`;
      const taken = `${stem}.md`;
      const free = `${stem}-2.md`;
      await createDocument(server.port, taken, 'Someone else wrote this.\n');

      pool.holdUntilCreated(taken);
      pool.open(taken);
      pool.setActive(taken);
      typeKeystrokes(heldDocument(pool, taken).getXmlFragment('default'), 'Mine');

      const refused = await createPageRequest(server.port, { path: taken });
      expect(refused.status).toBe(409);
      let retargeted = false;
      expect(
        pool.moveAwaitingCreate(taken, free, () => {
          retargeted = true;
        }),
      ).toBe(true);
      expect(retargeted).toBe(true);
      expect(pool.documentPathsAwaitingCreate()).toEqual([free]);
      typeKeystrokes(heldDocument(pool, taken).getXmlFragment('default'), 'and more');
      pool.setActive(free);
      expect(pool.has(taken)).toBe(false);
      expect(pool.documentPathsUncommitted()).toEqual([]);

      await createDocument(server.port, free);
      pool.releaseCreated(free);

      expect(await diskContent(server, free, ['Mine', 'and more'])).toBe('Mine\n\nand more\n');
      const other = await openSecondEditor(server, taken);
      expect(other.ytext.toString()).toBe('Someone else wrote this.\n');
      expect(readFileSync(join(server.contentDir, taken), 'utf-8')).toBe(
        'Someone else wrote this.\n',
      );
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'closing its tab while the create is out keeps the page, and the create still saves what was typed',
    async () => {
      const server = await bootLocal();
      const pool = await openPool(server);
      const documentPath = `untitled-${randomUUID()}.md`;
      pool.holdUntilCreated(documentPath);
      pool.open(documentPath);
      pool.setActive(documentPath);
      typeKeystrokes(
        heldDocument(pool, documentPath).getXmlFragment('default'),
        'Kept after closing',
      );

      pool.close(documentPath);
      expect(pool.has(documentPath)).toBe(true);
      expect(pool.documentPathsAwaitingCreate()).toEqual([documentPath]);

      await createDocument(server.port, documentPath);
      pool.releaseCreated(documentPath);

      expect(await diskContent(server, documentPath, ['Kept after closing'])).toBe(
        'Kept after closing\n',
      );
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'a page refused after its tab was closed is kept as a recovery copy and leaves the pending lists',
    async () => {
      const server = await bootLocal();
      const pool = await openPool(server);
      const documentPath = `untitled-${randomUUID()}.md`;
      pool.holdUntilCreated(documentPath);
      pool.open(documentPath);
      await attachesSettled(pool, documentPath);
      typeKeystrokes(
        heldDocument(pool, documentPath).getXmlFragment('default'),
        'Refused after closing',
      );
      pool.close(documentPath);

      expect(pool.noteCreateRefused(documentPath)).toBe('abandoned');

      expect(pool.has(documentPath)).toBe(false);
      expect(pool.documentPathsAwaitingCreate()).toEqual([]);
      expect(pool.documentPathsUncommitted()).not.toContain(documentPath);
      expect(pool.beginCreateRetry(documentPath)).toBe(false);
      let kept: Awaited<ReturnType<typeof recoveryCopiesOf>> = [];
      await pollUntil(
        async () => {
          kept = await recoveryCopiesOf(documentPath);
          return kept.length > 0;
        },
        10_000,
        25,
        'the refused page to be kept as a recovery copy',
      );
      expect(kept).toEqual([{ markdown: 'Refused after closing\n', reason: 'page-not-created' }]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'held under the name of a page deleted while it was closed, it loads none of that page and a refusal keeps only what was typed',
    async () => {
      const server = await bootLocal();
      const pool = await openPool(server);
      const documentPath = `untitled-${randomUUID()}.md`;
      await createDocument(server.port, documentPath, 'An earlier page under this name.\n');
      pool.open(documentPath);
      pool.setActive(documentPath);
      await pollUntil(() => pool.peek(documentPath)?.hasSynced === true, 10_000, 25);
      pool.close(documentPath);
      expect((await deletePageRequest(server.port, documentPath)).ok).toBe(true);

      expect(pool.holdUntilCreated(documentPath)).toBe(true);
      pool.open(documentPath);
      expect(pool.peek(documentPath)?.lineageEpochRecordAtOpen).not.toBeNull();
      await attachesSettled(pool, documentPath);
      typeKeystrokes(
        heldDocument(pool, documentPath).getXmlFragment('default'),
        'Typed under a reused name',
      );
      pool.close(documentPath);
      expect(pool.noteCreateRefused(documentPath)).toBe('abandoned');

      let kept: Awaited<ReturnType<typeof recoveryCopiesOf>> = [];
      await pollUntil(
        async () => {
          kept = await recoveryCopiesOf(documentPath);
          return kept.length > 0;
        },
        10_000,
        25,
        'the refused page to be kept as a recovery copy',
      );
      expect(kept).toEqual([
        { markdown: 'Typed under a reused name\n', reason: 'page-not-created' },
      ]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'once created, it keeps an on-device copy and leaves the unsaved list like any other page',
    async () => {
      const server = await bootLocal();
      const pool = await openPool(server, {
        backgroundSync: true,
        storageScope: localBrainScope(randomUUID()),
        storageNamespace: `new-page-held:${server.port}`,
      });
      const documentPath = `untitled-${randomUUID()}.md`;
      pool.holdUntilCreated(documentPath);
      pool.open(documentPath);
      pool.setActive(documentPath);
      typeKeystrokes(
        heldDocument(pool, documentPath).getXmlFragment('default'),
        'Typed before the create',
      );

      await createDocument(server.port, documentPath);
      pool.releaseCreated(documentPath);

      expect(await diskContent(server, documentPath, ['Typed before the create'])).toBe(
        'Typed before the create\n',
      );
      await pollUntil(
        () => {
          const entry = pool.peek(documentPath);
          return (
            entry?.kind === 'active' &&
            entry.persistence !== null &&
            !pool.documentPathsUncommitted().includes(documentPath)
          );
        },
        15_000,
        25,
        'the created page to get its on-device copy and leave the unsaved list',
      );
    },
    TEST_TIMEOUT_MS,
  );

  test('leaving the brain while its create is out keeps the typed text as a recovery copy', async () => {
    const server = await bootLocal();
    const pool = await openPool(server);
    const documentPath = `untitled-${randomUUID()}.md`;
    pool.holdUntilCreated(documentPath);
    pool.open(documentPath);
    pool.setActive(documentPath);
    typeKeystrokes(
      heldDocument(pool, documentPath).getXmlFragment('default'),
      'Typed before leaving',
    );

    await pool.prepareForNavigation();

    expect(await recoveryCopiesOf(documentPath)).toEqual([
      { markdown: 'Typed before leaving\n', reason: 'page-not-created' },
    ]);
  });

  test('leaving after it moved to a free name keeps its text once, under the new name', async () => {
    const server = await bootLocal();
    const pool = await openPool(server);
    const stem = `untitled-${randomUUID()}`;
    const taken = `${stem}.md`;
    const free = `${stem}-2.md`;
    pool.holdUntilCreated(taken);
    pool.open(taken);
    pool.setActive(taken);
    typeKeystrokes(heldDocument(pool, taken).getXmlFragment('default'), 'Mine');
    expect(pool.moveAwaitingCreate(taken, free, () => {})).toBe(true);
    expect(pool.has(taken)).toBe(true);

    await pool.prepareForNavigation();

    expect(await recoveryCopiesOf(free)).toEqual([
      { markdown: 'Mine\n', reason: 'page-not-created' },
    ]);
    expect(await recoveryCopiesOf(taken)).toEqual([]);
  });

  test('a page created after a navigation save drops the recovery copy that save kept', async () => {
    const server = await bootLocal();
    const pool = await openPool(server);
    const documentPath = `untitled-${randomUUID()}.md`;
    pool.holdUntilCreated(documentPath);
    pool.open(documentPath);
    pool.setActive(documentPath);
    typeKeystrokes(
      heldDocument(pool, documentPath).getXmlFragment('default'),
      'Kept, then created',
    );
    await pool.prepareForNavigation();
    expect(await recoveryCopiesOf(documentPath)).toHaveLength(1);

    await createDocument(server.port, documentPath);
    pool.releaseCreated(documentPath);

    expect(await diskContent(server, documentPath, ['Kept, then created'])).toBe(
      'Kept, then created\n',
    );
    await pollUntil(
      async () => (await recoveryCopiesOf(documentPath)).length === 0,
      10_000,
      25,
      'the navigation copy to be dropped once the page holds its text',
    );
  });

  test(
    'a page held through a server restart is still created with what was typed',
    async () => {
      let server = await bootLocal();
      const pool = await openPool(server);
      const recovering: string[][] = [];
      cleanups.push(
        pool.onServerRestartRecoveryStart((documentPaths) => recovering.push([...documentPaths])),
      );
      const listed = `listed-${randomUUID()}.md`;
      await createDocument(server.port, listed, 'An existing page.\n');
      pool.open(listed);
      pool.setActive(listed);
      await pollUntil(() => pool.getActive()?.provider.isSynced === true, 10_000, 25);
      pool.setVisiblePaths(new Set([listed]));
      const documentPath = `untitled-${randomUUID()}.md`;
      pool.holdUntilCreated(documentPath);
      pool.open(documentPath);
      pool.setActive(documentPath);
      typeKeystrokes(
        heldDocument(pool, documentPath).getXmlFragment('default'),
        'Typed across a restart',
      );

      server = await server.gracefulRestartOnSamePort();
      cleanups.push(() => server.shutdown());
      await pollUntil(() => recovering.length > 0, 15_000, 25, 'the restart recovery to start');
      await pool.awaitMismatchSettled();
      expect(recovering).toEqual([[]]);
      expect(pool.documentPathsAwaitingCreate()).toEqual([documentPath]);

      await createDocument(server.port, documentPath);
      pool.releaseCreated(documentPath);

      expect(await diskContent(server, documentPath, ['Typed across a restart'])).toBe(
        'Typed across a restart\n',
      );
    },
    TEST_TIMEOUT_MS,
  );

  test('hiding the window while its create is out keeps the typed text as a recovery copy', async () => {
    const server = await bootLocal();
    const pool = await openPool(server);
    const documentPath = `untitled-${randomUUID()}.md`;
    pool.holdUntilCreated(documentPath);
    pool.open(documentPath);
    pool.setActive(documentPath);
    typeKeystrokes(
      heldDocument(pool, documentPath).getXmlFragment('default'),
      'Typed before hiding',
    );

    pool.flushOnHide();

    let kept: Awaited<ReturnType<typeof recoveryCopiesOf>> = [];
    await pollUntil(
      async () => {
        kept = await recoveryCopiesOf(documentPath);
        return kept.length > 0;
      },
      10_000,
      25,
      'the hidden page to be kept as a recovery copy',
    );
    expect(kept).toEqual([{ markdown: 'Typed before hiding\n', reason: 'page-not-created' }]);
  });

  test('saving again keeps one copy of the newest text, and a refusal after that leaves only the final text', async () => {
    const server = await bootLocal();
    const pool = await openPool(server);
    const documentPath = `untitled-${randomUUID()}.md`;
    pool.holdUntilCreated(documentPath);
    pool.open(documentPath);
    pool.setActive(documentPath);
    const fragment = heldDocument(pool, documentPath).getXmlFragment('default');
    typeKeystrokes(fragment, 'First');
    await pool.prepareForNavigation();
    typeKeystrokes(fragment, 'Second');
    await pool.prepareForNavigation();
    expect(await recoveryCopiesOf(documentPath)).toEqual([
      { markdown: 'First\n\nSecond\n', reason: 'page-not-created' },
    ]);

    typeKeystrokes(fragment, 'Third');
    pool.close(documentPath);
    expect(pool.noteCreateRefused(documentPath)).toBe('abandoned');

    await pollUntil(
      async () => {
        const kept = await recoveryCopiesOf(documentPath);
        return kept.length === 1 && kept[0]?.markdown === 'First\n\nSecond\n\nThird\n';
      },
      10_000,
      25,
      'one copy of the final text to remain',
    );
  });

  test('a create that lands while a save is still writing its copy leaves no copy behind', async () => {
    const server = await bootLocal();
    const pool = await openPool(server);
    const documentPath = `untitled-${randomUUID()}.md`;
    pool.holdUntilCreated(documentPath);
    pool.open(documentPath);
    pool.setActive(documentPath);
    typeKeystrokes(
      heldDocument(pool, documentPath).getXmlFragment('default'),
      'Saved as it landed',
    );
    await createDocument(server.port, documentPath);

    copyWrites.held = true;
    const saving = pool.prepareForNavigation();
    await pollUntil(() => copyWrites.waiting.length === 1, 10_000, 5, 'the copy write to start');
    pool.releaseCreated(documentPath);
    copyWrites.held = false;
    releaseCopyWrite();
    await saving;

    expect(await diskContent(server, documentPath, ['Saved as it landed'])).toBe(
      'Saved as it landed\n',
    );
    await pollUntil(
      async () => (await recoveryCopiesOf(documentPath)).length === 0,
      10_000,
      25,
      'no copy of a page that was created to remain',
    );
  });

  test('two saves whose copies finish newest first keep only the newest text', async () => {
    const server = await bootLocal();
    const pool = await openPool(server);
    const documentPath = `untitled-${randomUUID()}.md`;
    pool.holdUntilCreated(documentPath);
    pool.open(documentPath);
    pool.setActive(documentPath);
    const fragment = heldDocument(pool, documentPath).getXmlFragment('default');
    typeKeystrokes(fragment, 'Older');

    copyWrites.held = true;
    const older = pool.prepareForNavigation();
    await pollUntil(
      () => copyWrites.waiting.length === 1,
      10_000,
      5,
      'the first copy write to start',
    );
    typeKeystrokes(fragment, 'Newer');
    const newer = pool.prepareForNavigation();
    let saved = false;
    void Promise.all([older, newer]).then(() => {
      saved = true;
    });
    while (!saved) {
      await new Promise((turn) => setTimeout(turn, 0));
      releaseCopyWrite();
    }

    expect(await recoveryCopiesOf(documentPath)).toEqual([
      { markdown: 'Older\n\nNewer\n', reason: 'page-not-created' },
    ]);
  });

  test('a copy of a new page that fails as it is typed, and again on Try again, still offers Try again, and the next try keeps it', async () => {
    const server = await bootLocal();
    const pool = await openPool(server);
    const documentPath = `untitled-${randomUUID()}.md`;
    pool.holdUntilCreated(documentPath);
    pool.open(documentPath);
    pool.setActive(documentPath);
    copyWrites.failingSaves = 2;
    typeKeystrokes(heldDocument(pool, documentPath).getXmlFragment('default'), 'Hidden twice');

    await pollUntil(
      () => currentRecoveryFailure() !== null,
      10_000,
      5,
      'the failed copy to show as a recovery failure',
    );
    expect(await recoveryCopiesOf(documentPath)).toEqual([]);

    currentRecoveryFailure()?.keepAgain?.();
    await pollUntil(
      () => {
        const failure = currentRecoveryFailure();
        return failure?.retryFailed === true && !failure.retrying;
      },
      10_000,
      5,
      'the second failure to show as failed',
    );
    expect(currentRecoveryFailure()?.keepAgain).toBeTypeOf('function');

    currentRecoveryFailure()?.keepAgain?.();
    await pollUntil(
      () => currentRecoveryFailure() === null,
      10_000,
      5,
      'the kept copy to clear the recovery failure',
    );
    expect(await recoveryCopiesOf(documentPath)).toEqual([
      { markdown: 'Hidden twice\n', reason: 'page-not-created' },
    ]);
  });

  test('a failed copy belongs to its page: after a move, creating the page under its new name clears it', async () => {
    const server = await bootLocal();
    const pool = await openPool(server);
    const stem = `untitled-${randomUUID()}`;
    const taken = `${stem}.md`;
    const free = `${stem}-2.md`;
    pool.holdUntilCreated(taken);
    pool.open(taken);
    pool.setActive(taken);
    copyWrites.failingSaves = 1;
    typeKeystrokes(heldDocument(pool, taken).getXmlFragment('default'), 'Moved after a failure');
    await pollUntil(
      () => currentRecoveryFailure() !== null,
      10_000,
      5,
      'the failed copy to show as a recovery failure',
    );

    copyWrites.held = true;
    expect(pool.moveAwaitingCreate(taken, free, () => {})).toBe(true);
    await createDocument(server.port, free);
    expect(currentRecoveryFailure()).not.toBeNull();
    pool.releaseCreated(free);

    expect(currentRecoveryFailure()).toBeNull();
  });

  test('a window that cannot take its lock still keeps the copy of a new page', async () => {
    const server = await bootLocal();
    const pool = await openPool(server);
    const documentPath = `untitled-${randomUUID()}.md`;
    pool.holdUntilCreated(documentPath);
    pool.open(documentPath);
    pool.setActive(documentPath);
    typeKeystrokes(
      heldDocument(pool, documentPath).getXmlFragment('default'),
      'Kept without a lock',
    );
    vi.spyOn(navigator.locks, 'request').mockImplementation(() =>
      Promise.reject(new DOMException('No locks here', 'SecurityError')),
    );

    await pool.prepareForNavigation();

    expect(await recoveryCopiesOf(documentPath)).toEqual([
      { markdown: 'Kept without a lock\n', reason: 'page-not-created' },
    ]);
  });

  test('a window that cannot read which pages are held still offers every recovery copy', async () => {
    const server = await bootLocal();
    vi.spyOn(navigator.locks, 'query').mockImplementation(() =>
      Promise.reject(new DOMException('No locks here', 'InvalidStateError')),
    );
    const [marker] = await offeredAfterMarker();
    offered.copies.length = 0;

    await openPool(server);

    await pollUntil(
      () => offered.copies.some(({ id }) => id === marker),
      10_000,
      25,
      'the window to offer the copies it read',
    );
    expect(offered.copies.map(({ id }) => id)).toContain(marker);
  });

  test('a copy written while another window is reading is not offered there', async () => {
    const server = await bootLocal();
    const holding = await openPool(server);
    const documentPath = `untitled-${randomUUID()}.md`;
    holding.holdUntilCreated(documentPath);
    holding.open(documentPath);
    holding.setActive(documentPath);
    typeKeystrokes(
      heldDocument(holding, documentPath).getXmlFragment('default'),
      'Written mid-read',
    );
    const [marker] = await offeredAfterMarker();
    offered.copies.length = 0;
    copyWrites.beforeRead = async () => {
      await holding.prepareForNavigation();
    };

    await openPool(server);

    await pollUntil(
      () => offered.copies.some(({ id }) => id === marker),
      10_000,
      25,
      'the other window to offer the copies it read',
    );
    expect(await recoveryCopiesOf(documentPath)).toHaveLength(1);
    expect(offered.copies.map(({ documentPath: name }) => name)).not.toContain(documentPath);
  });

  test('a page created while its copy is still being written keeps it hidden until the copy is gone', async () => {
    const server = await bootLocal();
    const pool = await openPool(server);
    const documentPath = `untitled-${randomUUID()}.md`;
    pool.holdUntilCreated(documentPath);
    pool.open(documentPath);
    pool.setActive(documentPath);
    typeKeystrokes(
      heldDocument(pool, documentPath).getXmlFragment('default'),
      'Written as it landed',
    );
    await createDocument(server.port, documentPath);
    copyWrites.held = true;
    const saving = pool.prepareForNavigation();
    await pollUntil(() => copyWrites.waiting.length === 1, 10_000, 5, 'the copy write to start');

    pool.releaseCreated(documentPath);
    await new Promise((turn) => setTimeout(turn, 50));
    expect(await heldPageCopyLocks()).toHaveLength(1);

    copyWrites.held = false;
    releaseCopyWrite();
    await saving;
    await pollUntil(
      async () => (await heldPageCopyLocks()).length === 0,
      10_000,
      25,
      'the page to let go of its lock',
    );
    expect(await recoveryCopiesOf(documentPath)).toEqual([]);
  });

  test("a new page under a reused name with the same text does not take over the earlier page's copy", async () => {
    const server = await bootLocal();
    const pool = await openPool(server);
    const documentPath = `untitled-${randomUUID()}.md`;
    pool.holdUntilCreated(documentPath);
    pool.open(documentPath);
    pool.setActive(documentPath);
    typeKeystrokes(heldDocument(pool, documentPath).getXmlFragment('default'), 'Same text');
    await pool.prepareForNavigation();
    pool.close(documentPath);
    expect(pool.noteCreateRefused(documentPath)).toBe('abandoned');
    await pollUntil(
      async () => (await heldPageCopyLocks()).length === 0,
      10_000,
      25,
      'the refused page to let go of its lock',
    );
    expect(await recoveryCopiesOf(documentPath)).toEqual([
      { markdown: 'Same text\n', reason: 'page-not-created' },
    ]);

    expect(pool.holdUntilCreated(documentPath)).toBe(true);
    pool.open(documentPath);
    pool.setActive(documentPath);
    typeKeystrokes(heldDocument(pool, documentPath).getXmlFragment('default'), 'Same text');
    await pool.prepareForNavigation();
    await createDocument(server.port, documentPath);
    pool.releaseCreated(documentPath);

    await pollUntil(
      async () => (await heldPageCopyLocks()).length === 0,
      10_000,
      25,
      'the created page to let go of its lock',
    );
    expect(await recoveryCopiesOf(documentPath)).toEqual([
      { markdown: 'Same text\n', reason: 'page-not-created' },
    ]);
  });

  test('a copy whose removal fails once its created page is saved is reported, and a later try removes it and lets go of its lock', async () => {
    const server = await bootLocal();
    const pool = await openPool(server);
    const documentPath = `untitled-${randomUUID()}.md`;
    pool.holdUntilCreated(documentPath);
    pool.open(documentPath);
    pool.setActive(documentPath);
    typeKeystrokes(heldDocument(pool, documentPath).getXmlFragment('default'), 'Left behind');
    await pool.prepareForNavigation();
    const warnings = vi.spyOn(console, 'warn');
    const reported = () =>
      warnings.mock.calls.some(([line]) =>
        String(line).includes('ok-pool-held-page-copy-left-behind'),
      );
    copyWrites.failsRemoval = async () => !reported();

    await createDocument(server.port, documentPath);
    pool.releaseCreated(documentPath);

    await pollUntil(reported, 10_000, 25, 'the copy left behind to be reported');
    await pollUntil(
      async () =>
        (await recoveryCopiesOf(documentPath)).length === 0 &&
        (await heldPageCopyLocks()).length === 0,
      10_000,
      25,
      'a later try to remove the copy and let go of its lock',
    );
    expect(await recoveryCopiesOf(documentPath)).toEqual([]);
    expect(await heldPageCopyLocks()).toEqual([]);
  });

  test('a superseded copy whose removal fails is still dropped once the page is created', async () => {
    const server = await bootLocal();
    const pool = await openPool(server);
    const documentPath = `untitled-${randomUUID()}.md`;
    pool.holdUntilCreated(documentPath);
    pool.open(documentPath);
    pool.setActive(documentPath);
    const fragment = heldDocument(pool, documentPath).getXmlFragment('default');
    typeKeystrokes(fragment, 'First');
    await pool.prepareForNavigation();
    copyWrites.failingRemovals = 1;
    typeKeystrokes(fragment, 'Second');
    await pool.prepareForNavigation();
    expect(await recoveryCopiesOf(documentPath)).toHaveLength(2);

    await createDocument(server.port, documentPath);
    pool.releaseCreated(documentPath);

    await pollUntil(
      async () => (await recoveryCopiesOf(documentPath)).length === 0,
      10_000,
      25,
      'every copy of the created page to be dropped',
    );
  });

  test('a copy kept while its page waits in one window is neither offered nor taken by another until that window is gone, which then creates it again', async () => {
    const server = await bootLocal();
    const holding = await openPool(server);
    const documentPath = `untitled-${randomUUID()}.md`;
    holding.holdUntilCreated(documentPath);
    holding.open(documentPath);
    holding.setActive(documentPath);
    typeKeystrokes(heldDocument(holding, documentPath).getXmlFragment('default'), 'Held elsewhere');
    holding.flushOnHide();
    await pollUntil(
      async () => (await recoveryCopiesOf(documentPath)).length === 1,
      10_000,
      25,
      'the hidden page to be kept as a recovery copy',
    );

    const [whileHeld] = await offeredAfterMarker();
    offered.copies.length = 0;
    await openPool(server);
    await pollUntil(
      () => offered.copies.some(({ id }) => id === whileHeld),
      10_000,
      25,
      'the other window to offer the copies it read',
    );
    expect(offered.copies.map(({ documentPath: name }) => name)).not.toContain(documentPath);

    const waiting = await openPool(server);
    let taken: ResumedHeldPage | null = null;
    void resumeHeldPagesOf(waiting, documentPath).then((page) => {
      taken = page;
    });
    await pollUntil(waitsForHeldPageLock, 10_000, 25, 'the other window to wait for the page');
    expect(taken).toBeNull();
    expect(waiting.documentPathsAwaitingCreate()).toEqual([]);

    holding.dispose();

    await pollUntil(() => taken !== null, 10_000, 25, 'the waiting window to take the page over');
    expect(taken).toEqual({ documentPath, createKey: { kind: 'new' } });
    expect(
      serializeFragment(heldDocument(waiting, documentPath).getXmlFragment('default')).trim(),
    ).toBe('Held elsewhere');
    expect(offered.copies.map(({ documentPath: name }) => name)).not.toContain(documentPath);
  });

  test('closing the brain while a create is out keeps the text once, as a page that was not created', async () => {
    const server = await bootLocal();
    const pool = await openPool(server);
    const stem = `untitled-${randomUUID()}`;
    const taken = `${stem}.md`;
    const free = `${stem}-2.md`;
    pool.holdUntilCreated(taken);
    pool.open(taken);
    pool.setActive(taken);
    typeKeystrokes(heldDocument(pool, taken).getXmlFragment('default'), 'Kept as the brain closed');
    expect(pool.moveAwaitingCreate(taken, free, () => {})).toBe(true);
    expect(pool.has(taken)).toBe(true);

    pool.dispose();

    let kept: Awaited<ReturnType<typeof recoveryCopiesOf>> = [];
    await pollUntil(
      async () => {
        kept = await recoveryCopiesOf(free);
        return kept.length > 0;
      },
      10_000,
      25,
      'the page to be kept as a recovery copy',
    );
    expect(kept).toEqual([{ markdown: 'Kept as the brain closed\n', reason: 'page-not-created' }]);
    expect(await recoveryCopiesOf(taken)).toEqual([]);
  });

  test('keeping work refused by an account change keeps a held page once, as a page that was not created', async () => {
    const server = await bootLocal();
    const pool = await openPool(server);
    const documentPath = `untitled-${randomUUID()}.md`;
    pool.holdUntilCreated(documentPath);
    pool.open(documentPath);
    pool.setActive(documentPath);
    typeKeystrokes(
      heldDocument(pool, documentPath).getXmlFragment('default'),
      'Kept for another account',
    );

    await pool.keepRefusedEdits();

    expect(await recoveryCopiesOf(documentPath)).toEqual([
      { markdown: 'Kept for another account\n', reason: 'page-not-created' },
    ]);
    expect(pool.documentPathsAwaitingCreate()).toEqual([documentPath]);
  });

  test('a page waiting for its create is not evicted to make room for other pages', async () => {
    const server = await bootLocal();
    const pool = await openPool(server);
    const documentPath = `untitled-${randomUUID()}.md`;
    pool.holdUntilCreated(documentPath);
    pool.open(documentPath);

    const others = ['a', 'b', 'c', 'd'].map((name) => `${name}-${randomUUID()}`);
    for (const other of others) {
      pool.open(other);
      pool.setActive(other);
    }

    expect(pool.has(others[0] ?? '')).toBe(false);
    expect(pool.has(documentPath)).toBe(true);
  });

  test('a refused page whose tab is open stays held, and only one retry can start', async () => {
    const server = await bootLocal();
    const pool = await openPool(server);
    const documentPath = `untitled-${randomUUID()}.md`;
    pool.holdUntilCreated(documentPath);
    pool.open(documentPath);

    expect(pool.noteCreateRefused(documentPath)).toBe('kept');

    expect(pool.documentPathsAwaitingCreate()).toEqual([documentPath]);
    expect(pool.beginCreateRetry(documentPath)).toBe(true);
    expect(pool.beginCreateRetry(documentPath)).toBe(false);
  });

  test('a name a page is already open under cannot be held for a new page', async () => {
    const server = await bootLocal();
    const pool = await openPool(server);
    const documentPath = `untitled-${randomUUID()}.md`;
    pool.open(documentPath);

    expect(pool.holdUntilCreated(documentPath)).toBe(false);
    expect(pool.documentPathsAwaitingCreate()).toEqual([]);
  });
  test(
    'a window that crashes while its create is out leaves what was typed on this device, and the next window creates the page with it once, under the same key',
    async () => {
      const server = await bootLocal();
      const crashed = await openPoolThatCrashes(server);
      const documentPath = `untitled-${randomUUID()}.md`;
      const key = randomUUID();
      crashed.holdUntilCreated(documentPath);
      crashed.open(documentPath);
      crashed.setActive(documentPath);
      crashed.noteCreateKey(documentPath, key);
      const landed = await createPageRequest(server.port, {
        path: documentPath,
        idempotencyKey: key,
      });
      expect(landed.status).toBe(201);
      typeKeystrokes(
        heldDocument(crashed, documentPath).getXmlFragment('default'),
        'Typed before the crash',
      );
      await pollUntil(
        async () => (await resumableCopiesOf(documentPath)).length === 1,
        10_000,
        25,
        'the typed text to be kept on this device with no hide, leave or close',
      );
      const [saved] = await resumableCopiesOf(documentPath);
      const firstSentAt = saved?.resume?.keyFirstSentAt;
      expect(firstSentAt).toBeGreaterThan(0);
      crash();

      const next = await openPool(server);
      const resumed = await resumeHeldPagesOf(next, documentPath);

      expect(resumed).toEqual({
        documentPath,
        createKey: { kind: 'resumed', idempotencyKey: key, firstSentAt },
      });
      expect(next.documentPathsAwaitingCreate()).toEqual([documentPath]);
      expect(offered.copies.map(({ documentPath: name }) => name)).not.toContain(documentPath);
      const resent = await createPageRequest(server.port, {
        path: documentPath,
        idempotencyKey: key,
      });
      expect(resent.status).toBe(201);
      expect(await createdPath(resent)).toBe(documentPath);
      const other = await openSecondEditor(server, documentPath);
      next.releaseCreated(documentPath);
      await pollUntil(
        () => other.ytext.toString() === 'Typed before the crash\n',
        15_000,
        25,
        'the other editor to receive the text kept through the crash',
      );
      expect(await diskContent(server, documentPath, ['Typed before the crash'])).toBe(
        'Typed before the crash\n',
      );
      assertBridgeInvariant(other.ytext, other.fragment);
      await pollUntil(
        async () =>
          (await recoveryCopiesOf(documentPath)).length === 0 &&
          (await heldPageCopyLocks()).length === 0,
        10_000,
        25,
        'the kept copy to be dropped once the created page is saved',
      );
      expect(other.ytext.toString()).toBe('Typed before the crash\n');
    },
    TEST_TIMEOUT_MS,
  );

  test.each(['the key expired', 'the name is held here'])(
    'a sent create offers the draft after a crash without sending again when %s',
    async (reason) => {
      const server = await bootLocal();
      const crashed = await openPoolThatCrashes(server);
      const documentPath = `untitled-${randomUUID()}.md`;
      crashed.holdUntilCreated(documentPath);
      crashed.open(documentPath);
      crashed.noteCreateKey(documentPath, randomUUID());
      typeKeystrokes(heldDocument(crashed, documentPath).getXmlFragment('default'), 'Old key');
      await pollUntil(
        async () => (await resumableCopiesOf(documentPath)).length === 1,
        10_000,
        25,
        'the typed text to be kept on this device',
      );
      crash();

      const next = await openPool(server);
      if (reason === 'the name is held here') {
        next.holdUntilCreated(documentPath);
        next.open(documentPath);
        typeKeystrokes(
          heldDocument(next, documentPath).getXmlFragment('default'),
          'Typed here first',
        );
      }
      const resumed = vi.fn();
      cleanups.push(
        next.resumeHeldPages({
          freeName: besideName,
          keyStillRemembered: () => reason !== 'the key expired',
          resumed,
        }),
      );
      await pollUntil(
        () => offered.copies.some((copy) => copy.documentPath === documentPath),
        10_000,
        25,
        'the original text to be offered for recovery',
      );
      expect(resumed).not.toHaveBeenCalled();
      expect(await recoveryCopiesOf(documentPath)).toContainEqual({
        markdown: 'Old key\n',
        reason: 'page-not-created',
      });
      if (reason === 'the name is held here')
        expect(
          serializeFragment(heldDocument(next, documentPath).getXmlFragment('default')).trim(),
        ).toBe('Typed here first');
      else expect(next.documentPathsAwaitingCreate()).toEqual([]);
    },
  );

  test('an unsent page restored after a crash takes a free name when the original is held here', async () => {
    const server = await bootLocal();
    const crashed = await openPoolThatCrashes(server);
    const documentPath = `untitled-${randomUUID()}.md`;
    crashed.holdUntilCreated(documentPath);
    crashed.open(documentPath);
    typeKeystrokes(
      heldDocument(crashed, documentPath).getXmlFragment('default'),
      'Restored beside',
    );
    await pollUntil(
      async () => (await resumableCopiesOf(documentPath)).length === 1,
      10_000,
      25,
      'the typed text to be kept on this device',
    );
    crash();
    const next = await openPool(server);
    next.holdUntilCreated(documentPath);
    next.open(documentPath);
    typeKeystrokes(heldDocument(next, documentPath).getXmlFragment('default'), 'Typed here first');

    expect(await resumeHeldPagesOf(next, documentPath)).toEqual({
      documentPath: besideName(documentPath),
      createKey: { kind: 'new' },
    });
    expect(
      serializeFragment(
        heldDocument(next, besideName(documentPath)).getXmlFragment('default'),
      ).trim(),
    ).toBe('Restored beside');
    expect(
      serializeFragment(heldDocument(next, documentPath).getXmlFragment('default')).trim(),
    ).toBe('Typed here first');
  });

  test('a window that cannot take the lock of a crashed page offers its text instead', async () => {
    const server = await bootLocal();
    const crashed = await openPoolThatCrashes(server);
    const documentPath = `untitled-${randomUUID()}.md`;
    crashed.holdUntilCreated(documentPath);
    crashed.open(documentPath);
    typeKeystrokes(heldDocument(crashed, documentPath).getXmlFragment('default'), 'No lock here');
    await pollUntil(
      async () => (await resumableCopiesOf(documentPath)).length === 1,
      10_000,
      25,
      'the typed text to be kept on this device',
    );
    crash();
    const next = await openPool(server);
    offered.copies.length = 0;
    vi.spyOn(navigator.locks, 'request').mockImplementation(() =>
      Promise.reject(new DOMException('No locks here', 'SecurityError')),
    );

    let resumed = false;
    cleanups.push(
      next.resumeHeldPages({
        freeName: (name) => name,
        keyStillRemembered: () => true,
        resumed: () => {
          resumed = true;
        },
      }),
    );

    await pollUntil(
      () => offered.copies.some(({ documentPath: name }) => name === documentPath),
      10_000,
      25,
      'the text to be offered as a recovery copy',
    );
    expect(resumed).toBe(false);
  });

  test('a page refused before the crash is offered as a recovery copy, not created again', async () => {
    const server = await bootLocal();
    const crashed = await openPoolThatCrashes(server);
    const documentPath = `untitled-${randomUUID()}.md`;
    crashed.holdUntilCreated(documentPath);
    crashed.open(documentPath);
    crashed.setActive(documentPath);
    typeKeystrokes(
      heldDocument(crashed, documentPath).getXmlFragment('default'),
      'Refused then lost',
    );
    expect(crashed.noteCreateRefused(documentPath)).toBe('kept');
    await pollUntil(
      async () =>
        (await readRecoveredEdits(RECOVERY_SCOPE)).some(
          (edit) => edit.documentPath === documentPath && edit.resume === undefined,
        ),
      10_000,
      25,
      'the refused page to be kept without a create to resume',
    );
    crash();

    offered.copies.length = 0;
    const next = await openPool(server);
    let resumed = false;
    next.resumeHeldPages({
      freeName: (name) => name,
      keyStillRemembered: () => true,
      resumed: () => {
        resumed = true;
      },
    });
    await pollUntil(
      () => offered.copies.some(({ documentPath: name }) => name === documentPath),
      10_000,
      25,
      'the refused page to be offered as a recovery copy',
    );
    expect(resumed).toBe(false);
    expect(next.documentPathsAwaitingCreate()).toEqual([]);
  });
});
