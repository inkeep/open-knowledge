import { DEFAULT_DIRECTORY_SORT } from '@inkeep/openknowledge-core';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { FileTreeListingController } from './file-tree-listing-controller';
import type { DirectoryListingSource } from './file-tree-listing-source';
import type { FileEntry } from './file-tree-utils';

const messages = {
  fallbackErrorTitle: 'Failed to load documents',
  couldNotReachServerTitle: 'Could not reach server',
};
const visibility = { showHiddenFiles: false };

function doc(documentPath: string): FileEntry {
  return { kind: 'document', documentPath, docExt: '.md', size: 1, modified: '' };
}

function folder(path: string): FileEntry {
  return { kind: 'folder', path, size: 0, modified: '', hasChildren: true };
}

function shownNames(controller: FileTreeListingController): string[] {
  return controller
    .getSnapshot()
    .entries.map((entry) =>
      entry.kind === 'folder' ? `${entry.path}/` : (entry.documentPath ?? ''),
    )
    .sort();
}

function heldSource() {
  const held = new Map<string, PromiseWithResolvers<FileEntry[]>>();
  const answer = (path: string) => {
    let pending = held.get(path);
    if (pending === undefined) {
      pending = Promise.withResolvers<FileEntry[]>();
      held.set(path, pending);
    }
    return pending;
  };
  const source: DirectoryListingSource = {
    async listPage(request) {
      const entries = await answer(request.path).promise;
      return {
        kind: 'page',
        page: { entries, nextCursor: null, revision: '1' },
      };
    },
    async readRevisions() {
      return { kind: 'unsupported' };
    },
  };
  return {
    source,
    asked: (path: string) => held.has(path),
    release: (path: string, entries: FileEntry[]) => answer(path).resolve(entries),
  };
}

function switchableSource(entries: () => FileEntry[] | 'offline'): DirectoryListingSource {
  return {
    async listPage() {
      const current = entries();
      if (current === 'offline') throw new TypeError('Failed to fetch');
      return {
        kind: 'page',
        page: { entries: current, nextCursor: null, revision: '1' },
      };
    },
    async readRevisions(paths) {
      if (entries() === 'offline') throw new TypeError('Failed to fetch');
      return { kind: 'revisions', revisions: new Map(paths.map((path) => [path, '1'])) };
    },
  };
}

async function settle(): Promise<void> {
  for (let index = 0; index < 5; index += 1) await new Promise((resolve) => setTimeout(resolve, 0));
}

const controllers: FileTreeListingController[] = [];

function controllerFor(
  source: DirectoryListingSource,
  savedEntries: FileTreeListingSavedEntries | undefined,
) {
  const controller = new FileTreeListingController({
    source,
    pageSize: 200,
    retainedEntryBudget: 25_000,
    isRelaunchInFlight: () => false,
    ...(savedEntries === undefined ? {} : { savedEntries }),
  });
  controllers.push(controller);
  controller.configure({ visibility, sort: DEFAULT_DIRECTORY_SORT, messages });
  return controller;
}

type FileTreeListingSavedEntries = {
  read: () => Promise<readonly FileEntry[] | null>;
  write: (entries: readonly FileEntry[]) => void;
};

afterEach(() => {
  vi.useRealTimers();
  for (const controller of controllers.splice(0)) controller.dispose();
});

describe('the file tree on a load with a tree saved on this device', () => {
  test('shows the saved tree at once while the first listing is still on its way', async () => {
    const held = heldSource();
    const controller = controllerFor(held.source, {
      read: async () => [doc('kept-on-device')],
      write: () => {},
    });

    controller.start();
    await settle();

    expect(held.asked('')).toBe(true);
    expect(shownNames(controller)).toEqual(['kept-on-device']);
    expect(controller.getSnapshot().loading).toBe(false);
    expect(controller.getSnapshot().error).toBeNull();
    expect(controller.showingSavedEntries).toBe(true);
  });

  test('an open folder with saved rows is read again without a loading mark', async () => {
    const held = heldSource();
    const controller = controllerFor(held.source, {
      read: async () => [folder('notes'), doc('notes/plan')],
      write: () => {},
    });

    controller.start();
    controller.observeExpandedFolderPaths(['notes/']);
    await settle();

    expect(held.asked('notes')).toBe(true);
    expect(shownNames(controller)).toEqual(['notes/', 'notes/plan']);
    expect([...controller.getSnapshot().loadingDirectories]).toEqual([]);
  });

  test('the first listing keeps the saved rows of an open folder until its own listing arrives, and drops those of a closed folder', async () => {
    const held = heldSource();
    const controller = controllerFor(held.source, {
      read: async () => [
        folder('notes'),
        doc('notes/plan'),
        folder('archive'),
        doc('archive/old'),
        doc('deleted-elsewhere'),
      ],
      write: () => {},
    });
    controller.start();
    controller.observeExpandedFolderPaths(['notes/']);
    await settle();

    held.release('', [folder('notes'), folder('archive'), doc('created-elsewhere')]);
    await settle();

    expect(shownNames(controller)).toEqual([
      'archive/',
      'created-elsewhere',
      'notes/',
      'notes/plan',
    ]);
    expect(controller.showingSavedEntries).toBe(false);

    held.release('notes', [doc('notes/plan'), doc('notes/agenda')]);
    await settle();

    expect(shownNames(controller)).toEqual([
      'archive/',
      'created-elsewhere',
      'notes/',
      'notes/agenda',
      'notes/plan',
    ]);
  });

  test('a saved tree that arrives after the first listing is not shown', async () => {
    const held = heldSource();
    const savedRead = Promise.withResolvers<readonly FileEntry[] | null>();
    const controller = controllerFor(held.source, {
      read: () => savedRead.promise,
      write: () => {},
    });
    controller.start();
    held.release('', [doc('from-server')]);
    await settle();

    savedRead.resolve([doc('kept-on-device')]);
    await settle();

    expect(shownNames(controller)).toEqual(['from-server']);
    expect(controller.showingSavedEntries).toBe(false);
  });
});

describe('the file tree when the cloud cannot be reached', () => {
  test('a cold start offline shows the tree saved on this device', async () => {
    const saved = [doc('kept-on-device')];
    const controller = controllerFor(
      switchableSource(() => 'offline'),
      {
        read: async () => saved,
        write: () => {},
      },
    );
    controller.start();
    await settle();
    const snapshot = controller.getSnapshot();
    expect(snapshot.entries.map((entry) => entry.documentPath)).toEqual(['kept-on-device']);
    expect(snapshot.loading).toBe(false);
    expect(snapshot.error).toBe('Could not reach server');
    expect(controller.showingSavedEntries).toBe(true);
  });

  test('the first server listing after reconnecting replaces the saved tree completely', async () => {
    let state: FileEntry[] | 'offline' = 'offline';
    const controller = controllerFor(
      switchableSource(() => state),
      {
        read: async () => [doc('deleted-elsewhere'), doc('still-here')],
        write: () => {},
      },
    );
    controller.start();
    await settle();
    expect(controller.showingSavedEntries).toBe(true);
    state = [doc('still-here'), doc('created-elsewhere')];
    await controller.recover();
    await settle();
    expect(
      controller
        .getSnapshot()
        .entries.map((entry) => entry.documentPath)
        .sort(),
    ).toEqual(['created-elsewhere', 'still-here']);
    expect(controller.showingSavedEntries).toBe(false);
    expect(controller.getSnapshot().error).toBeNull();
  });

  test('a successful listing is saved for the next offline start', async () => {
    vi.useFakeTimers();
    const write = vi.fn();
    const controller = controllerFor(
      switchableSource(() => [doc('online-doc')]),
      {
        read: async () => null,
        write,
      },
    );
    controller.start();
    await vi.advanceTimersByTimeAsync(300);
    expect(write).toHaveBeenCalledTimes(1);
    expect(write.mock.calls[0]?.[0].map((entry: FileEntry) => entry.documentPath)).toEqual([
      'online-doc',
    ]);
  });

  test('a listing saved during an upload keeps the row but not its upload state', async () => {
    vi.useFakeTimers();
    const write = vi.fn();
    const uploading: FileEntry = {
      kind: 'asset',
      path: 'a.png',
      assetExt: 'png',
      mediaKind: 'image',
      size: 1,
      modified: '',
      uploadState: 'uploading',
    };
    const controller = controllerFor(
      switchableSource(() => [uploading]),
      { read: async () => null, write },
    );
    controller.start();
    await vi.advanceTimersByTimeAsync(300);

    const written: FileEntry[] = write.mock.calls[0]?.[0];
    expect(written.map((entry) => ('path' in entry ? entry.path : entry.documentPath))).toEqual([
      'a.png',
    ]);
    expect(written[0]).not.toHaveProperty('uploadState');
  });

  test('a saved tree that does not match the entry shape is ignored', async () => {
    const controller = controllerFor(
      switchableSource(() => 'offline'),
      { read: async () => [{ kind: 'bogus' }] as unknown as FileEntry[], write: () => {} },
    );
    controller.start();
    await settle();

    expect(controller.getSnapshot().entries).toEqual([]);
    expect(controller.showingSavedEntries).toBe(false);
  });

  test('without saved entries the offline tree stays empty with the error', async () => {
    const controller = controllerFor(
      switchableSource(() => 'offline'),
      undefined,
    );
    controller.start();
    await settle();
    expect(controller.getSnapshot().entries).toEqual([]);
    expect(controller.getSnapshot().error).toBe('Could not reach server');
  });
});
