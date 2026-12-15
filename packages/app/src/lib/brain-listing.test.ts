import {
  createPublicApiClient,
  isPublicApiScopeEnded,
  publicApiScopeEnded,
} from '@inkeep/openknowledge-core/public-api';
import type { FileEntry } from '@inkeep/openknowledge-core/schemas/api';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  assetItem,
  documentItem,
  filePageAnswer,
  folderItem,
  folderReference,
  symlinkItem,
  uploadingAssetItem,
} from '@/test-utils/file-items.test-helper';
import { BrainApiUnavailableError } from './brain-api-support';
import { setBrowserBrainId } from './brain-capabilities';
import { __resetBrainListingForTests, type BrainListing, listBrainEntries } from './brain-listing';
import { ResourceError } from './data/resource-error';

const BRAIN_A_ID = '0a0b0c0d-0000-4000-8000-000000000001';
const BRAIN_B_ID = '0a0b0c0d-0000-4000-8000-000000000002';

const connection = vi.hoisted(() => ({
  fetch: (async () => Response.json({ items: [], nextCursor: null, folderRevision: null })) as (
    url: URL | string,
    init: RequestInit,
  ) => Promise<Response>,
  unavailable: false as false | 'no-client' | 'no-project-id',
}));

vi.mock('./brain-api-support', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./brain-api-support')>();
  return {
    ...actual,
    connectBrainApi: async () => {
      if (connection.unavailable !== false)
        throw new actual.BrainApiUnavailableError(connection.unavailable);
      return {
        brainId: 'local',
        api: createPublicApiClient({
          connection: { connectionType: 'cli' },
          validation: 'except-outputs',
          origin: 'https://project.example',
          fetch: (url, init) => connection.fetch(url, init),
        }),
      };
    },
  };
});

interface Asked {
  readonly folderPath: string | null;
  readonly recursive: string | null;
  readonly limit: string | null;
  readonly cursor: string | null;
  readonly ifNoneMatch: string | null;
  readonly others: readonly string[];
}

const ASKED_QUERY = new Set(['folderPath', 'recursive', 'limit', 'cursor']);

function answer(respond: (asked: Asked) => Response | Promise<Response>): Asked[] {
  const asked: Asked[] = [];
  connection.fetch = async (url, init) => {
    const target = new URL(String(url instanceof Request ? url.url : url));
    const query = target.searchParams;
    const question = {
      folderPath: query.get('folderPath'),
      recursive: query.get('recursive'),
      limit: query.get('limit'),
      cursor: query.get('cursor'),
      ifNoneMatch: new Headers(init.headers).get('if-none-match'),
      others: [...query.keys()].filter((name) => !ASKED_QUERY.has(name)),
    };
    asked.push(question);
    return respond(question);
  };
  return asked;
}

function page(
  items: readonly FileEntry[],
  options: { readonly nextCursor?: string; readonly etag?: string } = {},
): Response {
  return filePageAnswer(items, {
    ...(options.nextCursor === undefined ? {} : { nextCursor: options.nextCursor }),
    ...(options.etag === undefined ? {} : { etag: options.etag }),
  });
}

function unchanged(etag: string): Response {
  return new Response(null, { status: 304, headers: { etag } });
}

function listingChanged(): Response {
  return Response.json(
    {
      defined: true,
      code: 'PRECONDITION_FAILED',
      message: 'The listing changed.',
      data: { reason: 'listing_changed', type: 'urn:openknowledge:error:listing-changed' },
    },
    { status: 412 },
  );
}

const doc = (name: string) => documentItem(`${name}.md`);

const names = (listing: BrainListing) => listing.entries.map((entry) => entry.docName);

afterEach(() => {
  __resetBrainListingForTests();
  connection.unavailable = false;
  setBrowserBrainId(null);
  vi.restoreAllMocks();
});

describe('listBrainEntries', () => {
  test('a listing stopped because its brain is no longer shown is reported as stopped, not as a failed listing', async () => {
    const ended = publicApiScopeEnded(
      new DOMException('The brain is no longer shown.', 'AbortError'),
    );
    answer(() => Promise.reject(ended));

    const error = await listBrainEntries({ recursive: true }).catch((failure: unknown) => failure);

    expect(isPublicApiScopeEnded(error)).toBe(true);
  });

  test('follows every cursor and returns the entries of all pages in order', async () => {
    const asked = answer(({ cursor }) =>
      cursor === null
        ? page([doc('a'), doc('b')], { nextCursor: 'page-2' })
        : cursor === 'page-2'
          ? page([doc('c')], { nextCursor: 'page-3' })
          : page([doc('d')]),
    );

    const listing = await listBrainEntries({ recursive: true });

    expect(names(listing)).toEqual(['a', 'b', 'c', 'd']);
    expect(asked.map(({ cursor }) => cursor)).toEqual([null, 'page-2', 'page-3']);
  });

  test('keeps same-stem pages on different cursor pages addressable by their full paths', async () => {
    answer(({ cursor }) =>
      cursor === null
        ? page([doc('plan')], { nextCursor: 'second' })
        : page([documentItem('plan.mdx')]),
    );
    expect(names(await listBrainEntries({ recursive: true }))).toEqual(['plan.md', 'plan.mdx']);
  });

  test('reads the whole brain at the largest page size the route allows', async () => {
    const asked = answer(() => page([]));

    await listBrainEntries({ recursive: true });

    expect(asked).toEqual([
      {
        folderPath: null,
        recursive: 'true',
        limit: '5000',
        cursor: null,
        ifNoneMatch: null,
        others: [],
      },
    ]);
  });

  test('asks for the one folder the caller named without its subfolders', async () => {
    const asked = answer(() => page([]));

    await listBrainEntries({ path: 'team notes', recursive: false });

    expect(asked).toEqual([
      expect.objectContaining({ folderPath: 'team notes', recursive: 'false', others: [] }),
    ]);
  });

  test('names each page by its path without the page extension and keeps a text document whole', async () => {
    const page1 = documentItem('guides/Setup.MDX', {
      title: 'Setting up',
      size: 12,
      version: 'e2.7',
      updatedAt: '2026-12-01T10:00:00.000Z',
      executable: true,
    });
    const text = documentItem('config.yaml');
    answer(() => page([page1, text]));

    const { entries } = await listBrainEntries({ recursive: true });

    expect(entries).toEqual([
      {
        kind: 'document',
        docName: 'guides/Setup',
        path: 'guides/Setup.MDX',
        docExt: '.MDX',
        docId: page1.id,
        size: 12,
        isSymlink: false,
        canonicalDocName: null,
        targetPath: null,
        title: 'Setting up',
        revision: 'e2.7',
        modified: '2026-12-01T10:00:00.000Z',
        executable: true,
      },
      expect.objectContaining({
        kind: 'document',
        docName: 'config.yaml',
        path: 'config.yaml',
        docExt: '',
      }),
    ]);
  });

  test('keeps the stored facts of a complete asset and only the upload state of an unfinished one', async () => {
    const stored = assetItem('img/chart.png', {
      assetClass: 'png',
      mediaKind: 'image',
      sha256: 'a'.repeat(64),
      etag: '"v1"',
      size: 40,
    });
    const reason = assetItem('notes/big.txt', {
      assetClass: 'text',
      assetReason: 'over_edit_limit',
    });
    answer(() =>
      page([
        stored,
        reason,
        uploadingAssetItem('img/new.png'),
        uploadingAssetItem('img/stopped.png', 'incomplete'),
      ]),
    );

    const { entries } = await listBrainEntries({ recursive: true });

    expect(entries[0]).toMatchObject({
      kind: 'asset',
      path: 'img/chart.png',
      assetExt: 'png',
      assetId: stored.id,
      assetClass: 'png',
      mediaKind: 'image',
      sha256: 'a'.repeat(64),
      etag: '"v1"',
      size: 40,
    });
    expect(entries[0]).not.toHaveProperty('state');
    expect(entries[1]).toMatchObject({ assetReason: 'over_edit_limit' });
    expect(entries[2]).toMatchObject({ kind: 'asset', path: 'img/new.png', state: 'uploading' });
    expect(entries[2]).not.toHaveProperty('assetId');
    expect(entries[3]).toMatchObject({ state: 'incomplete' });
  });

  test('lists folders with whether they hold anything, and links with what they reach', async () => {
    answer(() =>
      page([
        folderItem('team', { hasChildren: true }),
        symlinkItem('shortcut', 'team', folderReference('team')),
        symlinkItem('dangling', 'gone', null),
      ]),
    );

    const { entries } = await listBrainEntries({ recursive: true });

    expect(entries).toEqual([
      expect.objectContaining({ kind: 'folder', path: 'team', hasChildren: true }),
      expect.objectContaining({
        kind: 'symlink',
        path: 'shortcut',
        symlinkTarget: 'team',
        symlinkTargetKind: 'folder',
        symlinkBroken: false,
      }),
      expect.objectContaining({
        kind: 'symlink',
        path: 'dangling',
        symlinkTargetKind: 'unknown',
        symlinkBroken: true,
      }),
    ]);
  });

  test('reuses the remembered whole-brain listing when the server answers 304 to its ETag', async () => {
    const asked = answer(({ ifNoneMatch }) =>
      ifNoneMatch === '"e1"' ? unchanged('"e1"') : page([doc('kept')], { etag: '"e1"' }),
    );

    const first = await listBrainEntries({ recursive: true });
    const second = await listBrainEntries({ recursive: true });

    expect(second).toBe(first);
    expect(names(second)).toEqual(['kept']);
    expect(asked.map(({ ifNoneMatch }) => ifNoneMatch)).toEqual([null, '"e1"']);
  });

  test('reuses the remembered listing when a full first page carries the ETag it already holds', async () => {
    answer(() => page([doc('kept')], { etag: '"e1"' }));

    const first = await listBrainEntries({ recursive: true });
    const second = await listBrainEntries({ recursive: true });

    expect(second).toBe(first);
  });

  test('asks with the ETag of a listing saved on this device and keeps it while the server answers 304', async () => {
    const asked = answer(({ ifNoneMatch }) =>
      ifNoneMatch === '"e1"' ? unchanged('"e1"') : page([doc('fresh')], { etag: '"e2"' }),
    );
    const saved: BrainListing = { entries: [], etag: '"e1"' };

    const first = await listBrainEntries(
      { recursive: true },
      undefined,
      undefined,
      async () => saved,
    );
    const second = await listBrainEntries({ recursive: true });

    expect(first).toBe(saved);
    expect(second).toBe(saved);
    expect(asked.map(({ ifNoneMatch }) => ifNoneMatch)).toEqual(['"e1"', '"e1"']);
  });

  test('asks a saved listing with no ETag for the whole listing again', async () => {
    const asked = answer(() => page([doc('fresh')], { etag: '"e2"' }));

    const listing = await listBrainEntries({ recursive: true }, undefined, undefined, async () => ({
      entries: [],
    }));

    expect(names(listing)).toEqual(['fresh']);
    expect(asked.map(({ ifNoneMatch }) => ifNoneMatch)).toEqual([null]);
  });

  test('takes the new listing when the listing changed since the ETag it holds', async () => {
    let version = 1;
    answer(() => page([doc(`v${version}`)], { etag: `"e${version}"` }));

    await listBrainEntries({ recursive: true });
    version = 2;
    const next = await listBrainEntries({ recursive: true });

    expect(names(next)).toEqual(['v2']);
    expect(next.etag).toBe('"e2"');
  });

  test('sends the ETag only with the first page', async () => {
    let reads = 0;
    const asked = answer(({ cursor }) => {
      if (cursor !== null) return page([doc('b')]);
      reads += 1;
      return page([doc(`a${reads}`)], { nextCursor: 'next', etag: `"e${reads}"` });
    });

    await listBrainEntries({ recursive: true });
    await listBrainEntries({ recursive: true });

    expect(asked.map(({ cursor, ifNoneMatch }) => [cursor, ifNoneMatch])).toEqual([
      [null, null],
      ['next', null],
      [null, '"e1"'],
      ['next', null],
    ]);
  });

  test('reads again from the first page when a later page answers that the listing changed, and never returns the pages read before', async () => {
    let firstPages = 0;
    answer(({ cursor }) => {
      if (cursor === null) {
        firstPages += 1;
        return page([doc(`a${firstPages}`)], {
          nextCursor: `next${firstPages}`,
          etag: `"e${firstPages}"`,
        });
      }
      return cursor === 'next1' ? listingChanged() : page([doc('b')]);
    });

    const listing = await listBrainEntries({ recursive: true });

    expect(firstPages).toBe(2);
    expect(listing).toEqual({
      entries: [
        expect.objectContaining({ docName: 'a2' }),
        expect.objectContaining({ docName: 'b' }),
      ],
      etag: '"e2"',
    });
  });

  test('a listing that keeps changing while it is read fails as a transient transport error and remembers nothing', async () => {
    let firstPages = 0;
    const asked = answer(({ cursor }) => {
      if (cursor !== null) return listingChanged();
      firstPages += 1;
      return page([doc('a')], { nextCursor: 'next', etag: `"e${firstPages}"` });
    });

    const failure = await listBrainEntries({ recursive: true }).catch((error: unknown) => error);
    await listBrainEntries({ recursive: true }).catch(() => undefined);

    expect(failure).toBeInstanceOf(ResourceError);
    expect(failure).toMatchObject({ source: 'transport', transient: true });
    expect(firstPages).toBe(6);
    expect(
      asked.filter(({ cursor }) => cursor === null).map(({ ifNoneMatch }) => ifNoneMatch),
    ).toEqual([null, null, null, null, null, null]);
  });

  test('remembers nothing from a server that answers without an ETag', async () => {
    const asked = answer(() => page([doc('a')]));

    await listBrainEntries({ recursive: true });
    await listBrainEntries({ recursive: true });

    expect(asked.map(({ ifNoneMatch }) => ifNoneMatch)).toEqual([null, null]);
  });

  test('never offers one brain the remembered listing of another', async () => {
    setBrowserBrainId(BRAIN_A_ID);
    const asked = answer(() => page([], { etag: '"e1"' }));

    await listBrainEntries({ recursive: true });
    setBrowserBrainId(BRAIN_B_ID);
    await listBrainEntries({ recursive: true });

    expect(asked.map(({ ifNoneMatch }) => ifNoneMatch)).toEqual([null, null]);
  });

  test('never offers one folder the remembered listing of another', async () => {
    const asked = answer(() => page([], { etag: '"e1"' }));

    await listBrainEntries({ path: 'a', recursive: false });
    await listBrainEntries({ path: 'b', recursive: false });

    expect(asked.map(({ ifNoneMatch }) => ifNoneMatch)).toEqual([null, null]);
  });

  test('a request that never got an answer fails as a transport ResourceError carrying the cause', async () => {
    const offline = new TypeError('Failed to fetch');
    answer(() => {
      throw offline;
    });

    const failure = await listBrainEntries({ recursive: true }).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(ResourceError);
    expect(failure).toMatchObject({ source: 'transport', status: null, transient: true });
    expect((failure as ResourceError).cause).toBe(offline);
  });

  test('an API refusal fails as a ResourceError with the status and message', async () => {
    answer(() =>
      Response.json(
        { defined: false, code: 'FORBIDDEN', message: 'Not a member' },
        { status: 403 },
      ),
    );

    const failure = await listBrainEntries({ recursive: true }).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(ResourceError);
    expect(failure).toMatchObject({ source: 'api', status: 403, message: 'Not a member' });
  });

  test('a window still waiting for its API client fails as a transient transport ResourceError', async () => {
    connection.unavailable = 'no-client';

    const failure = await listBrainEntries({ recursive: true }).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(ResourceError);
    expect(failure).toMatchObject({ source: 'transport', status: null, transient: true });
    expect((failure as ResourceError).cause).toBeInstanceOf(BrainApiUnavailableError);
  });

  test('a brain with no brain id fails as a client ResourceError', async () => {
    connection.unavailable = 'no-project-id';

    const failure = await listBrainEntries({ recursive: true }).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(ResourceError);
    expect(failure).toMatchObject({ source: 'client', status: null, transient: false });
  });

  test('an aborted listing rejects with the abort, not a ResourceError', async () => {
    const controller = new AbortController();
    answer(
      () =>
        new Promise<Response>(() => {
          controller.abort();
        }),
    );

    const failure = await listBrainEntries({ recursive: true }, controller.signal).catch(
      (error: unknown) => error,
    );

    expect(failure).not.toBeInstanceOf(ResourceError);
    expect(controller.signal.aborted).toBe(true);
  });
});
