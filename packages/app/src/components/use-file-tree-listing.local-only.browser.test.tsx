import type { CloudLocalOnlyListRequest } from '@inkeep/openknowledge-core/desktop-bridge';
import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { createDesktopClients } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createLocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { namespaceListingResponse, parseNamespaceRequest } from './file-tree-namespace.test-helper';
import type { FileEntry } from './file-tree-utils';
import { useFileTreeListing } from './use-file-tree-listing';

const BRAIN_ID = '99999999-9999-4999-8999-999999999999';
const CLOUD_SERVER = 'https://cloud.example';
const LISTING_TIMEOUT_MS = 10_000;

const CLOUD_DOCUMENTS: FileEntry[] = [
  {
    kind: 'document',
    documentPath: 'welcome',
    docExt: '.md',
    size: 1,
    modified: '2026-11-04T00:00:00.000Z',
  },
];

const messages = {
  fallbackErrorTitle: 'Failed to load documents',
  couldNotReachServerTitle: 'Could not reach server',
};

const sort = { order: 'default', lexicographic: 'default', reverse: false } as const;

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

function serveCloudListing(): void {
  const endpoint = createLocalEndpointStandIn();
  installClients(
    createDesktopClients({
      cloudServer: issued(parseCloudServer(CLOUD_SERVER)),
      ...endpoint.inputs,
    }),
  );
  const listing = async (request: Request) => {
    const body = request.method === 'GET' ? undefined : await request.text();
    const parsed = issued(parseNamespaceRequest(request.url, { body }));
    return namespaceListingResponse(parsed, CLOUD_DOCUMENTS);
  };
  endpoint.answerCloud('brains.files.list', listing);
  endpoint.answerCloud('brains.folders.revisions.get', listing);
}

async function listLocalOnly(request: CloudLocalOnlyListRequest) {
  const entries = request.path === '' ? [{ name: '.env', kind: 'file' as const }] : [];
  const offset = request.cursor === undefined ? 0 : Number(request.cursor);
  const page = entries.slice(offset, offset + request.limit);
  const next = offset + page.length;
  return {
    ok: true as const,
    entries: page,
    nextCursor: next < entries.length ? String(next) : null,
    totalCount: entries.length,
    revision: 1,
  };
}

function installCloudWindow(): void {
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: {
      platform: 'darwin',
      config: {},
      cloud: { listLocalOnly },
    },
  });
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: issued(parseCloudServer(CLOUD_SERVER)), accountId: 'usr_ada' },
      workspaceId: 'workspace',
      brainId: issued(parseCloudBrainId(BRAIN_ID)),
    },
    name: 'Cloud brain',
  });
}

function shownPaths(documents: readonly FileEntry[]): string[] {
  return documents.map((entry) => entry.documentPath ?? entry.path ?? '');
}

beforeEach(() => {
  serveCloudListing();
  installCloudWindow();
});

afterEach(() => {
  cleanup();
  switchBrainScope({ brainPath: null });
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: undefined,
  });
  vi.restoreAllMocks();
});

describe('the default Cloud file tree listing and the hidden files toggle', () => {
  test('turning hidden files on lists disk-only entries at once and turning it off hides them', async () => {
    const { result, rerender } = renderHook(
      ({ showHiddenFiles }: { showHiddenFiles: boolean }) =>
        useFileTreeListing({ showHiddenFiles, sort, messages }),
      { initialProps: { showHiddenFiles: false } },
    );

    await waitFor(() => expect(shownPaths(result.current.documents)).toContain('welcome'), {
      timeout: LISTING_TIMEOUT_MS,
    });
    expect(shownPaths(result.current.documents)).not.toContain('.env');

    rerender({ showHiddenFiles: true });

    await waitFor(
      () =>
        expect(result.current.documents).toContainEqual(
          expect.objectContaining({ path: '.env', localOnly: true }),
        ),
      { timeout: LISTING_TIMEOUT_MS },
    );
    expect(shownPaths(result.current.documents)).toContain('welcome');

    expect(result.current.stats().retainedEntries).toBe(2);

    rerender({ showHiddenFiles: false });

    expect(shownPaths(result.current.documents)).not.toContain('.env');
    await waitFor(() => expect(result.current.stats().retainedEntries).toBe(1), {
      timeout: LISTING_TIMEOUT_MS,
    });
    expect(shownPaths(result.current.documents)).toEqual(['welcome']);
  });
});
