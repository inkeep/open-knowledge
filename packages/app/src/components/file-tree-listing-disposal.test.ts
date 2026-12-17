import { createPublicApiClient, type PublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { expect, onTestFinished, test, vi } from 'vitest';
import {
  FileTreeListingController,
  type FileTreeListingSnapshot,
} from './file-tree-listing-controller';
import { createNamespaceListingSource } from './file-tree-listing-sources';
import { fixtureId, parseNamespaceRequest } from './file-tree-namespace.test-helper';

const FILES = '/v1/brains/local/files';
const UPDATED_AT = '2026-10-01T00:00:00.000Z';

function folderItem(path: string) {
  return {
    kind: 'folder',
    id: fixtureId('folder', path),
    brainId: 'brn_01jcx3r7m8e9fq2v5w6yz0fixt',
    path,
    createdAt: UPDATED_AT,
    updatedAt: UPDATED_AT,
    hasChildren: true,
  };
}

function documentItem(path: string) {
  return {
    kind: 'document',
    id: fixtureId('document', path),
    brainId: 'brn_01jcx3r7m8e9fq2v5w6yz0fixt',
    path,
    createdAt: UPDATED_AT,
    updatedAt: UPDATED_AT,
    title: path,
    documentType: 'markdown',
    size: 1,
    historyBytes: 0,
    version: 'e.1',
    executable: false,
  };
}

function filesPage(items: readonly object[], nextCursor: string | null = null): Response {
  return Response.json({ items, nextCursor, folderRevision: '1' });
}

interface Asked {
  readonly path: string;
  readonly folderPath: string | null;
}

function recordingApi(
  answer: (asked: Asked) => Response | Promise<Response>,
  token?: () => Promise<undefined> | undefined,
) {
  const sent: string[] = [];
  const client = createPublicApiClient({
    connection: { connectionType: 'cli' },
    validation: 'full',
    origin: 'https://brain.example',
    ...(token === undefined ? {} : { token }),
    fetch: async (input) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const asked = {
        path: url.pathname,
        folderPath: parseNamespaceRequest(url.href)?.parentPath || null,
      };
      sent.push(asked.folderPath === null ? asked.path : `${asked.path} ${asked.folderPath}`);
      return answer(asked);
    },
  });
  return { client, sent };
}

function reached(
  tree: FileTreeListingController,
  holds: (snapshot: FileTreeListingSnapshot) => boolean,
): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  let unsubscribe = () => {};
  const check = () => {
    if (!holds(tree.getSnapshot())) return;
    unsubscribe();
    resolve();
  };
  unsubscribe = tree.subscribe(check);
  check();
  return promise;
}

function lists(path: string) {
  return (snapshot: FileTreeListingSnapshot) =>
    snapshot.entries.some(
      (entry) =>
        (entry.kind === 'folder' && entry.path === path) ||
        (entry.kind === 'document' && entry.documentPath === path),
    );
}

function newTree(source: ReturnType<typeof createNamespaceListingSource>) {
  const tree = new FileTreeListingController({
    source,
    pageSize: 1,
    retainedEntryBudget: 100,
    isRelaunchInFlight: () => false,
  });
  onTestFinished(() => tree.dispose());
  return tree;
}

test('disposing a tree stops folder reads queued while its source is connecting', async () => {
  const connecting = Promise.withResolvers<void>();
  const connection = Promise.withResolvers<PublicApiClient>();
  const source = createNamespaceListingSource(
    () => {
      connecting.resolve();
      return connection.promise;
    },
    () => 'local',
  );
  const listing = vi.spyOn(source, 'listPage');
  const revisions = vi.spyOn(source, 'readRevisions');
  const tree = new FileTreeListingController({
    source,
    pageSize: 10,
    retainedEntryBudget: 100,
    isRelaunchInFlight: () => false,
  });
  onTestFinished(() => tree.dispose());
  tree.start();
  await connecting.promise;
  tree.handleFilesChanged(undefined);
  expect(revisions.mock.calls.map(([paths]) => paths)).toEqual([['']]);
  tree.dispose();

  const sent: string[] = [];
  connection.resolve(
    createPublicApiClient({
      connection: { connectionType: 'cli' },
      validation: 'full',
      origin: 'https://brain.example',
      fetch: async (input) => {
        const path = new URL(input instanceof Request ? input.url : String(input)).pathname;
        sent.push(path);
        return new Response(null, { status: 404 });
      },
    }),
  );
  await Promise.allSettled(
    [...listing.mock.results, ...revisions.mock.results].map((result) => result.value),
  );
  expect(sent).toEqual([]);
});

test('disposing a tree stops the check on folders a shortened listing kept', async () => {
  const refreshAsked = Promise.withResolvers<void>();
  const refresh = Promise.withResolvers<Response>();
  let rootListings = 0;
  let signIn: () => Promise<undefined> | undefined = () => undefined;
  const { client, sent } = recordingApi(
    ({ folderPath }) => {
      if (folderPath === 'x') return filesPage([documentItem('x/a.md')]);
      rootListings += 1;
      if (rootListings === 1) return filesPage([folderItem('x')]);
      refreshAsked.resolve();
      return refresh.promise;
    },
    () => signIn(),
  );
  const source = createNamespaceListingSource(
    async () => client,
    () => 'local',
  );
  const revisions = vi.spyOn(source, 'readRevisions');
  const tree = newTree(source);
  tree.start();
  await reached(tree, lists('x'));
  tree.ensureDirectoriesLoaded(['x']);
  await reached(tree, lists('x/a.md'));
  tree.handleFilesChanged(['']);
  await refreshAsked.promise;

  const checking = Promise.withResolvers<void>();
  const signedIn = Promise.withResolvers<undefined>();
  signIn = () => {
    checking.resolve();
    return signedIn.promise;
  };
  refresh.resolve(filesPage([folderItem('y')], 'more'));
  await checking.promise;
  expect(revisions.mock.calls.map(([paths]) => paths)).toEqual([['x']]);
  expect(sent).toEqual([FILES, `${FILES} x`, FILES]);
  const sentBeforeClose = sent.length;
  tree.dispose();

  signedIn.resolve(undefined);
  await Promise.allSettled(revisions.mock.results.map((result) => result.value));
  expect(sent.slice(sentBeforeClose)).toEqual([]);
});

test('disposing a tree stops a folder read that took over a queued prefetch', async () => {
  let signIn: () => Promise<undefined> | undefined = () => undefined;
  const { client, sent } = recordingApi(
    ({ folderPath }) => filesPage(folderPath === null ? [folderItem('x')] : []),
    () => signIn(),
  );
  const source = createNamespaceListingSource(
    async () => client,
    () => 'local',
  );
  const listing = vi.spyOn(source, 'listPage');
  const tree = newTree(source);
  tree.start();
  await reached(tree, lists('x'));

  const prefetching = Promise.withResolvers<void>();
  const signedIn = Promise.withResolvers<undefined>();
  signIn = () => {
    prefetching.resolve();
    return signedIn.promise;
  };
  tree.prefetchFolder('x/');
  await prefetching.promise;
  tree.ensureDirectoriesLoaded(['x']);
  expect(tree.getSnapshot().loadingDirectories).toEqual(new Set(['x/']));
  expect(listing.mock.calls.map(([request]) => request.path)).toEqual(['', 'x']);
  expect(sent).toEqual([FILES]);
  tree.dispose();

  signedIn.resolve(undefined);
  await Promise.allSettled(listing.mock.results.map((result) => result.value));
  expect(listing.mock.calls.map(([request]) => request.path)).toEqual(['', 'x']);
  expect(sent).toEqual([FILES]);
});

test("a restarted tree checks its folders while the closed start's check is still connecting", async () => {
  const connecting = Promise.withResolvers<void>();
  const connection = Promise.withResolvers<PublicApiClient>();
  const source = createNamespaceListingSource(
    () => {
      connecting.resolve();
      return connection.promise;
    },
    () => 'local',
  );
  const listing = vi.spyOn(source, 'listPage');
  const revisions = vi.spyOn(source, 'readRevisions');
  const tree = newTree(source);
  tree.start();
  await connecting.promise;
  const closedCheck = tree.recover();
  expect(revisions.mock.calls.map(([paths]) => paths)).toEqual([['']]);
  tree.dispose();
  tree.start();
  const restartedCheck = tree.recover();

  expect(revisions.mock.calls.map(([paths]) => paths)).toEqual([[''], ['']]);

  const { client, sent } = recordingApi(() => filesPage([]));
  connection.resolve(client);
  await Promise.all([closedCheck, restartedCheck]);
  await Promise.allSettled(listing.mock.results.map((result) => result.value));
  expect(sent).toEqual([FILES]);
});
