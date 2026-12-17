import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { brainCapabilities } from '@inkeep/openknowledge-core/public-api';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { createDesktopClients } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createLocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { readOfflineListing } from '@/lib/offline-listing-store';
import { namespaceListingResponse, parseNamespaceRequest } from './file-tree-namespace.test-helper';
import type { FileEntry } from './file-tree-utils';
import { useFileTreeListing } from './use-file-tree-listing';

const CLOUD_SERVER = 'https://cloud.example';
const ACCOUNT = 'usr_ada';
const SETTLE = { timeout: 10_000 };

const messages = {
  fallbackErrorTitle: 'Failed to load documents',
  couldNotReachServerTitle: 'Could not reach server',
};

const sort = { order: 'default', lexicographic: 'default', reverse: false } as const;

let respond: () => readonly FileEntry[] | Promise<readonly FileEntry[]>;
let listingsAsked = 0;

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

function page(documentPath: string): FileEntry {
  return {
    kind: 'document',
    documentPath,
    docExt: '.md',
    size: 1,
    modified: '2026-11-18T00:00:00.000Z',
  };
}

function serveCloudListing(): void {
  const endpoint = createLocalEndpointStandIn();
  installClients(
    createDesktopClients({
      cloudServer: issued(parseCloudServer(CLOUD_SERVER)),
      ...endpoint.inputs,
    }),
  );
  endpoint.answerCloud('brains.files.list', async (request) => {
    listingsAsked += 1;
    const documents = await respond();
    return namespaceListingResponse(issued(parseNamespaceRequest(request.url, {})), documents);
  });
}

function showCloudBrain(): void {
  const brainId = crypto.randomUUID();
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
}

function shownNames(documents: readonly FileEntry[]): string[] {
  return documents.map((entry) => entry.documentPath ?? entry.path ?? '').sort();
}

function renderTreeListing() {
  return renderHook(() => useFileTreeListing({ showHiddenFiles: false, sort, messages }));
}

beforeEach(() => {
  listingsAsked = 0;
  respond = () => [page('welcome'), page('plan')];
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  serveCloudListing();
  showCloudBrain();
});

afterEach(() => {
  cleanup();
  switchBrainScope({ brainPath: null });
  setBrowserBrainId(null);
  vi.restoreAllMocks();
});

test('a reload shows the file tree saved on this device while the listing is held, then the listing replaces it', async () => {
  const first = renderTreeListing();
  await waitFor(
    () => expect(shownNames(first.result.current.documents)).toEqual(['plan', 'welcome']),
    SETTLE,
  );
  await waitFor(async () => expect(await readOfflineListing('file-tree')).not.toBeNull(), SETTLE);
  first.unmount();

  const held = Promise.withResolvers<readonly FileEntry[]>();
  respond = () => held.promise;
  listingsAsked = 0;
  const reloaded = renderTreeListing();

  await waitFor(() => expect(reloaded.result.current.loading).toBe(false), SETTLE);
  expect(shownNames(reloaded.result.current.documents)).toEqual(['plan', 'welcome']);
  expect(reloaded.result.current.error).toBeNull();
  expect(listingsAsked).toBe(1);

  await act(async () => held.resolve([page('welcome'), page('added-elsewhere')]));

  await waitFor(
    () =>
      expect(shownNames(reloaded.result.current.documents)).toEqual(['added-elsewhere', 'welcome']),
    SETTLE,
  );
});

test('a first load with nothing saved waits for the listing', async () => {
  const held = Promise.withResolvers<readonly FileEntry[]>();
  respond = () => held.promise;
  const { result } = renderTreeListing();

  await waitFor(() => expect(listingsAsked).toBe(1), SETTLE);
  expect(await readOfflineListing('file-tree')).toBeNull();
  expect(result.current.loading).toBe(true);
  expect(result.current.documents).toEqual([]);

  await act(async () => held.resolve([page('welcome')]));

  await waitFor(() => expect(result.current.loading).toBe(false), SETTLE);
  expect(shownNames(result.current.documents)).toEqual(['welcome']);
});
