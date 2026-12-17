import { setImmediate } from 'node:timers/promises';
import { DEFAULT_DIRECTORY_SORT } from '@inkeep/openknowledge-core/namespace/order';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { fileEntryToTreePath } from './file-tree-adapter';
import { FileTreeListingController } from './file-tree-listing-controller';
import type { DirectoryListingSource, DirectoryPageResult } from './file-tree-listing-source';
import { STALE_REFRESH_PRESERVE_WINDOW_MS } from './file-tree-merge';
import type { DocumentEntry, FileEntry, FolderEntry } from './file-tree-utils';

const startedAt = Date.parse('2026-05-21T00:00:00Z');

function document(path: string): DocumentEntry {
  return { kind: 'document', documentPath: path, docExt: '.md', size: 0, modified: '' };
}

function page(
  entries: FileEntry[],
  revision: number,
  nextCursor: string | null = null,
): DirectoryPageResult {
  return {
    kind: 'page',
    page: { entries, nextCursor, revision: String(revision) },
  };
}

type RevisionsResult = Awaited<ReturnType<DirectoryListingSource['readRevisions']>>;

function startListing({ holdRevisionReads = false, pageSize = 200 } = {}) {
  vi.useFakeTimers({ toFake: ['Date'], now: startedAt });
  onTestFinished(() => {
    vi.useRealTimers();
  });

  const pending: {
    path: string;
    cursor: string | undefined;
    resolve: (result: DirectoryPageResult) => void;
  }[] = [];
  const pendingRevisionReads: {
    paths: readonly string[];
    resolve: (result: RevisionsResult) => void;
  }[] = [];
  const controller = new FileTreeListingController({
    source: {
      listPage: ({ path, cursor, signal }) => {
        const { promise, resolve } = Promise.withResolvers<DirectoryPageResult>();
        const abort = () => resolve({ kind: 'stale' });
        signal.addEventListener('abort', abort, { once: true });
        pending.push({ path, cursor, resolve });
        return promise.finally(() => signal.removeEventListener('abort', abort));
      },
      readRevisions: async (paths) => {
        if (!holdRevisionReads) return { kind: 'unsupported' };
        const { promise, resolve } = Promise.withResolvers<RevisionsResult>();
        pendingRevisionReads.push({ paths, resolve });
        return promise;
      },
    },
    pageSize,
    retainedEntryBudget: 100,
    isRelaunchInFlight: () => false,
  });
  onTestFinished(async () => {
    controller.dispose();
    await setImmediate();
  });
  controller.configure({
    visibility: { showHiddenFiles: false },
    sort: DEFAULT_DIRECTORY_SORT,
    messages: {
      fallbackErrorTitle: 'Failed to load documents',
      couldNotReachServerTitle: 'Could not reach server',
    },
  });
  controller.start();

  return {
    controller,
    paths: () => controller.getSnapshot().entries.map(fileEntryToTreePath).sort(),
    async takeRequest(path: string, cursor?: string) {
      await setImmediate();
      const request = pending.shift();
      if (request === undefined)
        throw new Error(`Expected a listing request for ${path || 'root'}`);
      expect(request.path).toBe(path);
      expect(request.cursor).toBe(cursor);
      return async (result: DirectoryPageResult) => {
        request.resolve(result);
        await setImmediate();
      };
    },
    async takeRevisionRead() {
      await setImmediate();
      const read = pendingRevisionReads.shift();
      if (read === undefined) throw new Error('Expected a revision read');
      return {
        paths: [...read.paths].sort(),
        reply: async (revisions: ReadonlyMap<string, string | null>) => {
          read.resolve({ kind: 'revisions', revisions });
          await setImmediate();
        },
      };
    },
  };
}

describe('FileTreeListingController after a folder write', () => {
  test('a late source listing cannot move an item back from its newly listed destination', async () => {
    const { controller, paths, takeRequest } = startListing();
    const folder = (path: string): FolderEntry => ({
      kind: 'folder',
      path,
      entryKey: `folder:${path}`,
      size: 0,
      modified: '',
    });
    const root = await takeRequest('');
    await root(page([folder('source'), folder('destination')], 1));
    controller.observeExpandedFolderPaths(['source/', 'destination/']);
    const source = await takeRequest('source');
    const destination = await takeRequest('destination');
    const original = folder('source/child');
    await destination(page([{ ...original, path: 'destination/child' }], 1));
    await source(page([original], 1));
    expect(paths()).toEqual(['destination/', 'destination/child/', 'source/']);
    const current = await takeRequest('source');
    await current(page([document('source/other.md')], 2));
    expect(paths()).toEqual(['destination/', 'destination/child/', 'source/', 'source/other.md']);
  });

  test('a late cursor page cannot reclaim a child already listed at its destination', async () => {
    const { controller, paths, takeRequest } = startListing({ pageSize: 1 });
    const folder = (path: string): FolderEntry => ({
      kind: 'folder',
      path,
      entryKey: `folder:${path}`,
      size: 0,
      modified: '',
    });
    const root = await takeRequest('');
    await root(page([folder('source'), folder('destination')], 1));
    controller.observeExpandedFolderPaths(['source/']);
    const first = await takeRequest('source');
    await first(page([document('source/a.md')], 1, 'more'));
    controller.loadMore('source/');
    const more = await takeRequest('source', 'more');
    controller.observeExpandedFolderPaths(['source/', 'destination/']);
    const destination = await takeRequest('destination');
    const original = folder('source/child');
    await destination(page([{ ...original, path: 'destination/child' }], 1));
    await more(page([original], 1));
    expect(paths()).toEqual(['destination/', 'destination/child/', 'source/', 'source/a.md']);
    const refreshed = await takeRequest('source');
    await refreshed(page([document('source/a.md')], 2));
    expect(controller.getSnapshot().directoriesWithMore.size).toBe(0);
  });

  test('reads an expanded empty folder when a refreshed parent reports its first child', async () => {
    const { controller, paths, takeRequest, takeRevisionRead } = startListing({
      holdRevisionReads: true,
    });
    const folder: FolderEntry = {
      kind: 'folder',
      path: 'Photos',
      entryKey: 'folder:photos',
      size: 0,
      modified: '',
      hasChildren: false,
    };
    const replyToInitialRoot = await takeRequest('');
    await replyToInitialRoot(page([folder], 1));
    controller.observeExpandedFolderPaths(['Photos/']);
    expect(paths()).toEqual(['Photos/']);

    controller.handleFilesChanged(undefined);
    const revisions = await takeRevisionRead();
    expect(revisions.paths).toEqual(['']);
    await revisions.reply(new Map([['', '2']]));
    const replyToRefreshedRoot = await takeRequest('');
    await replyToRefreshedRoot(page([{ ...folder, hasChildren: true }], 2));

    const replyToFirstChildRead = await takeRequest('Photos');
    await replyToFirstChildRead(page([document('Photos/Spring.md')], 1));
    expect(paths()).toEqual(['Photos/', 'Photos/Spring.md']);
  });

  test.each([
    { parentFirst: false, order: 'comes back missing' },
    {
      parentFirst: true,
      order: 'follows a pre-ack parent update',
    },
  ])(
    'keeps a renamed folder when an earlier destination lookup $order until a fresh lookup settles it',
    async ({ parentFirst }) => {
      const { controller, paths, takeRequest } = startListing();
      const welcome = document('Welcome.md');
      const orchard: FolderEntry = {
        kind: 'folder',
        path: 'Orchard',
        entryKey: 'folder:orchard',
        size: 0,
        modified: '',
        hasChildren: false,
      };
      const meadow = { ...orchard, path: 'Meadow' };
      const replyToInitialRoot = await takeRequest('');
      await replyToInitialRoot(page([orchard, welcome], 2));
      expect(paths()).toEqual(['Orchard/', 'Welcome.md']);

      controller.observeExpandedFolderPaths(['Orchard/']);
      controller.observeExpandedFolderPaths(['Meadow/']);
      const replyToPreMoveLookup = await takeRequest('Meadow');
      expect(controller.getSnapshot().loadingDirectories).toContain('Meadow/');

      vi.setSystemTime(startedAt + 1);
      if (parentFirst) {
        controller.handleFilesChanged(['']);
      } else {
        controller.setEntries([meadow, welcome]);
        expect(paths()).toEqual(['Meadow/', 'Welcome.md']);
      }
      const replyToPostMoveRoot = await takeRequest('');
      const confirmedMeadow = { ...meadow, modified: new Date().toISOString() };
      await replyToPostMoveRoot(page([confirmedMeadow, welcome], 3));
      expect(controller.getSnapshot().entries).toContainEqual(confirmedMeadow);
      expect(paths()).toEqual(['Meadow/', 'Welcome.md']);

      if (parentFirst) controller.setEntries([confirmedMeadow, welcome]);

      await replyToPreMoveLookup({ kind: 'missing' });

      expect(paths()).toEqual(['Meadow/', 'Welcome.md']);

      const replyToFreshLookup = await takeRequest('Meadow');
      await replyToFreshLookup({ kind: 'missing' });

      expect(paths()).toEqual(['Welcome.md']);
    },
  );

  test('keeps a renamed folder when a reconnect probe sent before the move reports it absent, until a later probe does', async () => {
    const { controller, paths, takeRequest, takeRevisionRead } = startListing({
      holdRevisionReads: true,
    });
    const welcome = document('Welcome.md');
    const orchard: FolderEntry = {
      kind: 'folder',
      path: 'Orchard',
      entryKey: 'folder:orchard',
      size: 0,
      modified: '',
      hasChildren: false,
    };
    const replyToInitialRoot = await takeRequest('');
    await replyToInitialRoot(page([orchard, welcome], 2));

    controller.observeExpandedFolderPaths(['Orchard/']);
    controller.observeExpandedFolderPaths(['Meadow/']);
    const replyToPreMoveLookup = await takeRequest('Meadow');

    controller.handleFilesChanged(undefined);
    const preMoveProbe = await takeRevisionRead();
    expect(preMoveProbe.paths).toEqual(['', 'Meadow']);

    vi.setSystemTime(startedAt + 1);
    controller.handleFilesChanged(['']);
    const replyToPostMoveRoot = await takeRequest('');
    const meadow: FolderEntry = {
      ...orchard,
      path: 'Meadow',
      hasChildren: true,
      modified: new Date().toISOString(),
    };
    await replyToPostMoveRoot(page([meadow, welcome], 3));
    controller.setEntries([meadow, welcome]);

    await replyToPreMoveLookup({ kind: 'missing' });
    const replyToFreshLookup = await takeRequest('Meadow');
    await replyToFreshLookup(page([document('Meadow/Seed.md')], 4));
    expect(paths()).toEqual(['Meadow/', 'Meadow/Seed.md', 'Welcome.md']);

    await preMoveProbe.reply(
      new Map([
        ['', 2],
        ['Meadow', null],
      ]),
    );

    expect(paths()).toEqual(['Meadow/', 'Meadow/Seed.md', 'Welcome.md']);

    const replyToRootRefresh = await takeRequest('');
    await replyToRootRefresh(page([meadow, welcome], 3));
    const replyToMeadowReread = await takeRequest('Meadow');
    await replyToMeadowReread(page([document('Meadow/Seed.md'), document('Meadow/Sprout.md')], 5));
    expect(paths()).toEqual(['Meadow/', 'Meadow/Seed.md', 'Meadow/Sprout.md', 'Welcome.md']);

    controller.handleFilesChanged(undefined);
    const laterProbe = await takeRevisionRead();
    expect(laterProbe.paths).toEqual(['', 'Meadow']);
    await laterProbe.reply(
      new Map([
        ['', 5],
        ['Meadow', null],
      ]),
    );

    expect(paths()).toEqual(['Welcome.md']);
  });

  test('keeps a newly named folder when an earlier parent listing arrives after the watcher lag window', async () => {
    const { controller, paths, takeRequest } = startListing();
    const welcome = document('Welcome.md');
    const replyToInitialRoot = await takeRequest('');
    await replyToInitialRoot(page([welcome], 1));
    expect(paths()).toEqual(['Welcome.md']);

    const preCreatePage = page([document('Peer-note.md'), welcome], 2);
    controller.handleFilesChanged(['']);
    const replyToPreCreateListing = await takeRequest('');

    const confirmedAt = startedAt + 1;
    vi.setSystemTime(confirmedAt);
    const orchard: FolderEntry = { kind: 'folder', path: 'Orchard', size: 0, modified: '' };
    controller.setEntries((entries) => {
      controller.recordOptimisticAdd(orchard);
      return [...entries, orchard];
    });
    expect(paths()).toEqual(['Orchard/', 'Welcome.md']);

    vi.setSystemTime(confirmedAt + STALE_REFRESH_PRESERVE_WINDOW_MS + 100);
    await replyToPreCreateListing(preCreatePage);

    expect(paths()).toEqual(['Orchard/', 'Peer-note.md', 'Welcome.md']);
  });

  test('a fresh parent listing settles a newly named folder that an earlier listing omitted because it was deleted', async () => {
    const { controller, paths, takeRequest } = startListing();
    const welcome = document('Welcome.md');
    const peerNote = document('Peer-note.md');
    const replyToInitialRoot = await takeRequest('');
    await replyToInitialRoot(page([welcome], 1));

    controller.handleFilesChanged(['']);
    const replyToEarlierListing = await takeRequest('');

    const orchard: FolderEntry = { kind: 'folder', path: 'Orchard', size: 0, modified: '' };
    controller.setEntries((entries) => {
      controller.recordOptimisticAdd(orchard);
      return [...entries, orchard];
    });
    expect(paths()).toEqual(['Orchard/', 'Welcome.md']);

    vi.setSystemTime(startedAt + STALE_REFRESH_PRESERVE_WINDOW_MS + 1);
    await replyToEarlierListing(page([peerNote, welcome], 3));
    expect(paths()).toEqual(['Orchard/', 'Peer-note.md', 'Welcome.md']);

    const replyToFreshListing = await takeRequest('');
    await replyToFreshListing(page([peerNote, welcome], 3));

    expect(paths()).toEqual(['Peer-note.md', 'Welcome.md']);
  });

  test('reads the parent afresh after a reconnect at the same revision when the read that would settle an omitted folder failed', async () => {
    const { controller, paths, takeRequest, takeRevisionRead } = startListing({
      holdRevisionReads: true,
    });
    const welcome = document('Welcome.md');
    const peerNote = document('Peer-note.md');
    const replyToInitialRoot = await takeRequest('');
    await replyToInitialRoot(page([welcome], 1));

    controller.handleFilesChanged(['']);
    const replyToEarlierListing = await takeRequest('');

    const orchard: FolderEntry = { kind: 'folder', path: 'Orchard', size: 0, modified: '' };
    controller.setEntries((entries) => {
      controller.recordOptimisticAdd(orchard);
      return [...entries, orchard];
    });

    vi.setSystemTime(startedAt + STALE_REFRESH_PRESERVE_WINDOW_MS + 1);
    await replyToEarlierListing(page([peerNote, welcome], 3));
    expect(paths()).toEqual(['Orchard/', 'Peer-note.md', 'Welcome.md']);

    const replyToFollowUpListing = await takeRequest('');
    await replyToFollowUpListing({
      kind: 'network-error',
      cause: new TypeError('Failed to fetch'),
    });
    expect(paths()).toEqual(['Orchard/', 'Peer-note.md', 'Welcome.md']);

    controller.handleFilesChanged(undefined);
    const reconnectProbe = await takeRevisionRead();
    expect(reconnectProbe.paths).toEqual(['']);
    await reconnectProbe.reply(new Map([['', 3]]));

    const replyToFreshListing = await takeRequest('');
    await replyToFreshListing(page([peerNote, welcome], 3));

    expect(paths()).toEqual(['Peer-note.md', 'Welcome.md']);
  });

  test('a later parent listing removes a locally named folder after the watcher lag window', async () => {
    const { controller, paths, takeRequest } = startListing();
    const welcome = document('Welcome.md');
    const peerNote = document('Peer-note.md');
    const replyToInitialRoot = await takeRequest('');
    await replyToInitialRoot(page([welcome], 1));

    controller.handleFilesChanged(['']);
    const replyToPreCreateListing = await takeRequest('');
    const orchard: FolderEntry = { kind: 'folder', path: 'Orchard', size: 0, modified: '' };
    controller.setEntries((entries) => {
      controller.recordOptimisticAdd(orchard);
      return [...entries, orchard];
    });
    await replyToPreCreateListing(page([peerNote, welcome], 2));
    expect(paths()).toEqual(['Orchard/', 'Peer-note.md', 'Welcome.md']);
    const replyToFollowUpListing = await takeRequest('');
    await replyToFollowUpListing(page([peerNote, welcome], 2));
    expect(paths()).toEqual(['Orchard/', 'Peer-note.md', 'Welcome.md']);

    controller.handleFilesChanged(['']);
    const replyToPostDeleteListing = await takeRequest('');
    vi.setSystemTime(startedAt + STALE_REFRESH_PRESERVE_WINDOW_MS + 1);
    await replyToPostDeleteListing(page([peerNote, welcome], 4));
    expect(paths()).toEqual(['Peer-note.md', 'Welcome.md']);
  });

  test('keeps a rename destination first listed on a later parent page when its earlier lookup comes back missing, until a fresh lookup settles it', async () => {
    const { controller, paths, takeRequest } = startListing({ pageSize: 1 });
    const welcome = document('Welcome.md');
    const orchard: FolderEntry = {
      kind: 'folder',
      path: 'Orchard',
      entryKey: 'folder:orchard',
      size: 0,
      modified: '',
      hasChildren: false,
    };
    const replyToInitialRoot = await takeRequest('');
    await replyToInitialRoot(page([orchard, welcome], 2));

    controller.ensureDirectoriesLoaded(['Meadow']);
    const replyToPreMoveLookup = await takeRequest('Meadow');
    expect(paths()).toEqual(['Orchard/', 'Welcome.md']);

    vi.setSystemTime(startedAt + 1);
    const meadow: FolderEntry = { ...orchard, path: 'Meadow', modified: new Date().toISOString() };
    controller.handleFilesChanged(['']);
    const replyToPostMoveRoot = await takeRequest('');
    await replyToPostMoveRoot(page([orchard, welcome], 3, 'root-page-2'));
    expect(paths()).toEqual(['Orchard/', 'Welcome.md']);

    controller.loadMore('');
    const replyToNextRootPage = await takeRequest('', 'root-page-2');
    await replyToNextRootPage(page([meadow], 3, null));
    expect(paths()).toEqual(['Meadow/', 'Welcome.md']);

    await replyToPreMoveLookup({ kind: 'missing' });

    expect(paths()).toEqual(['Meadow/', 'Welcome.md']);

    const replyToFreshLookup = await takeRequest('Meadow');
    await replyToFreshLookup({ kind: 'missing' });

    expect(paths()).toEqual(['Welcome.md']);
  });

  test('reads a folder afresh when its next page, requested before the folder was named again, comes back missing', async () => {
    const { controller, paths, takeRequest } = startListing({ pageSize: 1 });
    const welcome = document('Welcome.md');
    const orchard: FolderEntry = {
      kind: 'folder',
      path: 'Orchard',
      entryKey: 'folder:orchard',
      size: 0,
      modified: '',
      hasChildren: false,
    };
    const deletedMeadow: FolderEntry = { kind: 'folder', path: 'Meadow', size: 0, modified: '' };
    const replyToInitialRoot = await takeRequest('');
    await replyToInitialRoot(page([deletedMeadow, orchard, welcome], 1));

    controller.ensureDirectoriesLoaded(['Meadow']);
    const replyToMeadow = await takeRequest('Meadow');
    await replyToMeadow(page([document('Meadow/Seed.md')], 2, 'meadow-page-2'));
    expect(paths()).toEqual(['Meadow/', 'Meadow/Seed.md', 'Orchard/', 'Welcome.md']);

    controller.loadMore('Meadow/');
    const replyToNextMeadowPage = await takeRequest('Meadow', 'meadow-page-2');

    controller.handleFilesChanged(['']);
    const replyToPostDeleteRoot = await takeRequest('');
    await replyToPostDeleteRoot(page([orchard, welcome], 3));
    expect(paths()).toEqual(['Orchard/', 'Welcome.md']);

    const meadow: FolderEntry = { ...orchard, path: 'Meadow' };
    controller.setEntries([meadow, welcome]);
    const replyToPostMoveRoot = await takeRequest('');
    await replyToPostMoveRoot(page([meadow, welcome], 4));
    expect(paths()).toEqual(['Meadow/', 'Welcome.md']);

    await replyToNextMeadowPage({ kind: 'missing' });

    expect(paths()).toEqual(['Meadow/', 'Welcome.md']);

    const replyToFreshMeadow = await takeRequest('Meadow');
    await replyToFreshMeadow(page([document('Meadow/Pear.md')], 4));

    expect(paths()).toEqual(['Meadow/', 'Meadow/Pear.md', 'Welcome.md']);
  });
});
