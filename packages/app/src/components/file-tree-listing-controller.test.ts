import { DEFAULT_DIRECTORY_SORT, type DirectorySortSpec } from '@inkeep/openknowledge-core';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { bindSystemChannel, type SystemChannelBinding } from '@/lib/system-channel-liveness';
import { fileEntryToTreePath } from './file-tree-adapter';
import { FileTreeListingController } from './file-tree-listing-controller';
import type {
  DirectoryListingSource,
  DirectoryPageRequest,
  DirectoryPageResult,
} from './file-tree-listing-source';
import { compareFileEntries } from './file-tree-sort';
import type { FileEntry } from './file-tree-utils';

const CONNECTION_NOTICE_MS = 20_000;

const messages = {
  fallbackErrorTitle: 'Failed to load documents',
  couldNotReachServerTitle: 'Could not reach server',
};

const visibility = {
  showHiddenFiles: false,
};

function parentOf(entry: FileEntry): string {
  const treePath = fileEntryToTreePath(entry).replace(/\/$/, '');
  const slash = treePath.lastIndexOf('/');
  return slash < 0 ? '' : treePath.slice(0, slash);
}

function corpus(folderCount: number, docsPerFolder: number): Map<string, FileEntry[]> {
  const byDirectory = new Map<string, FileEntry[]>();
  const add = (entry: FileEntry) => {
    const parent = parentOf(entry);
    const list = byDirectory.get(parent);
    if (list === undefined) byDirectory.set(parent, [entry]);
    else list.push(entry);
  };
  for (let folder = 0; folder < folderCount; folder += 1) {
    const path = `folder-${String(folder).padStart(4, '0')}`;
    add({ kind: 'folder', path, size: 0, modified: '', hasChildren: true });
    for (let doc = 0; doc < docsPerFolder; doc += 1)
      add({
        kind: 'document',
        documentPath: `${path}/doc-${String(doc).padStart(5, '0')}.md`,
        docExt: '.md',
        size: 1,
        modified: '',
      });
  }
  return byDirectory;
}

function source(directories: Map<string, FileEntry[]>, requests: string[]): DirectoryListingSource {
  const sorted = (path: string, sort: DirectorySortSpec) =>
    [...(directories.get(path) ?? [])].sort((left, right) => compareFileEntries(left, right, sort));
  return {
    async listPage(request) {
      requests.push(request.path);
      const all = sorted(request.path, request.sort);
      const offset = request.cursor === undefined ? 0 : Number(request.cursor);
      const page = all.slice(offset, offset + request.limit);
      const next = offset + page.length;
      return {
        kind: 'page',
        page: {
          entries: page,
          nextCursor: next < all.length ? String(next) : null,
          revision: '1',
        },
      };
    },
    async readRevisions(paths) {
      return { kind: 'revisions', revisions: new Map(paths.map((path) => [path, '1'])) };
    },
  };
}

async function settle(): Promise<void> {
  for (let index = 0; index < 5; index += 1) await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('FileTreeListingController after a local removal', () => {
  const controllers: FileTreeListingController[] = [];
  afterEach(() => {
    for (const controller of controllers) controller.dispose();
    controllers.length = 0;
  });

  function harness(
    folderLookahead = 0,
    readRevisions: DirectoryListingSource['readRevisions'] = async () => ({ kind: 'unsupported' }),
  ) {
    const pending: {
      request: DirectoryPageRequest;
      resolve: (result: DirectoryPageResult) => void;
    }[] = [];
    const controller = new FileTreeListingController({
      source: {
        listPage: (request) => {
          const result = Promise.withResolvers<DirectoryPageResult>();
          pending.push({ request, resolve: result.resolve });
          return result.promise;
        },
        readRevisions,
      },
      pageSize: 2,
      retainedEntryBudget: 100,
      folderLookahead,
      isRelaunchInFlight: () => false,
    });
    controllers.push(controller);
    controller.configure({ visibility, sort: DEFAULT_DIRECTORY_SORT, messages });
    controller.start();
    const reply = (index: number, entries: FileEntry[], nextCursor: string | null = null) => {
      const request = pending[index];
      expect(request).toBeDefined();
      request?.resolve({
        kind: 'page',
        page: { entries, nextCursor, revision: '1' },
      });
    };
    return { controller, pending, reply };
  }

  const document = (path: string, docExt = '.md'): FileEntry => ({
    kind: 'document',
    documentPath: path,
    docExt,
    size: 0,
    modified: '',
  });
  const folder = (path: string): FileEntry => ({ kind: 'folder', path, size: 0, modified: '' });
  const paths = (controller: FileTreeListingController) =>
    controller.getSnapshot().entries.map(fileEntryToTreePath).sort();

  test('a stale listing cannot resurrect a cancelled create', async () => {
    const { controller, pending, reply } = harness();
    await settle();
    reply(0, []);
    await settle();
    const entry = document('Untitled.md');
    controller.recordOptimisticAdd(entry);
    controller.setEntries([entry]);
    controller.handleFilesChanged(['']);
    await settle();
    expect(pending).toHaveLength(2);
    controller.setEntries([]);
    reply(1, [entry]);
    await settle();
    expect(paths(controller)).toEqual([]);

    expect(pending).toHaveLength(3);
    reply(2, []);
    await settle();
    expect(paths(controller)).toEqual([]);

    controller.handleFilesChanged(['']);
    await settle();
    reply(3, [entry]);
    await settle();
    expect(paths(controller)).toEqual(['Untitled.md']);
    controller.handleFilesChanged(['']);
    await settle();
    reply(4, []);
    await settle();
    expect(paths(controller)).toEqual([]);
  });

  test('an immediate explicit recreation survives the discarded pre-delete response', async () => {
    const { controller, reply } = harness();
    const entry = document('Untitled.md');
    await settle();
    reply(0, [entry]);
    await settle();
    controller.handleFilesChanged(['']);
    await settle();
    controller.setEntries([]);
    controller.recordOptimisticAdd(entry);
    controller.setEntries([entry]);
    reply(1, [entry]);
    await settle();
    expect(paths(controller)).toEqual(['Untitled.md']);
    reply(2, [entry]);
    await settle();
    expect(paths(controller)).toEqual(['Untitled.md']);
  });

  test('bulk folder removal revokes descendant pagination and preserves case and extension siblings', async () => {
    const { controller, pending, reply } = harness();
    await settle();
    const retained = [
      folder('keep'),
      folder('Gone'),
      document('gone.md'),
      document('gone.mdx', '.mdx'),
    ];
    reply(0, [folder('gone'), ...retained]);
    await settle();
    controller.observeExpandedFolderPaths(['gone/']);
    await settle();
    reply(1, [document('gone/one.md'), document('gone/two.md')], 'next');
    await settle();
    controller.loadMore('gone/');
    controller.handleFilesChanged(['']);
    await settle();
    expect(pending).toHaveLength(4);
    controller.recordOptimisticAdd(document('gone/one.md'));
    controller.setEntries(retained);
    reply(2, [document('gone/three.md')]);
    reply(3, [folder('gone'), ...retained]);
    await settle();
    expect(paths(controller)).toEqual(['Gone/', 'gone.md', 'gone.mdx', 'keep/']);
    reply(4, retained);
    await settle();
    expect(paths(controller)).toEqual(['Gone/', 'gone.md', 'gone.mdx', 'keep/']);
  });

  test('search continues when a refresh returns more entries at the same disk cursor', async () => {
    const { controller, pending, reply } = harness();
    await settle();
    reply(0, [document('cloud.md')], 'disk-0');
    await settle();
    reply(1, [document('first.md')], 'disk-2');
    await settle();

    controller.setSearchActive(true);
    expect(pending[2]?.request.cursor).toBe('disk-2');
    const refresh = controller.reread('');
    await settle();
    reply(3, [document('cloud.md')], 'disk-0');
    await settle();
    reply(4, [document('first.md'), document('second.md')], 'disk-2');
    await refresh;
    reply(2, []);
    await settle();

    expect(pending[5]?.request.cursor).toBe('disk-2');
    reply(5, [document('match.md')]);
    await settle();
    expect(paths(controller)).toContain('match.md');
    expect(controller.getSnapshot().searchCoverage).toBe('complete');
  });

  test('a prefetched deleted folder is not adopted after remote recreation', async () => {
    const { controller, pending, reply } = harness(1);
    await settle();
    reply(0, [folder('gone')]);
    await settle();
    expect(pending[1]?.request.path).toBe('gone');
    controller.setEntries([]);
    reply(1, [document('gone/old.md')]);
    await settle();
    reply(2, [folder('gone')]);
    await settle();
    controller.observeExpandedFolderPaths(['gone/']);
    await settle();
    reply(3, [document('gone/new.md')]);
    await settle();
    expect(paths(controller)).toEqual(['gone/', 'gone/new.md']);
  });

  test('a pre-delete recovery probe cannot prune an immediately recreated folder', async () => {
    const revision =
      Promise.withResolvers<Awaited<ReturnType<DirectoryListingSource['readRevisions']>>>();
    const directories = new Map([
      ['', [folder('gone')]],
      ['gone', [document('gone/old.md')]],
    ]);
    const base = source(directories, []);
    let revisionReads = 0;
    const controller = new FileTreeListingController({
      source: {
        ...base,
        readRevisions: (paths, signal) =>
          revisionReads++ === 0 ? revision.promise : base.readRevisions(paths, signal),
      },
      pageSize: 2,
      retainedEntryBudget: 100,
      isRelaunchInFlight: () => false,
    });
    controllers.push(controller);
    controller.configure({ visibility, sort: DEFAULT_DIRECTORY_SORT, messages });
    controller.start();
    await settle();
    controller.observeExpandedFolderPaths(['gone/']);
    await settle();
    const recovery = controller.recover();
    controller.setEntries([]);
    directories.set('gone', [document('gone/new.md')]);
    controller.setEntries([folder('gone'), document('gone/new.md')]);
    controller.ensureDirectoriesLoaded(['gone']);
    await settle();
    revision.resolve({
      kind: 'revisions',
      revisions: new Map([
        ['', '1'],
        ['gone', null],
      ]),
    });
    await recovery;
    expect(paths(controller)).toEqual(['gone/', 'gone/new.md']);
  });

  test('recovery retries discoveries after an unrelated local removal', async () => {
    const revision =
      Promise.withResolvers<Awaited<ReturnType<DirectoryListingSource['readRevisions']>>>();
    const directories = new Map([
      ['', [folder('gone'), folder('other')]],
      ['other', [document('other/old.md')]],
    ]);
    const base = source(directories, []);
    let revisionReads = 0;
    const controller = new FileTreeListingController({
      source: {
        ...base,
        readRevisions: async (paths) =>
          revisionReads++ === 0
            ? revision.promise
            : { kind: 'revisions', revisions: new Map(paths.map((path) => [path, '2'])) },
      },
      pageSize: 2,
      retainedEntryBudget: 100,
      isRelaunchInFlight: () => false,
    });
    controllers.push(controller);
    controller.configure({ visibility, sort: DEFAULT_DIRECTORY_SORT, messages });
    controller.start();
    await settle();
    controller.observeExpandedFolderPaths(['other/']);
    await settle();
    const recovery = controller.recover();
    directories.set('', [folder('other')]);
    directories.set('other', [document('other/new.md')]);
    controller.setEntries((entries) =>
      entries.filter((entry) => fileEntryToTreePath(entry) !== 'gone/'),
    );
    revision.resolve({ kind: 'revisions', revisions: new Map([['other', '2']]) });
    await recovery;
    await settle();
    expect(paths(controller)).toEqual(['other/', 'other/new.md']);
  });

  test('retained folder probes refresh after an unrelated local removal', async () => {
    const revisions: {
      paths: readonly string[];
      resolve: (result: Awaited<ReturnType<DirectoryListingSource['readRevisions']>>) => void;
    }[] = [];
    const { controller, reply } = harness(0, (paths) => {
      const result =
        Promise.withResolvers<Awaited<ReturnType<DirectoryListingSource['readRevisions']>>>();
      revisions.push({ paths, resolve: result.resolve });
      return result.promise;
    });
    await settle();
    reply(0, [folder('gone'), folder('other')]);
    await settle();
    controller.observeExpandedFolderPaths(['gone/', 'other/']);
    await settle();
    reply(1, [document('gone/old.md')]);
    reply(2, [document('other/local.md'), document('other/remote.md')]);
    await settle();
    controller.handleFilesChanged(['']);
    await settle();
    reply(3, [folder('other'), document('root-valid.md')], 'root-next');
    await settle();
    expect(revisions[0]?.paths).toEqual(['gone']);
    controller.setEntries((entries) =>
      entries.filter((entry) => fileEntryToTreePath(entry) !== 'other/local.md'),
    );
    await settle();
    reply(4, [document('other/remote.md')]);
    revisions[0]?.resolve({ kind: 'revisions', revisions: new Map([['gone', null]]) });
    await settle();
    expect(paths(controller)).toContain('gone/old.md');
    revisions[1]?.resolve({ kind: 'revisions', revisions: new Map([['gone', null]]) });
    await settle();
    expect(paths(controller)).toEqual(['other/', 'other/remote.md', 'root-valid.md']);
    expect(revisions.map((request) => request.paths)).toEqual([['gone'], ['gone']]);
  });

  test.each(['missing', 'recovery'])(
    'a remotely deleted folder gets a fresh hidden-page budget after %s discovery',
    async (discovery) => {
      const { controller, pending, reply } = harness(0, async () => ({
        kind: 'revisions',
        revisions: new Map([
          ['', '1'],
          ['gone', null],
        ]),
      }));
      await settle();
      reply(0, [folder('gone'), document('unrelated.md')]);
      await settle();
      controller.observeExpandedFolderPaths(['gone/']);
      await settle();
      reply(1, [document('gone/.old-a.md'), document('gone/.old-b.md')], 'old-0');
      await settle();
      for (let page = 0; page < 10; page += 1) {
        reply(page + 2, [document(`gone/.old-${page}.md`)], `old-${page + 1}`);
        await settle();
      }
      expect(pending.filter((item) => item.request.path === 'gone')).toHaveLength(11);
      if (discovery === 'missing') {
        controller.handleFilesChanged(['gone']);
        await settle();
        pending.at(-1)?.resolve({ kind: 'missing' });
        await settle();
      } else await controller.recover();
      expect(paths(controller)).toEqual(['unrelated.md']);
      controller.observeExpandedFolderPaths([]);
      controller.handleFilesChanged(['']);
      await settle();
      reply(pending.length - 1, [folder('gone'), document('unrelated.md')]);
      await settle();
      controller.observeExpandedFolderPaths(['gone/']);
      await settle();
      reply(
        pending.length - 1,
        [document('gone/.new-a.md'), document('gone/.new-b.md')],
        'new-next',
      );
      await settle();
      pending
        .find((item) => item.request.cursor === 'new-next')
        ?.resolve({
          kind: 'page',
          page: {
            entries: [document('gone/visible.md')],
            nextCursor: null,
            revision: '2',
          },
        });
      await settle();
      expect(paths(controller)).toContain('gone/visible.md');
      expect(paths(controller)).toContain('unrelated.md');
    },
  );

  test.each(['gone', 'gone/nested'])(
    'a recreated %s does not inherit exhausted hidden-page state',
    async (path) => {
      const { controller, pending, reply } = harness();
      const expanded = path === 'gone' ? ['gone/'] : ['gone/', `${path}/`];
      await settle();
      reply(0, [folder('gone'), document('unrelated.md')]);
      await settle();
      if (path !== 'gone') {
        controller.observeExpandedFolderPaths(['gone/']);
        await settle();
        reply(1, [folder(path)]);
        await settle();
      }
      controller.observeExpandedFolderPaths(expanded);
      await settle();
      const first = pending.length - 1;
      reply(first, [document(`${path}/.old-a.md`), document(`${path}/.old-b.md`)], 'old-0');
      await settle();
      for (let page = 0; page < 10; page += 1) {
        reply(first + page + 1, [document(`${path}/.old-${page}.md`)], `old-${page + 1}`);
        await settle();
      }
      expect(pending.filter((request) => request.request.path === path)).toHaveLength(11);
      controller.setEntries([document('unrelated.md')]);
      await settle();
      reply(pending.length - 1, [folder('gone'), document('unrelated.md')]);
      await settle();
      const beforeReopen = pending.length;
      controller.observeExpandedFolderPaths(expanded);
      await settle();
      const reopened = pending.slice(beforeReopen);
      if (path !== 'gone') {
        const parent = reopened.find((request) => request.request.path === 'gone');
        parent?.resolve({
          kind: 'page',
          page: { entries: [folder(path)], nextCursor: null, revision: '2' },
        });
      }
      const firstNew = pending.findIndex(
        (request, index) => index >= beforeReopen && request.request.path === path,
      );
      reply(firstNew, [document(`${path}/.new-a.md`), document(`${path}/.new-b.md`)], 'new-next');
      await settle();
      const later = pending.find(
        (request) => request.request.path === path && request.request.cursor === 'new-next',
      );
      later?.resolve({
        kind: 'page',
        page: {
          entries: [document(`${path}/visible.md`)],
          nextCursor: null,
          revision: '2',
        },
      });
      await settle();
      expect(paths(controller)).toContain(`${path}/visible.md`);
      expect(paths(controller)).toContain('unrelated.md');
      expect(later).toBeDefined();
    },
  );
});

describe('FileTreeListingController at scale', () => {
  test('browsing 60,000 entries keeps the cache within its entry budget at one request per uncached folder', async () => {
    const directories = corpus(200, 300);
    const requests: string[] = [];
    const budget = 25_000;
    const pageSize = 200;
    const controller = new FileTreeListingController({
      source: source(directories, requests),
      pageSize,
      retainedEntryBudget: budget,
      isRelaunchInFlight: () => false,
    });
    controller.configure({ visibility, sort: DEFAULT_DIRECTORY_SORT, messages });
    controller.start();
    await settle();
    expect(requests).toEqual(['']);

    let peak = 0;
    for (let folder = 0; folder < 200; folder += 1) {
      const treePath = `folder-${String(folder).padStart(4, '0')}/`;
      controller.observeExpandedFolderPaths([treePath]);
      await settle();
      controller.loadMore(treePath);
      await settle();
      peak = Math.max(peak, controller.stats().retainedEntries);
    }

    expect(peak).toBeLessThanOrEqual(budget + pageSize);
    expect(controller.stats().retainedEntries).toBeLessThanOrEqual(budget + pageSize);
    expect(requests.filter((path) => path === '')).toHaveLength(1);
    expect(requests).toHaveLength(1 + 200 * 2);

    requests.length = 0;
    const reopened = 'folder-0199/';
    controller.observeExpandedFolderPaths([]);
    controller.observeExpandedFolderPaths([reopened]);
    await settle();
    expect(requests).toEqual([]);
    controller.dispose();
  });

  test('an unscoped change probe across hundreds of cached folders costs one request when nothing changed', async () => {
    const directories = corpus(300, 5);
    const requests: string[] = [];
    let revisionReads = 0;
    const base = source(directories, requests);
    const controller = new FileTreeListingController({
      source: {
        ...base,
        readRevisions: async (paths, signal) => {
          revisionReads += 1;
          return base.readRevisions(paths, signal);
        },
      },
      pageSize: 200,
      retainedEntryBudget: 25_000,
      isRelaunchInFlight: () => false,
    });
    controller.configure({ visibility, sort: DEFAULT_DIRECTORY_SORT, messages });
    controller.start();
    await settle();
    const expanded: string[] = [];
    for (let folder = 0; folder < 300; folder += 1) {
      expanded.push(`folder-${String(folder).padStart(4, '0')}/`);
      controller.observeExpandedFolderPaths([...expanded]);
    }
    await settle();
    expect(requests).toHaveLength(301);

    requests.length = 0;
    controller.handleFilesChanged(undefined);
    await settle();
    expect(revisionReads).toBe(1);
    expect(requests).toEqual([]);
    controller.dispose();
  });
});

describe('FileTreeListingController when the tab is resumed', () => {
  let channel: SystemChannelBinding | null = null;
  afterEach(() => {
    channel?.release();
    channel = null;
  });

  function harness(
    options: {
      failNextList?: { value: boolean };
      failLists?: { value: boolean };
      failNextProbe?: { value: boolean };
      failProbes?: { value: boolean };
      holdFirstList?: Promise<void>;
      connection?: { offline: boolean; listeners: Set<() => void> };
      revisions?: 'unsupported';
    } = {},
  ) {
    const requests: string[] = [];
    const base = source(corpus(3, 2), requests);
    let clock = 0;
    const probes: string[][] = [];
    let held = options.holdFirstList;
    const controller = new FileTreeListingController({
      source: {
        ...base,
        async listPage(request) {
          if (held !== undefined) {
            const gate = held;
            held = undefined;
            await gate;
          }
          if (options.failNextList?.value || options.failLists?.value) {
            if (options.failNextList) options.failNextList.value = false;
            requests.push(request.path);
            return { kind: 'network-error', cause: new TypeError('Failed to fetch') };
          }
          return base.listPage(request);
        },
        readRevisions: async (paths, signal) => {
          probes.push([...paths]);
          if (options.revisions === 'unsupported') return { kind: 'unsupported' };
          if (options.failProbes?.value)
            return { kind: 'network-error', cause: new TypeError('Failed to fetch') };
          if (options.failNextProbe?.value) {
            options.failNextProbe.value = false;
            return { kind: 'network-error', cause: new TypeError('Failed to fetch') };
          }
          return base.readRevisions(paths, signal);
        },
      },
      pageSize: 200,
      retainedEntryBudget: 25_000,
      isRelaunchInFlight: () => false,
      ...(options.connection === undefined
        ? {}
        : {
            connection: {
              offline: () => options.connection?.offline ?? false,
              subscribe: (listener: () => void) => {
                options.connection?.listeners.add(listener);
                return () => options.connection?.listeners.delete(listener);
              },
              noticeAfterMs: CONNECTION_NOTICE_MS,
            },
          }),
      now: () => clock,
    });
    controller.configure({ visibility, sort: DEFAULT_DIRECTORY_SORT, messages });
    return {
      controller,
      requests,
      probes,
      advance(ms: number) {
        clock += ms;
      },
    };
  }

  async function loadTree(tree: ReturnType<typeof harness>): Promise<void> {
    tree.controller.start();
    await settle();
    tree.controller.observeExpandedFolderPaths(['folder-0000/', 'folder-0001/']);
    await settle();
    tree.requests.length = 0;
    tree.advance(60_000);
  }

  test('a live system socket answers every resume without probing directory revisions', async () => {
    const socket = { connected: true };
    channel = bindSystemChannel(() => socket.connected);
    channel.live();
    const tree = harness();
    await loadTree(tree);

    for (let resume = 0; resume < 5; resume += 1) {
      tree.controller.handleResume();
      tree.advance(10_000);
      await settle();
    }

    expect(tree.probes).toEqual([]);
    expect(tree.requests).toEqual([]);
    tree.controller.dispose();
  });

  test('a socket that dropped costs one revision probe, at its resync, and later resumes stay quiet', async () => {
    const socket = { connected: true };
    channel = bindSystemChannel(() => socket.connected);
    channel.live();
    const tree = harness();
    await loadTree(tree);

    socket.connected = false;
    tree.controller.handleResume();
    await settle();
    socket.connected = true;
    channel.live();
    tree.controller.handleFilesChanged(undefined);
    await settle();
    tree.advance(10_000);
    tree.controller.handleResume();
    await settle();

    expect(tree.probes).toEqual([['', 'folder-0000', 'folder-0001']]);
    expect(tree.requests).toEqual([]);
    tree.controller.dispose();
  });

  test('a folder still loading when the resync probe confirmed it counts as current once it lands', async () => {
    const socket = { connected: false };
    channel = bindSystemChannel(() => socket.connected);
    const { promise: holdFirstList, resolve: releaseRoot } = Promise.withResolvers<void>();
    const tree = harness({ holdFirstList });
    tree.controller.start();
    await settle();

    socket.connected = true;
    channel.live();
    tree.controller.handleFilesChanged(undefined);
    await settle();
    releaseRoot();
    await settle();
    tree.advance(60_000);
    tree.controller.handleResume();
    await settle();

    expect(tree.probes).toEqual([['']]);
    tree.controller.dispose();
  });

  test('a refresh that failed is reconciled on the next resume even with a live socket', async () => {
    const socket = { connected: true };
    channel = bindSystemChannel(() => socket.connected);
    channel.live();
    const failNextList = { value: false };
    const tree = harness({ failNextList });
    await loadTree(tree);

    failNextList.value = true;
    tree.controller.handleFilesChanged(['folder-0000']);
    await settle();
    tree.advance(10_000);
    tree.controller.handleResume();
    await settle();

    expect(tree.probes).toHaveLength(1);
    tree.controller.dispose();
  });

  test('an unreachable notice from a failed resync probe clears once a later probe reaches the server', async () => {
    const failNextProbe = { value: false };
    const tree = harness({ failNextProbe });
    await loadTree(tree);

    failNextProbe.value = true;
    await tree.controller.recover();
    expect(tree.controller.getSnapshot().error).toBe(messages.couldNotReachServerTitle);

    await tree.controller.recover();

    expect(tree.probes).toHaveLength(2);
    expect(tree.requests).toEqual([]);
    expect(tree.controller.getSnapshot().error).toBeNull();
    tree.controller.dispose();
  });

  test('a recovered probe leaves an error the tree did not raise for connectivity', async () => {
    const failNextProbe = { value: false };
    const tree = harness({ failNextProbe });
    await loadTree(tree);

    failNextProbe.value = true;
    await tree.controller.recover();
    tree.controller.setError('Network error — please try again');
    await tree.controller.recover();

    expect(tree.controller.getSnapshot().error).toBe('Network error — please try again');
    tree.controller.dispose();
  });

  function cloudConnection() {
    const connection = { offline: false, listeners: new Set<() => void>() };
    return {
      connection,
      goOffline() {
        connection.offline = true;
        for (const listener of connection.listeners) listener();
      },
    };
  }

  test('while the connection is not offline a failed resync probe reports reconnecting over the retained tree', async () => {
    const failNextProbe = { value: false };
    const tree = harness({ failNextProbe, connection: cloudConnection().connection });
    await loadTree(tree);
    const entries = tree.controller.getSnapshot().entries;

    failNextProbe.value = true;
    await tree.controller.recover();
    expect(tree.controller.getSnapshot()).toMatchObject({
      reconnecting: true,
      error: null,
      entries,
    });

    await tree.controller.recover();
    expect(tree.controller.getSnapshot()).toMatchObject({
      reconnecting: false,
      error: null,
      entries,
    });
    tree.controller.dispose();
  });

  test('an outage becomes the unreachable notice once the connection goes offline', async () => {
    const failNextProbe = { value: false };
    const network = cloudConnection();
    const tree = harness({ failNextProbe, connection: network.connection });
    await loadTree(tree);

    failNextProbe.value = true;
    await tree.controller.recover();
    expect(tree.controller.getSnapshot().reconnecting).toBe(true);
    network.goOffline();

    expect(tree.controller.getSnapshot()).toMatchObject({
      reconnecting: false,
      error: messages.couldNotReachServerTitle,
    });
    tree.controller.dispose();
  });

  test('a listing that keeps failing while the connection is not offline reaches the unreachable notice, and a later answer clears it', async () => {
    const failProbes = { value: false };
    const tree = harness({ failProbes, connection: cloudConnection().connection });
    await loadTree(tree);
    vi.useFakeTimers();
    onTestFinished(() => vi.useRealTimers());

    failProbes.value = true;
    await tree.controller.recover();
    await vi.advanceTimersByTimeAsync(CONNECTION_NOTICE_MS - 1);
    expect(tree.controller.getSnapshot()).toMatchObject({ reconnecting: true, error: null });
    await vi.advanceTimersByTimeAsync(1);
    expect(tree.controller.getSnapshot()).toMatchObject({
      reconnecting: false,
      error: messages.couldNotReachServerTitle,
    });
    await tree.controller.recover();
    expect(tree.controller.getSnapshot()).toMatchObject({
      reconnecting: false,
      error: messages.couldNotReachServerTitle,
    });

    failProbes.value = false;
    await tree.controller.recover();

    expect(tree.controller.getSnapshot()).toMatchObject({ reconnecting: false, error: null });
    tree.controller.dispose();
  });

  test('a failure while the connection is offline reports the unreachable notice at once', async () => {
    const failNextProbe = { value: false };
    const network = cloudConnection();
    const tree = harness({ failNextProbe, connection: network.connection });
    await loadTree(tree);
    network.goOffline();

    failNextProbe.value = true;
    await tree.controller.recover();

    expect(tree.controller.getSnapshot()).toMatchObject({
      reconnecting: false,
      error: messages.couldNotReachServerTitle,
    });
    tree.controller.dispose();
  });

  test('without a system socket a resume still probes the loaded directories', async () => {
    const tree = harness();
    await loadTree(tree);

    tree.controller.handleResume();
    await settle();

    expect(tree.probes).toEqual([['', 'folder-0000', 'folder-0001']]);
    tree.controller.dispose();
  });

  test.each([
    { name: 'a source that reads revisions', options: {} },
    { name: 'a source that cannot read revisions', options: { revisions: 'unsupported' as const } },
  ])(
    'with $name, a folder whose first listing could not reach the server is listed by the next recovery without another expansion',
    async ({ options }) => {
      const failNextList = { value: false };
      const tree = harness({ failNextList, ...options });
      tree.controller.start();
      await settle();
      failNextList.value = true;
      tree.controller.observeExpandedFolderPaths(['folder-0002/']);
      await settle();
      const listed = () => tree.controller.getSnapshot().entries.map(fileEntryToTreePath);
      expect(listed()).not.toContain('folder-0002/doc-00000.md');

      await tree.controller.recover();
      await settle();

      expect(tree.requests.filter((path) => path === 'folder-0002')).toHaveLength(2);
      expect(listed()).toContain('folder-0002/doc-00000.md');
      expect(tree.controller.getSnapshot()).toMatchObject({
        error: null,
        loadingDirectories: new Set(),
      });
      tree.controller.dispose();
    },
  );

  test('a recovery whose probe reaches the server keeps backing off while the listings it restarts still fail', async () => {
    vi.useFakeTimers();
    try {
      const failLists = { value: false };
      const tree = harness({ failLists });
      tree.controller.start();
      await vi.advanceTimersByTimeAsync(0);
      failLists.value = true;
      tree.controller.observeExpandedFolderPaths(['folder-0002/']);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(tree.probes).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(2_000);
      expect(tree.probes).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(2_000);
      expect(tree.probes).toHaveLength(2);

      failLists.value = false;
      await vi.advanceTimersByTimeAsync(8_000);
      expect(tree.probes).toHaveLength(3);
      expect(tree.controller.getSnapshot().entries.map(fileEntryToTreePath)).toContain(
        'folder-0002/doc-00000.md',
      );
      tree.controller.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('FileTreeListingController folder look-ahead', () => {
  function nested(): Map<string, FileEntry[]> {
    const byDirectory = corpus(4, 2);
    for (let folder = 0; folder < 4; folder += 1) {
      const parent = `folder-000${folder}`;
      byDirectory.get(parent)?.push({
        kind: 'folder',
        path: `${parent}/inner`,
        size: 0,
        modified: '',
        hasChildren: true,
      });
      byDirectory.set(`${parent}/inner`, [
        {
          kind: 'document',
          documentPath: `${parent}/inner/leaf.md`,
          docExt: '.md',
          size: 1,
          modified: '',
        },
      ]);
    }
    byDirectory
      .get('')
      ?.push({ kind: 'folder', path: 'empty', size: 0, modified: '', hasChildren: false });
    return byDirectory;
  }

  function lookaheadHarness(
    folderLookahead: number,
    gate?: (path: string) => Promise<void> | undefined,
    failing: Set<string> = new Set(),
  ) {
    const requests: string[] = [];
    const base = source(nested(), requests);
    const controller = new FileTreeListingController({
      source: {
        ...base,
        async listPage(request) {
          await gate?.(request.path);
          if (failing.delete(request.path)) {
            requests.push(request.path);
            return { kind: 'network-error', cause: new TypeError('Failed to fetch') };
          }
          return base.listPage(request);
        },
      },
      pageSize: 200,
      retainedEntryBudget: 25_000,
      isRelaunchInFlight: () => false,
      folderLookahead,
    });
    controller.configure({ visibility, sort: DEFAULT_DIRECTORY_SORT, messages });
    return { controller, requests };
  }

  function childrenOf(controller: FileTreeListingController, path: string): string[] {
    return controller
      .getSnapshot()
      .entries.map((entry) => fileEntryToTreePath(entry))
      .filter((treePath) => treePath.startsWith(`${path}/`) && treePath !== `${path}/`);
  }

  test('listing a directory fetches its child folders ahead without adding them to the tree', async () => {
    const { controller, requests } = lookaheadHarness(3);
    controller.start();
    await settle();

    expect(requests).toEqual(['', 'folder-0000', 'folder-0001', 'folder-0002']);
    expect(childrenOf(controller, 'folder-0000')).toEqual([]);
    controller.dispose();
  });

  test('expanding a folder fetched ahead shows its children without another request', async () => {
    const { controller, requests } = lookaheadHarness(3);
    controller.start();
    await settle();
    requests.length = 0;

    controller.observeExpandedFolderPaths(['folder-0001/']);
    await settle();

    expect(childrenOf(controller, 'folder-0001')).toEqual(
      expect.arrayContaining(['folder-0001/doc-00000.md', 'folder-0001/inner/']),
    );
    expect(requests).not.toContain('folder-0001');
    expect(requests).toEqual(['folder-0001/inner']);
    controller.dispose();
  });

  test('expanding a folder whose look-ahead fetch is still pending waits on it instead of fetching twice', async () => {
    const { promise: held, resolve: release } = Promise.withResolvers<void>();
    const { controller, requests } = lookaheadHarness(1, (path) =>
      path === 'folder-0000' ? held : undefined,
    );
    controller.start();
    await settle();

    controller.observeExpandedFolderPaths(['folder-0000/']);
    await settle();
    expect(controller.getSnapshot().loadingDirectories).toEqual(new Set(['folder-0000/']));

    release();
    await settle();
    expect(requests.filter((path) => path === 'folder-0000')).toHaveLength(1);
    expect(childrenOf(controller, 'folder-0000')).toContain('folder-0000/doc-00000.md');
    expect(controller.getSnapshot().loadingDirectories).toEqual(new Set());
    controller.dispose();
  });

  test('a change signaled for a folder fetched ahead discards that listing', async () => {
    const { controller, requests } = lookaheadHarness(1);
    controller.start();
    await settle();
    requests.length = 0;

    controller.handleFilesChanged(['folder-0000']);
    controller.observeExpandedFolderPaths(['folder-0000/']);
    await settle();

    expect(requests[0]).toBe('folder-0000');
    controller.dispose();
  });

  test('no folder is fetched ahead while the listing cannot reach the server', async () => {
    const { controller, requests } = lookaheadHarness(1, undefined, new Set(['folder-0003']));
    controller.start();
    await settle();
    controller.observeExpandedFolderPaths(['folder-0003/']);
    await settle();
    expect(controller.getSnapshot().error).not.toBeNull();
    requests.length = 0;

    controller.prefetchFolder('folder-0002/');
    await settle();

    expect(requests).toEqual([]);
    controller.dispose();
  });

  test('expanding a folder fetched ahead before an outage keeps the outage until a fresh request succeeds', async () => {
    const failing = new Set<string>();
    const { controller, requests } = lookaheadHarness(1, undefined, failing);
    controller.start();
    await settle();
    expect(requests).toContain('folder-0000');
    failing.add('folder-0003');
    failing.add('folder-0000');
    controller.observeExpandedFolderPaths(['folder-0003/']);
    await settle();
    const outage = controller.getSnapshot().error;
    expect(outage).not.toBeNull();
    requests.length = 0;

    controller.observeExpandedFolderPaths(['folder-0000/']);
    await settle();

    expect(requests).toContain('folder-0000');
    expect(controller.getSnapshot().error).toBe(outage);
    controller.dispose();
  });

  test('changing the sort discards folders fetched ahead under the old setting', async () => {
    const next = { sort: { ...DEFAULT_DIRECTORY_SORT, reverse: true }, visibility };
    const { controller, requests } = lookaheadHarness(1);
    controller.start();
    await settle();
    expect(requests).toContain('folder-0000');
    requests.length = 0;

    controller.configure({ ...next, messages });
    controller.observeExpandedFolderPaths(['folder-0000/']);
    await settle();

    expect(requests).toContain('folder-0000');
    controller.dispose();
  });

  test('a folder past the look-ahead window is fetched when the pointer rests on it', async () => {
    const { controller, requests } = lookaheadHarness(1);
    controller.start();
    await settle();
    requests.length = 0;

    controller.prefetchFolder('folder-0003/');
    controller.prefetchFolder('empty/');
    await settle();
    expect(requests).toEqual(['folder-0003']);

    requests.length = 0;
    controller.observeExpandedFolderPaths(['folder-0003/']);
    await settle();
    expect(requests).not.toContain('folder-0003');
    expect(childrenOf(controller, 'folder-0003')).toContain('folder-0003/doc-00000.md');
    controller.dispose();
  });

  test('a change signaled anywhere below a folder fetched ahead discards that listing', async () => {
    const { controller, requests } = lookaheadHarness(1);
    controller.start();
    await settle();
    requests.length = 0;

    controller.handleFilesChanged(['folder-0000/fresh/deep']);
    controller.observeExpandedFolderPaths(['folder-0000/']);
    await settle();

    expect(requests[0]).toBe('folder-0000');
    controller.dispose();
  });

  test('a folder fetched ahead before a recovery is listed again when expanded', async () => {
    const { controller, requests } = lookaheadHarness(1);
    controller.start();
    await settle();

    await controller.recover();
    requests.length = 0;
    controller.observeExpandedFolderPaths(['folder-0000/']);
    await settle();

    expect(requests[0]).toBe('folder-0000');
    controller.dispose();
  });

  test('a failed fetch ahead falls back to a normal load and is not retried speculatively', async () => {
    const failing = new Set(['folder-0000']);
    const { controller, requests } = lookaheadHarness(1, undefined, failing);
    controller.start();
    await settle();
    expect(requests).toEqual(['', 'folder-0000']);
    expect(controller.getSnapshot().error).toBeNull();

    requests.length = 0;
    controller.prefetchFolder('folder-0000/');
    await settle();
    expect(requests).toEqual([]);

    controller.observeExpandedFolderPaths(['folder-0000/']);
    await settle();
    expect(requests[0]).toBe('folder-0000');
    expect(childrenOf(controller, 'folder-0000')).toContain('folder-0000/doc-00000.md');
    controller.dispose();
  });

  test('expanding a folder whose pending fetch ahead then fails loads it normally', async () => {
    const { promise: held, resolve: release } = Promise.withResolvers<void>();
    let gated = false;
    const { controller, requests } = lookaheadHarness(
      1,
      (path) => {
        if (path !== 'folder-0000' || gated) return undefined;
        gated = true;
        return held;
      },
      new Set(['folder-0000']),
    );
    controller.start();
    await settle();

    controller.observeExpandedFolderPaths(['folder-0000/']);
    await settle();
    release();
    await settle();

    expect(requests.filter((path) => path === 'folder-0000')).toHaveLength(2);
    expect(childrenOf(controller, 'folder-0000')).toContain('folder-0000/doc-00000.md');
    expect(controller.getSnapshot().loadingDirectories).toEqual(new Set());
    controller.dispose();
  });

  test('a folder known to be empty is not fetched ahead', async () => {
    const { controller, requests } = lookaheadHarness(10);
    controller.start();
    await settle();

    expect(requests).not.toContain('empty');
    controller.dispose();
  });

  test('a folder being listed for the first time is reported as loading until its children land', async () => {
    const { promise: held, resolve: release } = Promise.withResolvers<void>();
    const { controller } = lookaheadHarness(0, (path) =>
      path === 'folder-0002' ? held : undefined,
    );
    controller.start();
    await settle();
    expect(controller.getSnapshot().loadingDirectories).toEqual(new Set());

    controller.observeExpandedFolderPaths(['folder-0002/']);
    await settle();
    expect(controller.getSnapshot().loadingDirectories).toEqual(new Set(['folder-0002/']));

    release();
    await settle();
    expect(controller.getSnapshot().loadingDirectories).toEqual(new Set());
    controller.dispose();
  });

  test('a folder whose first listing is rerun after a change signal stays loading until it lands', async () => {
    const releases: (() => void)[] = [];
    const { controller, requests } = lookaheadHarness(0, (path) =>
      path === 'folder-0002'
        ? new Promise<void>((resolve) => {
            releases.push(resolve);
          })
        : undefined,
    );
    controller.start();
    await settle();

    controller.observeExpandedFolderPaths(['folder-0002/']);
    await settle();
    controller.handleFilesChanged(['folder-0002']);
    releases.shift()?.();
    await settle();

    expect(requests.filter((path) => path === 'folder-0002')).toHaveLength(1);
    expect(releases).toHaveLength(1);
    expect(controller.getSnapshot().loadingDirectories).toEqual(new Set(['folder-0002/']));
    releases.shift()?.();
    await settle();
    expect(controller.getSnapshot().loadingDirectories).toEqual(new Set());
    controller.dispose();
  });
});

describe('FileTreeListingController during a file search', () => {
  function searching(
    directories: Map<string, FileEntry[]>,
    budget: number,
    pageSize: number,
    wrap: (base: DirectoryListingSource) => DirectoryListingSource = (base) => base,
  ) {
    const requests: string[] = [];
    const controller = new FileTreeListingController({
      source: wrap(source(directories, requests)),
      pageSize,
      retainedEntryBudget: budget,
      isRelaunchInFlight: () => false,
    });
    controller.configure({ visibility, sort: DEFAULT_DIRECTORY_SORT, messages });
    controller.start();
    const coverage = (expected: string) =>
      vi.waitFor(() => expect(controller.getSnapshot().searchCoverage).toBe(expected));
    return { controller, requests, coverage };
  }

  test('a search loads every page of every folder, also the folders that were never opened', async () => {
    const { controller, coverage } = searching(corpus(3, 5), 1_000, 2);
    await settle();
    expect(controller.stats().retainedEntries).toBe(2);

    controller.setSearchActive(true);
    await coverage('complete');

    expect(controller.stats().retainedEntries).toBe(3 + 3 * 5);
    expect(controller.getSnapshot().directoriesWithMore.size).toBe(0);
    controller.dispose();
  });

  test('a search reaches later files when a page has no recognized entries', async () => {
    const { controller, coverage } = searching(corpus(1, 3), 100, 1, (base) => ({
      ...base,
      async listPage(request) {
        if (request.cursor === '1')
          return { kind: 'page', page: { entries: [], nextCursor: '2', revision: '1' } };
        return base.listPage(request);
      },
    }));
    onTestFinished(() => controller.dispose());

    controller.setSearchActive(true);
    await coverage('complete');

    expect(controller.getSnapshot().entries.map(fileEntryToTreePath)).toContain(
      'folder-0000/doc-00002.md',
    );
  });

  test('a search stops loading at the entry budget, reports partial cover, and goes back under the budget after it', async () => {
    const budget = 40;
    const { controller, requests, coverage } = searching(corpus(30, 10), budget, 50);
    await settle();

    controller.setSearchActive(true);
    await coverage('partial');

    expect(controller.stats().retainedEntries).toBeGreaterThanOrEqual(budget);
    expect(requests.length).toBeLessThan(1 + 30);

    controller.setSearchActive(false);

    expect(controller.getSnapshot().searchCoverage).toBe('idle');
    expect(controller.stats().retainedEntries).toBeLessThanOrEqual(budget);
    controller.dispose();
  });

  test('a search stops inside one large folder at the entry budget and keeps what it loaded', async () => {
    const budget = 30;
    const pageSize = 10;
    const { controller, requests, coverage } = searching(corpus(1, 200), budget, pageSize);
    await settle();

    controller.setSearchActive(true);
    await coverage('partial');

    const retained = controller.stats().retainedEntries;
    expect(retained).toBeGreaterThanOrEqual(budget);
    expect(retained).toBeLessThanOrEqual(budget + pageSize);
    expect(requests.filter((path) => path === 'folder-0000').length).toBeLessThanOrEqual(
      budget / pageSize + 1,
    );
    controller.dispose();
  });

  test('a search reports partial cover when a folder cannot be read', async () => {
    const { controller, coverage } = searching(corpus(3, 5), 1_000, 2, (base) => ({
      ...base,
      listPage: (request) =>
        request.path === 'folder-0001'
          ? Promise.resolve({ kind: 'http-error', title: 'Unreadable' })
          : base.listPage(request),
    }));
    await settle();

    controller.setSearchActive(true);
    await coverage('partial');

    expect(controller.stats().retainedEntries).toBe(3 + 2 * 5);
    controller.dispose();
  });

  test('disk-only folders are neither fetched ahead nor crawled by a search', async () => {
    const directories = corpus(2, 1);
    directories.get('')?.push({
      kind: 'folder',
      path: '.git',
      size: 0,
      modified: '',
      hasChildren: true,
      localOnly: true,
    });
    directories.set('.git', [
      {
        kind: 'folder',
        path: '.git/objects',
        size: 0,
        modified: '',
        hasChildren: true,
        localOnly: true,
      },
    ]);
    directories.set('.git/objects', [
      {
        kind: 'asset',
        path: '.git/objects/pack',
        assetExt: '',
        mediaKind: null,
        size: 0,
        modified: '',
        referencedBy: [],
        localOnly: true,
      },
    ]);
    const requests: string[] = [];
    const controller = new FileTreeListingController({
      source: source(directories, requests),
      pageSize: 200,
      retainedEntryBudget: 25_000,
      isRelaunchInFlight: () => false,
      folderLookahead: 16,
    });
    controller.configure({
      visibility: { showHiddenFiles: true },
      sort: DEFAULT_DIRECTORY_SORT,
      messages,
    });
    controller.start();
    await settle();

    expect(requests.filter((path) => path.startsWith('.git'))).toEqual([]);

    controller.setSearchActive(true);
    await vi.waitFor(() => expect(controller.getSnapshot().searchCoverage).toBe('complete'));

    expect(requests.filter((path) => path.startsWith('.git'))).toEqual([]);
    controller.dispose();
  });

  test('hovering a disk-only folder does not list it, while hovering a Cloud folder does', async () => {
    const directories = corpus(2, 1);
    directories.get('')?.push({
      kind: 'folder',
      path: '.git',
      size: 0,
      modified: '',
      hasChildren: true,
      localOnly: true,
    });
    directories.set('.git', []);
    const requests: string[] = [];
    const controller = new FileTreeListingController({
      source: source(directories, requests),
      pageSize: 200,
      retainedEntryBudget: 25_000,
      isRelaunchInFlight: () => false,
      folderLookahead: 0,
    });
    controller.configure({
      visibility: { showHiddenFiles: true },
      sort: DEFAULT_DIRECTORY_SORT,
      messages,
    });
    controller.start();
    await settle();
    requests.length = 0;

    controller.prefetchFolder('folder-0000/');
    controller.prefetchFolder('.git/');
    await settle();

    expect(requests).toEqual(['folder-0000']);
    controller.dispose();
  });

  test.each([
    {
      stoppedBy: 'the search closes',
      stop: (controller: FileTreeListingController) => controller.setSearchActive(false),
    },
    {
      stoppedBy: 'the listing is disposed',
      stop: (controller: FileTreeListingController) => controller.dispose(),
    },
  ])('a search crawl ends when $stoppedBy while folders are still loading', async ({ stop }) => {
    const releases: (() => void)[] = [];
    const asked: string[] = [];
    const base = source(corpus(8, 5), []);
    const spinLimit = 10_000;
    const crawl = { stopped: false, budgetChecksAfterStop: 0 };
    const controller = new FileTreeListingController({
      source: {
        ...base,
        listPage: async (request) => {
          asked.push(request.path);
          if (request.path !== '')
            await new Promise<void>((resolve) => {
              releases.push(resolve);
            });
          return base.listPage(request);
        },
      },
      pageSize: 2,
      get retainedEntryBudget() {
        if (crawl.stopped) crawl.budgetChecksAfterStop += 1;
        return crawl.budgetChecksAfterStop > spinLimit ? 0 : 1_000;
      },
      isRelaunchInFlight: () => false,
    });
    controller.configure({ visibility, sort: DEFAULT_DIRECTORY_SORT, messages });
    controller.start();
    await settle();
    controller.setSearchActive(true);
    await vi.waitFor(() => expect(releases.length).toBeGreaterThan(0));
    const askedBeforeStop = [...asked];

    crawl.stopped = true;
    stop(controller);
    for (const release of releases.splice(0)) release();
    await settle();

    expect(
      crawl.budgetChecksAfterStop,
      'the crawl kept looking for folders after it stopped',
    ).toBeLessThan(spinLimit);
    expect(asked).toEqual(askedBeforeStop);
    controller.dispose();
  });

  test('a folder that fails to load after its search closed is read again by the next search', async () => {
    const failures: (() => void)[] = [];
    const reading = { failing: true };
    const { controller, coverage } = searching(corpus(3, 5), 1_000, 2, (base) => ({
      ...base,
      listPage: async (request) => {
        if (request.path === '' || !reading.failing) return base.listPage(request);
        await new Promise<void>((resolve) => {
          failures.push(resolve);
        });
        return { kind: 'http-error', title: 'Unreadable' };
      },
    }));
    await settle();
    controller.setSearchActive(true);
    await vi.waitFor(() => expect(failures.length).toBeGreaterThan(0));

    controller.setSearchActive(false);
    for (const fail of failures.splice(0)) fail();
    await settle();
    reading.failing = false;
    controller.setSearchActive(true);

    await coverage('complete');
    expect(controller.stats().retainedEntries).toBe(3 + 3 * 5);
    controller.dispose();
  });

  test('a search that reopens while its crawl still runs reports loading again', async () => {
    const releases: (() => void)[] = [];
    const { controller, coverage } = searching(corpus(3, 5), 1_000, 2, (base) => ({
      ...base,
      listPage: async (request) => {
        if (request.path !== '')
          await new Promise<void>((resolve) => {
            releases.push(resolve);
          });
        return base.listPage(request);
      },
    }));
    await settle();

    controller.setSearchActive(true);
    await vi.waitFor(() => expect(releases.length).toBeGreaterThan(0));
    controller.setSearchActive(false);
    controller.setSearchActive(true);

    expect(controller.getSnapshot().searchCoverage).toBe('loading');
    const release = setInterval(() => releases.shift()?.(), 0);
    await coverage('complete');
    clearInterval(release);
    controller.dispose();
  });
});

describe('FileTreeListingController reread', () => {
  const controllers: FileTreeListingController[] = [];
  afterEach(() => {
    for (const controller of controllers) controller.dispose();
    controllers.length = 0;
  });

  function harness(
    readRevisions: DirectoryListingSource['readRevisions'] = async () => ({ kind: 'unsupported' }),
  ) {
    const pending: {
      request: DirectoryPageRequest;
      resolve: (result: DirectoryPageResult) => void;
    }[] = [];
    const controller = new FileTreeListingController({
      source: {
        listPage: (request) => {
          const result = Promise.withResolvers<DirectoryPageResult>();
          pending.push({ request, resolve: result.resolve });
          return result.promise;
        },
        readRevisions,
      },
      pageSize: 10,
      retainedEntryBudget: 100,
      isRelaunchInFlight: () => false,
    });
    controllers.push(controller);
    controller.configure({ visibility, sort: DEFAULT_DIRECTORY_SORT, messages });
    controller.start();
    const reply = (index: number, entries: FileEntry[]) => {
      const request = pending[index];
      expect(request).toBeDefined();
      request?.resolve({
        kind: 'page',
        page: { entries, nextCursor: null, revision: '1' },
      });
    };
    return { controller, pending, reply };
  }

  const page = (path: string): FileEntry => ({
    kind: 'document',
    documentPath: path,
    docExt: '.md',
    size: 0,
    modified: '',
  });
  const folder = (path: string): FileEntry => ({ kind: 'folder', path, size: 0, modified: '' });

  function track(reread: Promise<void>): () => boolean {
    let settled = false;
    void reread.then(() => {
      settled = true;
    });
    return () => settled;
  }

  test('a reread of an open folder settles once a read sent after it has listed the folder', async () => {
    const { controller, pending, reply } = harness();
    await settle();
    reply(0, [folder('notes')]);
    await settle();
    controller.observeExpandedFolderPaths(['notes/']);
    await settle();
    reply(1, []);
    await settle();

    const settled = track(controller.reread('notes'));
    await settle();

    expect(pending.map((entry) => entry.request.path)).toEqual(['', 'notes', 'notes']);
    expect(settled()).toBe(false);
    reply(2, [page('notes/Ideas.md')]);
    await settle();
    expect(settled()).toBe(true);
    expect(controller.getSnapshot().entries.map(fileEntryToTreePath)).toContain('notes/Ideas.md');
  });

  test('a reread asked while a read is already out waits for the read sent after it', async () => {
    const { controller, pending, reply } = harness();
    await settle();

    const settled = track(controller.reread(''));
    reply(0, [page('old.md')]);
    await settle();

    expect(settled()).toBe(false);
    expect(pending).toHaveLength(2);
    reply(1, [page('old.md'), page('Ideas.md')]);
    await settle();
    expect(settled()).toBe(true);
  });

  test('a reread of a folder the tree never listed reads its nearest listed parent', async () => {
    const { controller, pending, reply } = harness();
    await settle();
    reply(0, []);
    await settle();

    const settled = track(controller.reread('notes/drafts'));
    await settle();

    expect(pending.map((entry) => entry.request.path)).toEqual(['', '']);
    expect(settled()).toBe(false);
    reply(1, [folder('notes')]);
    await settle();
    expect(settled()).toBe(true);
  });

  test('a reread whose read fails reads the folder again once the connection is back, though its revision is unchanged', async () => {
    const { controller, pending, reply } = harness(async (paths) => ({
      kind: 'revisions',
      revisions: new Map(paths.map((path) => [path, '1'])),
    }));
    await settle();
    reply(0, [page('source.md')]);
    await settle();

    const settled = track(controller.reread(''));
    await settle();
    pending[1]?.resolve({ kind: 'network-error', cause: new TypeError('Failed to fetch') });
    await settle();
    expect(settled()).toBe(false);

    await controller.recover();
    await settle();

    expect(pending.map((entry) => entry.request.path)).toEqual(['', '', '']);
    reply(2, [page('source.md')]);
    await settle();
    expect(settled()).toBe(true);
  });

  test('a reread whose read fails waits for a later read, and ends when the tree goes', async () => {
    const { controller, pending, reply } = harness();
    await settle();
    reply(0, []);
    await settle();

    const settled = track(controller.reread(''));
    await settle();
    expect(pending.map((entry) => entry.request.path)).toEqual(['', '']);
    pending[1]?.resolve({ kind: 'network-error', cause: new TypeError('Failed to fetch') });
    await settle();
    expect(settled()).toBe(false);

    controller.dispose();
    await settle();
    expect(settled()).toBe(true);
  });
});
