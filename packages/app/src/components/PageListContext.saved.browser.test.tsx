import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { brainCapabilities } from '@inkeep/openknowledge-core/public-api';
import type { FileEntry } from '@inkeep/openknowledge-core/schemas/api';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { listedOrDaemonUploadView } from '@/editor/components/asset-upload-view';
import { isAuthoritativeListing } from '@/editor/listed-file-targets';
import {
  __resetPageListCacheForTests,
  currentDocumentIndex,
  getPageListCache,
} from '@/editor/page-list-cache';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { __resetBrainListingForTests } from '@/lib/brain-listing';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { createDesktopClients } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import {
  createLocalEndpointStandIn,
  type LocalEndpointStandIn,
} from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { emitDocumentsChanged } from '@/lib/documents-events';
import {
  __resetDocumentListInflightForTests,
  fetchDocumentListShared,
} from '@/lib/documents-fetch';
import { readOfflineListing, writeOfflineListing } from '@/lib/offline-listing-store';
import { presentPendingBrain } from '@/lib/pending-brain-presentation';
import { readSavedPageList } from '@/lib/saved-page-list';
import {
  assetItem,
  documentItem,
  filePageAnswer,
  folderItem,
} from '@/test-utils/file-items.test-helper';
import { PageListProvider, usePageList } from './PageListContext';
import { resolvePageAddress } from './page-address';

const CLOUD_SERVER = 'https://cloud.example';
const ACCOUNT = 'usr_ada';
const UNLISTED = storedDocumentPath('written-elsewhere.md');
const STORED_FILE = 'notes/large.txt';
const STORED_FILE_SHA = 'a'.repeat(64);
const ENDED_UPLOAD = 'notes/scan.pdf';
const SETTLE = { timeout: 10_000 };

interface ListingAnswer {
  readonly items: readonly FileEntry[];
  readonly etag: string;
}

let respond: (
  ifNoneMatch: string | null,
  brainId: string,
) => ListingAnswer | Promise<ListingAnswer> | 'offline';
let askedEtags: (string | null)[] = [];

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

function page(path: string) {
  return {
    kind: 'document',
    docName: path,
    path,
    docExt: '.md',
    title: path,
    size: 1,
  };
}

function servedPages(etag: string, paths: readonly string[]): ListingAnswer {
  return {
    items: paths.map((path) => documentItem(path, { title: path, size: 1 })),
    etag,
  };
}

function serveCloudListing(): LocalEndpointStandIn {
  const endpoint = createLocalEndpointStandIn();
  installClients(
    createDesktopClients({
      cloudServer: issued(parseCloudServer(CLOUD_SERVER)),
      ...endpoint.inputs,
    }),
  );
  endpoint.answerCloud('brains.files.list', async (request) => {
    const url = new URL(request.url);
    const ifNoneMatch = request.headers.get('if-none-match');
    askedEtags.push(ifNoneMatch);
    const answer = await respond(ifNoneMatch, /\/brains\/([^/]+)\//.exec(url.pathname)?.[1] ?? '');
    if (answer === 'offline') throw new TypeError('Failed to fetch');
    if (ifNoneMatch === answer.etag)
      return new Response(null, { status: 304, headers: { etag: answer.etag } });
    return filePageAnswer(answer.items, { etag: answer.etag });
  });
  return endpoint;
}

function showCloudBrain(brainId: string = crypto.randomUUID()): string {
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: issued(parseCloudServer(CLOUD_SERVER)), accountId: ACCOUNT },
      workspaceId: 'workspace',
      brainId: issued(parseCloudBrainId(brainId)),
    },
    name: 'Handbook',
  });
  setBrowserBrainId(brainId);
  bindBrowserBrainPrincipal({
    id: ACCOUNT,
    displayName: 'Ada',
    displayEmail: '',
    display_name: 'Ada',
    display_email: '',
    source: 'authenticated',
    createdAt: '2026-11-18T00:00:00.000Z',
    ...brainCapabilities({ kind: 'role', role: 'editor', workspaceReadOnly: false }),
  });
  return brainId;
}

let addListedPage: ReturnType<typeof usePageList>['addPage'] = () => {};

function Probe() {
  const listing = usePageList();
  addListedPage = listing.addPage;
  const address = resolvePageAddress(
    { kind: 'doc', path: UNLISTED },
    { ...listing, index: listing.documentIndex },
    {
      canCreate: false,
      listingAuthoritative: isAuthoritativeListing({
        loading: listing.loading,
        error: listing.error,
        savedListing: listing.savedListing,
      }),
    },
  );
  return (
    <>
      <span data-testid="pages">{[...listing.pages].sort().join(',')}</span>
      <span data-testid="page-dates">
        {[...listing.pages]
          .sort()
          .map(
            (documentPath) =>
              `${documentPath}=${listing.pageMeta.get(documentPath)?.modified ?? ''}`,
          )
          .join(',')}
      </span>
      <span data-testid="state">
        {listing.savedListing
          ? 'saved'
          : listing.loading
            ? 'loading'
            : listing.listed
              ? 'listed'
              : 'nothing'}
      </span>
      <span data-testid="loading">{String(listing.loading)}</span>
      <span data-testid="error">{listing.error === null ? 'none' : 'shown'}</span>
      <span data-testid="unlisted-address">{address.kind}</span>
      <span data-testid="stored-file">
        {listing.assetVersions.get(STORED_FILE) ?? 'no version'},
        {listing.storedFileReasons.get(STORED_FILE) ?? 'no reason'}
      </span>
      <span data-testid="stored-file-listed">{String(listing.assetPaths.has(STORED_FILE))}</span>
      <span data-testid="ended-upload">
        {listedOrDaemonUploadView(listing.uploadStates.get(ENDED_UPLOAD), undefined).kind}
      </span>
    </>
  );
}

function shown(
  testId:
    | 'pages'
    | 'page-dates'
    | 'state'
    | 'loading'
    | 'error'
    | 'unlisted-address'
    | 'stored-file'
    | 'stored-file-listed'
    | 'ended-upload',
): string | null {
  return screen.getByTestId(testId).textContent;
}

function listedInCache(): string | undefined {
  const pages = getPageListCache()?.pages;
  return pages === undefined ? undefined : [...pages].sort().join(',');
}

function mount(): void {
  render(
    <PageListProvider>
      <Probe />
    </PageListProvider>,
  );
}

function simulateReload(): void {
  cleanup();
  __resetDocumentListInflightForTests();
  __resetBrainListingForTests();
  __resetPageListCacheForTests();
}

async function loadOnceAndReload(): Promise<void> {
  mount();
  await waitFor(() => expect(shown('state')).toBe('listed'), SETTLE);
  await waitFor(async () => expect(await readOfflineListing('page-list')).not.toBeNull(), SETTLE);
  simulateReload();
}

function observePageListWrites(): readonly unknown[] {
  const writes: unknown[] = [];
  const originalPut = IDBObjectStore.prototype.put;
  onTestFinished(() => {
    IDBObjectStore.prototype.put = originalPut;
  });
  IDBObjectStore.prototype.put = function (value, key) {
    if (this.name === 'listings' && key === 'page-list') writes.push(value);
    return key === undefined ? originalPut.call(this, value) : originalPut.call(this, value, key);
  };
  return writes;
}

async function afterEarlierListingWrites(): Promise<void> {
  const mark = crypto.randomUUID();
  await writeOfflineListing('write-barrier', mark);
  expect(await readOfflineListing('write-barrier')).toBe(mark);
}

beforeEach(() => {
  askedEtags = [];
  respond = () => servedPages('"r1"', ['first.md', 'second.md']);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  serveCloudListing();
  showCloudBrain();
});

afterEach(() => {
  cleanup();
  __resetDocumentListInflightForTests();
  __resetBrainListingForTests();
  switchBrainScope({ brainPath: null });
  setBrowserBrainId(null);
  vi.restoreAllMocks();
});

test('a listing the server answers 304 to does not rewrite the saved page list', async () => {
  await writeOfflineListing('page-list', {
    v: 3,
    entries: [page('first.md'), page('second.md')],
    etag: '"r1"',
  });
  const writes = observePageListWrites();
  mount();
  await waitFor(() => expect(shown('state')).toBe('listed'), SETTLE);
  expect(shown('pages')).toBe('first.md,second.md');
  await afterEarlierListingWrites();
  expect(writes).toHaveLength(0);
});

test('a saved page list keeps each page date whether the row was saved with modified or updatedAt', async () => {
  await writeOfflineListing('page-list', {
    v: 3,
    entries: [
      { ...page('first.md'), modified: '2026-11-01T08:00:00.000Z' },
      { ...page('second.md'), updatedAt: '2026-11-02T09:00:00.000Z' },
    ],
    etag: '"r1"',
  });
  mount();
  await waitFor(() => expect(shown('state')).toBe('listed'), SETTLE);
  expect(askedEtags).toContain('"r1"');
  expect(shown('page-dates')).toBe(
    'first.md=2026-11-01T08:00:00.000Z,second.md=2026-11-02T09:00:00.000Z',
  );
});

test('a saved listing that collapsed same-stem pages requires a fresh listing', async () => {
  await writeOfflineListing('page-list', {
    v: 3,
    entries: [page('plan.md'), { ...page('plan.md'), path: 'plan.mdx', docExt: '.mdx' }],
    etag: '"r1"',
  });
  const saved = await readSavedPageList();
  expect(saved?.entries).toHaveLength(2);
  expect(saved?.entries[0]).toHaveProperty('documentPath', 'plan.md');
  expect(saved?.entries[0]).not.toHaveProperty('docName');
  expect(saved?.etag).toBeUndefined();
});

test('a saved folder without an ID is refreshed even when the server ETag has not changed', async () => {
  const folder = folderItem('notes');
  await writeOfflineListing('page-list', {
    v: 3,
    entries: [{ kind: 'folder', path: 'notes' }],
    etag: '"r1"',
  });
  const held = Promise.withResolvers<ListingAnswer>();
  respond = () => held.promise;

  mount();

  await waitFor(() => expect(shown('state')).toBe('saved'), SETTLE);
  await waitFor(() => expect(askedEtags).toEqual([null]), SETTLE);
  await act(async () => held.resolve({ items: [folder], etag: '"r1"' }));

  await waitFor(() => expect(shown('state')).toBe('listed'), SETTLE);
  await waitFor(
    async () =>
      expect(await readSavedPageList()).toMatchObject({
        entries: [{ kind: 'folder', folderId: folder.id, path: 'notes' }],
        etag: '"r1"',
      }),
    SETTLE,
  );
});

test('a listing with a newer ETag rewrites the saved page list', async () => {
  await writeOfflineListing('page-list', {
    v: 3,
    entries: [page('first.md'), page('second.md')],
    etag: '"r1"',
  });
  const writes = observePageListWrites();
  respond = () => servedPages('"r2"', ['first.md', 'second.md', 'third.md']);
  mount();
  await waitFor(() => expect(shown('state')).toBe('listed'), SETTLE);
  expect(shown('pages')).toBe('first.md,second.md,third.md');
  await waitFor(async () => expect((await readSavedPageList())?.etag).toBe('"r2"'), SETTLE);
  expect(writes).toHaveLength(1);
});

test('a newer listing another surface fetched first still reaches the saved page list', async () => {
  await writeOfflineListing('page-list', {
    v: 3,
    entries: [page('first.md'), page('second.md')],
    etag: '"r1"',
  });
  mount();
  await waitFor(() => expect(shown('state')).toBe('listed'), SETTLE);
  respond = () => servedPages('"r2"', ['first.md', 'second.md', 'third.md']);
  await fetchDocumentListShared({ fresh: true });
  askedEtags = [];

  act(() => emitDocumentsChanged(['files']));

  await waitFor(() => expect(shown('pages')).toBe('first.md,second.md,third.md'), SETTLE);
  expect(askedEtags).toEqual(['"r2"']);
  await waitFor(async () => expect((await readSavedPageList())?.etag).toBe('"r2"'), SETTLE);
});

test('a reload shows the saved page list at once while the listing is on its way, and the listing confirms it', async () => {
  await loadOnceAndReload();
  const held = Promise.withResolvers<ListingAnswer>();
  respond = () => held.promise;

  mount();

  await waitFor(() => expect(shown('state')).toBe('saved'), SETTLE);
  expect(shown('pages')).toBe('first.md,second.md');

  await act(async () => held.resolve({ items: [], etag: '"r1"' }));

  await waitFor(() => expect(shown('state')).toBe('listed'), SETTLE);
  expect(shown('pages')).toBe('first.md,second.md');
});

test('while the saved page list waits for the server, existence checks still see the listing as loading and links see no listing', async () => {
  await loadOnceAndReload();
  const held = Promise.withResolvers<ListingAnswer>();
  respond = () => held.promise;

  mount();

  await waitFor(() => expect(shown('state')).toBe('saved'), SETTLE);
  expect(shown('loading')).toBe('true');
  expect(getPageListCache()).toBeNull();

  await act(async () => held.resolve({ items: [], etag: '"r1"' }));

  await waitFor(
    () => expect([...(getPageListCache()?.pages ?? [])].sort()).toEqual(['first.md', 'second.md']),
    SETTLE,
  );
  expect(shown('loading')).toBe('false');
});

test('the first listing after a reload asks with the ETag of the saved page list', async () => {
  await loadOnceAndReload();
  askedEtags = [];
  respond = (ifNoneMatch) =>
    ifNoneMatch === '"r1"'
      ? servedPages('"r2"', ['first.md', 'second.md', 'third.md'])
      : servedPages('"r2"', []);

  mount();

  await waitFor(() => expect(shown('pages')).toBe('first.md,second.md,third.md'), SETTLE);
  expect(shown('state')).toBe('listed');
  expect(askedEtags[0]).toBe('"r1"');
});

test('the saved asset versions and stored-file reasons stay hidden until the server confirms the saved page list', async () => {
  const withStoredFile: ListingAnswer = {
    items: [
      documentItem('first.md', { title: 'first', size: 1 }),
      assetItem(STORED_FILE, {
        assetClass: 'text',
        sha256: STORED_FILE_SHA,
        assetReason: 'over_edit_limit',
      }),
    ],
    etag: '"r1"',
  };
  respond = () => withStoredFile;
  await loadOnceAndReload();
  const held = Promise.withResolvers<ListingAnswer>();
  respond = () => held.promise;

  mount();

  await waitFor(() => expect(shown('state')).toBe('saved'), SETTLE);
  expect(shown('pages')).toBe('first.md');
  expect(shown('stored-file')).toBe('no version,no reason');

  await act(async () => held.resolve({ items: [], etag: '"r1"' }));

  await waitFor(() => expect(shown('state')).toBe('listed'), SETTLE);
  expect(shown('stored-file')).not.toContain('no ');
  expect(shown('stored-file')).toContain('over_edit_limit');
});

test('a listing another surface starts first after a reload also asks with the ETag of the saved page list', async () => {
  await loadOnceAndReload();
  askedEtags = [];

  const startedElsewhere = fetchDocumentListShared();
  mount();
  await startedElsewhere;

  await waitFor(() => expect(shown('state')).toBe('listed'), SETTLE);
  expect(askedEtags[0]).toBe('"r1"');
});

test("switching to a brain with a saved page list shows that list at once and asks with that brain's ETag", async () => {
  const saved = showCloudBrain();
  respond = () => servedPages('"r-saved"', ['saved-brain-page.md']);
  await loadOnceAndReload();
  showCloudBrain();
  respond = () => servedPages('"r-other"', ['other-brain-page.md']);
  mount();
  await waitFor(() => expect(shown('pages')).toBe('other-brain-page.md'), SETTLE);
  const held = Promise.withResolvers<ListingAnswer>();
  respond = (_ifNoneMatch, brainId) =>
    brainId === saved ? held.promise : servedPages('"r-other"', ['other-brain-page.md']);
  askedEtags = [];

  act(() => {
    showCloudBrain(saved);
  });

  await waitFor(() => expect(shown('state')).toBe('saved'), SETTLE);
  expect(shown('pages')).toBe('saved-brain-page.md');
  await waitFor(() => expect(askedEtags).toContain('"r-saved"'), SETTLE);

  await act(async () => held.resolve({ items: [], etag: '"r-saved"' }));

  await waitFor(() => expect(shown('state')).toBe('listed'), SETTLE);
  expect(shown('pages')).toBe('saved-brain-page.md');
});

test('an unlisted page address is not found only once the server has answered, not from the saved page list', async () => {
  await loadOnceAndReload();
  const held = Promise.withResolvers<ListingAnswer>();
  respond = () => held.promise;

  mount();

  await waitFor(() => expect(shown('state')).toBe('saved'), SETTLE);
  expect(shown('unlisted-address')).toBe('awaiting-listing');

  await act(async () => held.resolve(servedPages('"r2"', ['first.md', 'second.md'])));

  await waitFor(() => expect(shown('state')).toBe('listed'), SETTLE);
  expect(shown('unlisted-address')).toBe('not-found');
});

test('a page list saved before listings carried an ETag is still shown at once, and the first listing asks for the whole list', async () => {
  await writeOfflineListing('page-list', {
    v: 3,
    entries: [page('saved.md')],
    truncated: false,
    revision: 'r1',
  });
  const held = Promise.withResolvers<ListingAnswer>();
  respond = () => held.promise;

  mount();

  await waitFor(() => expect(shown('state')).toBe('saved'), SETTLE);
  expect(shown('pages')).toBe('saved.md');
  await waitFor(() => expect(askedEtags).toEqual([null]), SETTLE);

  await act(async () => held.resolve(servedPages('"r2"', ['fresh.md'])));

  await waitFor(() => expect(shown('pages')).toBe('fresh.md'), SETTLE);
  expect(shown('state')).toBe('listed');
});

test('a reload that cannot reach the cloud keeps the saved page list and says it could not load', async () => {
  await loadOnceAndReload();
  respond = () => 'offline';

  mount();

  await waitFor(() => expect(shown('error')).toBe('shown'), SETTLE);
  await waitFor(() => expect(shown('state')).toBe('saved'), SETTLE);
  expect(shown('pages')).toBe('first.md,second.md');
  expect(shown('unlisted-address')).toBe('awaiting-listing');
  await waitFor(() => expect(listedInCache()).toBe('first.md,second.md'), SETTLE);
  expect(getPageListCache()?.confirmed).toBe(false);
});

test('an offline start with nothing saved shows the error, not a saved list', async () => {
  respond = () => 'offline';

  mount();

  await waitFor(() => expect(shown('error')).toBe('shown'), SETTLE);
  expect(shown('state')).toBe('nothing');
  expect(shown('pages')).toBe('');
});

test('a saved page list with a stored-file path outside the brain is not shown', async () => {
  await writeOfflineListing('page-list', {
    v: 3,
    entries: [
      page('saved.md'),
      {
        kind: 'asset',
        path: '../notes.txt',
        assetExt: 'txt',
        referencedBy: [],
        storedFileReason: 'over_edit_limit',
      },
    ],
    etag: '"r1"',
  });
  respond = () => 'offline';

  mount();

  await waitFor(() => expect(shown('error')).toBe('shown'), SETTLE);
  expect(shown('state')).toBe('nothing');
  expect(shown('pages')).toBe('');
  expect(askedEtags).toEqual([null]);
});

test('an earlier saved listing keeps the retained asset reason after confirmation', async () => {
  await writeOfflineListing('page-list', {
    v: 3,
    entries: [
      {
        kind: 'asset',
        path: STORED_FILE,
        assetExt: 'txt',
        referencedBy: [],
        storedFileReason: 'retained_as_file',
      },
    ],
    etag: '"r1"',
  });
  respond = () => ({ items: [], etag: '"r1"' });

  mount();

  await waitFor(() => expect(shown('state')).toBe('listed'), SETTLE);
  expect(shown('stored-file')).toBe('no version,retained_as_asset');
  expect(askedEtags).toEqual(['"r1"']);
});

test('a saved page list with a stored-file reason this app does not know is kept, and that file has no reason', async () => {
  await writeOfflineListing('page-list', {
    v: 3,
    entries: [
      page('saved.md'),
      {
        kind: 'asset',
        path: STORED_FILE,
        assetExt: 'txt',
        referencedBy: [],
        storedFileReason: 'quarantined',
      },
    ],
    etag: '"r1"',
  });
  const held = Promise.withResolvers<ListingAnswer>();
  respond = () => held.promise;

  mount();

  await waitFor(() => expect(shown('state')).toBe('saved'), SETTLE);
  expect(shown('pages')).toBe('saved.md');
  expect(shown('stored-file-listed')).toBe('true');
  expect(shown('stored-file')).toBe('no version,no reason');

  await act(async () => held.resolve({ items: [], etag: '"r1"' }));

  await waitFor(() => expect(shown('state')).toBe('listed'), SETTLE);
  expect(shown('pages')).toBe('saved.md');
  expect(shown('stored-file-listed')).toBe('true');
  expect(shown('stored-file')).toBe('no version,no reason');
  expect(askedEtags).toEqual(['"r1"']);
});

test('a file an earlier build saved as an upload that ended shows as ended, not as uploading, once the cloud confirms the saved page list', async () => {
  await writeOfflineListing('page-list', {
    v: 3,
    entries: [
      page('saved.md'),
      { kind: 'asset', path: ENDED_UPLOAD, assetExt: 'pdf', referencedBy: [], state: 'unfinished' },
    ],
    etag: '"r1"',
  });
  const held = Promise.withResolvers<ListingAnswer>();
  respond = () => held.promise;

  mount();

  await waitFor(() => expect(shown('state')).toBe('saved'), SETTLE);

  await act(async () => held.resolve({ items: [], etag: '"r1"' }));

  await waitFor(() => expect(shown('state')).toBe('listed'), SETTLE);
  expect(askedEtags).toEqual(['"r1"']);
  expect(shown('pages')).toBe('saved.md');
  expect(shown('ended-upload')).toBe('unfinished');
});

test('a saved page list with an entry of a kind this app does not know still shows its pages', async () => {
  await writeOfflineListing('page-list', {
    v: 3,
    entries: [
      page('saved.md'),
      { kind: 'mount', path: 'shared', referencedBy: [], storedFileReason: 'svg' },
    ],
    etag: '"r1"',
  });
  respond = () => 'offline';

  mount();

  await waitFor(() => expect(shown('error')).toBe('shown'), SETTLE);
  await waitFor(() => expect(shown('state')).toBe('saved'), SETTLE);
  expect(shown('pages')).toBe('saved.md');
});

test('the live listing replaces the saved one once the cloud is reachable', async () => {
  await loadOnceAndReload();
  respond = () => 'offline';
  mount();
  await waitFor(() => expect(shown('error')).toBe('shown'), SETTLE);
  await waitFor(() => expect(shown('state')).toBe('saved'), SETTLE);

  respond = () => servedPages('"r2"', ['second.md', 'third.md']);
  act(() => window.dispatchEvent(new Event('online')));

  await waitFor(() => expect(shown('pages')).toBe('second.md,third.md'), SETTLE);
  expect(shown('state')).toBe('listed');
  expect(shown('error')).toBe('none');
  await waitFor(() => expect(getPageListCache()?.confirmed).toBe(true), SETTLE);
  expect(listedInCache()).toBe('second.md,third.md');
});

test('a brain still being set up publishes its list as unconfirmed until the server lists it', async () => {
  const brainId = showCloudBrain();
  presentPendingBrain(brainId);
  respond = () => servedPages('r1', ['first.md']);

  mount();

  await waitFor(() => expect(shown('state')).toBe('listed'), SETTLE);
  await waitFor(() => expect(listedInCache()).toBe(''), SETTLE);
  expect(getPageListCache()?.confirmed).toBe(false);

  act(() => presentPendingBrain(null));

  await waitFor(() => expect(listedInCache()).toBe('first.md'), SETTLE);
  expect(getPageListCache()?.confirmed).toBe(true);
});

test('the page list publishes each listed document path, and treats a saved list as not authoritative', async () => {
  await loadOnceAndReload();
  respond = () => 'offline';
  mount();
  await waitFor(() => expect(shown('error')).toBe('shown'), SETTLE);
  await waitFor(() => expect(shown('state')).toBe('saved'), SETTLE);
  await waitFor(
    () => expect(currentDocumentIndex().listedPath('first.md')).toBe('first.md'),
    SETTLE,
  );
  expect(currentDocumentIndex().authoritative).toBe(false);

  respond = () => servedPages('"r2"', ['second.md', 'third.md']);
  act(() => window.dispatchEvent(new Event('online')));

  await waitFor(() => expect(shown('state')).toBe('listed'), SETTLE);
  await waitFor(() => expect(currentDocumentIndex().authoritative).toBe(true), SETTLE);
  const index = currentDocumentIndex();
  expect([
    index.listedPath('first.md'),
    index.listedPath('third.md'),
    index.listedPath(storedDocumentPath('second.md')),
  ]).toEqual([undefined, 'third.md', 'second.md']);
});

test('a page this window creates enters the index at its path until the listing names it', async () => {
  mount();
  await waitFor(() => expect(shown('state')).toBe('listed'), SETTLE);

  act(() => addListedPage('drafts/new.mdx', '.mdx'));
  act(() => addListedPage('drafts/moved.md'));
  await waitFor(
    () => expect(shown('pages')).toBe('drafts/moved.md,drafts/new.mdx,first.md,second.md'),
    SETTLE,
  );
  const index = currentDocumentIndex();
  expect([
    index.listedPath('drafts/new.mdx'),
    index.listedPath('drafts/moved.md'),
    index.authoritative,
  ]).toEqual(['drafts/new.mdx', 'drafts/moved.md', true]);
});

test('a refresh that fails after a live listing keeps its document paths but no longer calls them authoritative', async () => {
  mount();
  await waitFor(() => expect(shown('state')).toBe('listed'), SETTLE);
  await waitFor(() => expect(currentDocumentIndex().authoritative).toBe(true), SETTLE);
  expect(currentDocumentIndex().listedPath('first.md')).toBe('first.md');

  respond = () => 'offline';
  act(() => emitDocumentsChanged(['files']));
  await waitFor(() => expect(shown('error')).toBe('shown'), SETTLE);
  await waitFor(() => expect(currentDocumentIndex().authoritative).toBe(false), SETTLE);
  expect(currentDocumentIndex().listedPath('first.md')).toBe('first.md');

  const recovery = Promise.withResolvers<ListingAnswer>();
  respond = () => recovery.promise;
  askedEtags = [];
  act(() => emitDocumentsChanged(['files']));
  await waitFor(() => expect(askedEtags).toHaveLength(1), SETTLE);
  await act(async () => {});
  expect(currentDocumentIndex().authoritative).toBe(false);
  expect(shown('error')).toBe('shown');

  await act(async () =>
    recovery.resolve(servedPages('"r2"', ['first.md', 'second.md', 'third.md'])),
  );
  await waitFor(
    () => expect(currentDocumentIndex().listedPath('third.md')).toBe('third.md'),
    SETTLE,
  );
  expect(currentDocumentIndex().authoritative).toBe(true);
  expect(shown('error')).toBe('none');
});

test('registering a page after a failed refresh leaves the document index unauthoritative until a listing succeeds', async () => {
  let addPage: ((documentPath: string, docExt?: string) => void) | undefined;
  function Registrar() {
    addPage = usePageList().addPage;
    return null;
  }
  render(
    <PageListProvider>
      <Probe />
      <Registrar />
    </PageListProvider>,
  );
  await waitFor(() => expect(shown('state')).toBe('listed'), SETTLE);
  await waitFor(() => expect(currentDocumentIndex().authoritative).toBe(true), SETTLE);

  respond = () => 'offline';
  act(() => emitDocumentsChanged(['files']));
  await waitFor(() => expect(shown('error')).toBe('shown'), SETTLE);
  await waitFor(() => expect(currentDocumentIndex().authoritative).toBe(false), SETTLE);

  act(() => addPage?.('created.md', '.md'));
  expect(shown('pages')).toBe('created.md,first.md,second.md');
  expect(currentDocumentIndex().authoritative).toBe(false);
  expect(shown('error')).toBe('shown');

  respond = () => servedPages('"r2"', ['created.md', 'first.md', 'second.md']);
  act(() => emitDocumentsChanged(['files']));
  await waitFor(() => expect(currentDocumentIndex().authoritative).toBe(true), SETTLE);
  expect(currentDocumentIndex().listedPath('created.md')).toBe('created.md');
});
