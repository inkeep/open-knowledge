import type { WriterCredit } from '@inkeep/openknowledge-core/public-api/schemas';
import { generateResourceId } from '@inkeep/openknowledge-core/resource-ids';
import type { AssetVersion } from '@inkeep/openknowledge-core/uploads';
import { GENERIC_AGENT_NAME } from '@inkeep/openknowledge-core/utils/identity';
import { act, cleanup, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { setCommentsAvailable } from '@/comments/provider';
import { FILE_HISTORY_POLL_BASE_MS, FileTimeline } from '@/components/FileTimeline';
import { FileVersionPreviewHost } from '@/components/FileVersionPreviewHost';
import { TooltipProvider } from '@/components/ui/tooltip';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { brainMemberPage } from '@/lib/data/brain-member-page.test-helper';
import { removeResource } from '@/lib/data/resource';
import { mentionPeople } from '@/lib/data/resources/mention-people';
import {
  assetIdOf,
  assetLookupAnswer,
  assetVersionsRequest,
  versionIdOf,
  writtenBy,
} from '@/test-utils/asset-versions-fetch.test-helper';
import { brainApiRoute, publicApiError } from '@/test-utils/brain-api-fetch.test-helper';
import { FIXTURE_BRAIN_ID } from '@/test-utils/file-items.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const PROJECT = 'p1';
const PATH = 'files/report.pdf';
const OPENED_AT = Date.now();
const BACKED_OFF_POLL_MS = 60_000;
const LOADING_ANNOUNCED_BY_MS = 1_000;
const OFFLINE_COPY = 'Not available offline. This will load when you reconnect.';
const ADA = writtenBy('principal-ada', 'Ada Lovelace');

type Answer = Response | Promise<Response>;

interface FileHistory {
  lookup: (path: string) => Answer;
  list: (assetId: string, cursor: string | null) => Answer;
}

let history: FileHistory;
let lookups: string[] = [];
let lists: { readonly assetId: string; readonly cursor: string | null }[] = [];
let namingQueries: string[] = [];
let roster: readonly { readonly userId: string; readonly displayName: string }[] | null = null;

function version(label: string, hoursAgo: number, overrides: Partial<AssetVersion> = {}) {
  return {
    brainId: FIXTURE_BRAIN_ID,
    assetId: assetIdOf(PATH),
    version: versionIdOf(label),
    name: 'report.pdf',
    etag: `"sha256-${label.padEnd(64, '0')}"`,
    size: 2048,
    contentType: 'application/pdf',
    assetClass: 'pdf',
    source: 'upload',
    ...ADA,
    createdAt: new Date(OPENED_AT - hoursAgo * 3_600_000).toISOString(),
    current: false,
    restoredFrom: null,
    ...overrides,
  } satisfies AssetVersion;
}

function uncredited(entry: AssetVersion): AssetVersion {
  return { ...entry, createdBy: null, actor: { name: GENERIC_AGENT_NAME } };
}

function listed(items: readonly AssetVersion[], nextCursor: string | null = null): Response {
  return Response.json({ items, nextCursor });
}

async function answer(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const request =
    input instanceof Request ? input : new Request(new URL(String(input), location.origin), init);
  if (brainApiRoute(request) === 'members')
    return roster === null
      ? publicApiError(503, 'SERVICE_UNAVAILABLE', 'Unavailable')
      : Response.json(brainMemberPage(roster));
  const asked = assetVersionsRequest(request);
  if (asked === null) return new Response(null, { status: 404 });
  if (asked.kind === 'lookup') {
    lookups.push(asked.path);
    return history.lookup(asked.path);
  }
  const query = new URL(request.url).searchParams;
  if (query.has('path') || query.has('assetId')) namingQueries.push(request.url);
  if (asked.kind !== 'list') return new Response(null, { status: 404 });
  const cursor = asked.query.get('cursor');
  lists.push({ assetId: asked.assetId, cursor });
  return history.list(asked.assetId, cursor);
}

function versionRows(): HTMLElement[] {
  return screen.queryAllByTestId('file-version-row');
}

function previewedVersions(): (string | null)[] {
  return [...document.querySelectorAll('[data-file-version-preview]')].map((preview) =>
    preview.getAttribute('data-file-version-preview'),
  );
}

function listedVersions(): (string | null)[] {
  return versionRows().map(
    (row) => row.closest('[data-version]')?.getAttribute('data-version') ?? null,
  );
}

async function settle(ms = 0): Promise<void> {
  await act(() => vi.advanceTimersByTimeAsync(ms));
}

async function afterAnimationFrames(count: number): Promise<void> {
  for (let frame = 0; frame < count; frame += 1)
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
}

async function openTimeline(): Promise<void> {
  renderWithI18n(
    <TooltipProvider>
      <FileTimeline path={PATH} onScreen />
    </TooltipProvider>,
  );
  await settle();
}

async function openWithOlderVersionPreviewed(): Promise<void> {
  history.list = (assetId) =>
    assetId === assetIdOf(PATH)
      ? listed([version('v2', 1, { current: true }), version('v1', 2)])
      : publicApiError(404, 'NOT_FOUND', 'Asset not found');
  renderWithI18n(
    <TooltipProvider>
      <div data-testid="viewer">
        <FileVersionPreviewHost path={PATH}>{null}</FileVersionPreviewHost>
      </div>
      <FileTimeline path={PATH} onScreen />
    </TooltipProvider>,
  );
  await settle();
  await vi.waitFor(() => expect(versionRows()).toHaveLength(2));
  versionRows()[1]?.click();
  await vi.waitFor(() => expect(previewedVersions()).toEqual([versionIdOf('v1')]));
}

const NO_FILE_AT_PATH = () =>
  publicApiError(404, 'NOT_FOUND', 'Asset not found.', {
    type: 'urn:openknowledge:error:asset-not-found',
  });

function lookupWithoutId(path: string, named: { readonly assetId?: string }) {
  return {
    path,
    ...named,
    type: 'application/pdf',
    size: 2048,
    etag: `"${path}"`,
    link: `https://files.example/${encodeURIComponent(path)}`,
    expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
  };
}

const originalLocation = `${location.pathname}${location.search}${location.hash}`;

beforeEach(() => {
  lookups = [];
  lists = [];
  namingQueries = [];
  roster = null;
  history = {
    lookup: (path) => assetLookupAnswer(path),
    list: () => listed([]),
  };
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  vi.stubGlobal('fetch', answer);
  window.history.replaceState(null, '', `/projects/${PROJECT}/`);
  setBrowserBrainId(PROJECT);
});

afterEach(() => {
  cleanup();
  setCommentsAvailable(false);
  removeResource(mentionPeople);
  vi.useRealTimers();
  vi.unstubAllGlobals();
  setBrowserBrainId(null);
  window.history.replaceState(null, '', originalLocation);
});

describe('the file Timeline reaches a file’s versions by its asset ID', () => {
  test('looks the file up by its path, then lists and pages its versions at that file’s routes, naming the file in no query', async () => {
    history.list = (assetId, cursor) =>
      assetId !== assetIdOf(PATH)
        ? publicApiError(404, 'NOT_FOUND', 'Asset not found')
        : cursor === null
          ? listed([version('v3', 1, { current: true }), version('v2', 2)], 'before-v2')
          : listed([version('v1', 3)]);

    await openTimeline();
    await vi.waitFor(() => expect(versionRows()).toHaveLength(2));
    await settle(FILE_HISTORY_POLL_BASE_MS);
    await vi.waitFor(() => expect(lists).toHaveLength(2));
    screen.getByRole('button', { name: 'Show older' }).click();
    await vi.waitFor(() => expect(versionRows()).toHaveLength(3));

    expect(new Set(lookups)).toEqual(new Set([PATH]));
    expect(lists.filter((call) => call.cursor === null)).toHaveLength(2);
    expect(new Set(lists.map((call) => call.assetId))).toEqual(new Set([assetIdOf(PATH)]));
    expect(lists.at(-1)).toEqual({ assetId: assetIdOf(PATH), cursor: 'before-v2' });
    expect(listedVersions()).toEqual([versionIdOf('v3'), versionIdOf('v2'), versionIdOf('v1')]);
    expect(namingQueries).toEqual([]);
  });

  test.for([
    {
      failure: 'answers 503',
      lookup: () => publicApiError(503, 'SERVICE_UNAVAILABLE', 'Unavailable'),
      copy: 'History unavailable',
    },
    {
      failure: 'cannot reach the cloud',
      lookup: () => Promise.reject(new TypeError('Failed to fetch')),
      copy: OFFLINE_COPY,
    },
    {
      failure: 'names no ID for the file',
      lookup: (path: string) => Response.json(lookupWithoutId(path, {})),
      copy: 'History unavailable',
    },
  ])(
    'a lookup that $failure shows what a failed list shows, and a later poll looks the file up again and lists it',
    async ({ lookup, copy }) => {
      history.lookup = lookup;
      history.list = (assetId) =>
        assetId === assetIdOf(PATH)
          ? listed([version('v2', 1, { current: true }), version('v1', 2)])
          : publicApiError(404, 'NOT_FOUND', 'Asset not found');

      await openTimeline();
      await vi.waitFor(() =>
        expect(screen.getByTestId('file-history-failure').textContent).toBe(copy),
      );
      expect(lists).toEqual([]);

      history.lookup = (path) => assetLookupAnswer(path);
      await settle(BACKED_OFF_POLL_MS);

      await vi.waitFor(() => expect(versionRows()).toHaveLength(2));
      expect(lookups.length).toBeGreaterThanOrEqual(2);
      expect(screen.getByTestId('file-history-failure').textContent).toBe('');
    },
  );

  test('after the file at the path is replaced by another, a later poll looks the path up again and lists the new file’s versions', async () => {
    const replacement = generateResourceId('asset');
    history.list = (assetId) =>
      assetId === assetIdOf(PATH)
        ? listed([version('v2', 1, { current: true }), version('v1', 2)])
        : listed([version('w1', 0, { current: true })]);
    await openTimeline();
    await vi.waitFor(() => expect(versionRows()).toHaveLength(2));

    history.lookup = (path) => assetLookupAnswer(path, replacement);
    const listFirstFile = history.list;
    history.list = (assetId, cursor) =>
      assetId === assetIdOf(PATH)
        ? publicApiError(404, 'NOT_FOUND', 'Asset not found', {
            type: 'urn:openknowledge:error:asset-not-found',
          })
        : listFirstFile(assetId, cursor);
    await settle(FILE_HISTORY_POLL_BASE_MS);

    await vi.waitFor(() => expect(listedVersions()).toEqual([versionIdOf('w1')]));
    expect(lists.at(-1)).toEqual({ assetId: replacement, cursor: null });
  });
});

describe('a version previewed from one file', () => {
  test('stays closed once the path names another file and then the first file again', async () => {
    const replacement = generateResourceId('asset');
    history.list = (assetId) =>
      assetId === assetIdOf(PATH)
        ? listed([version('v2', 1, { current: true }), version('v1', 2)])
        : listed([version('w1', 0, { current: true })]);
    renderWithI18n(
      <TooltipProvider>
        <div data-testid="viewer">
          <FileVersionPreviewHost path={PATH}>{null}</FileVersionPreviewHost>
        </div>
        <FileTimeline path={PATH} onScreen />
      </TooltipProvider>,
    );
    await settle();
    await vi.waitFor(() => expect(versionRows()).toHaveLength(2));
    versionRows()[1]?.click();
    await vi.waitFor(() => expect(previewedVersions()).toEqual([versionIdOf('v1')]));

    history.lookup = (path) => assetLookupAnswer(path, replacement);
    await settle(FILE_HISTORY_POLL_BASE_MS);
    await vi.waitFor(() => expect(listedVersions()).toEqual([versionIdOf('w1')]));
    expect(previewedVersions()).toEqual([]);

    history.lookup = (path) => assetLookupAnswer(path);
    await settle(FILE_HISTORY_POLL_BASE_MS);
    await vi.waitFor(() =>
      expect(listedVersions()).toEqual([versionIdOf('v2'), versionIdOf('v1')]),
    );
    expect(previewedVersions()).toEqual([]);
  });

  test('stays closed once the path names no file and then the first file again', async () => {
    await openWithOlderVersionPreviewed();

    history.lookup = NO_FILE_AT_PATH;
    await settle(FILE_HISTORY_POLL_BASE_MS);
    await vi.waitFor(() => expect(previewedVersions()).toEqual([]));

    history.lookup = (path) => assetLookupAnswer(path);
    await settle(FILE_HISTORY_POLL_BASE_MS * 2);
    await vi.waitFor(() =>
      expect(listedVersions()).toEqual([versionIdOf('v2'), versionIdOf('v1')]),
    );
    expect(previewedVersions()).toEqual([]);
  });
});

describe('a refresh that finds no file at the path', () => {
  test.for([
    { call: 'lookup', answer: (history: FileHistory) => (history.lookup = NO_FILE_AT_PATH) },
    { call: 'version list', answer: (history: FileHistory) => (history.list = NO_FILE_AT_PATH) },
  ])(
    'drops the listed versions and the open preview within one refresh cycle when the $call answers that no file is there, and says the history is unavailable rather than loading',
    async ({ answer }) => {
      await openWithOlderVersionPreviewed();

      answer(history);
      await settle(FILE_HISTORY_POLL_BASE_MS);

      await vi.waitFor(() => expect(listedVersions()).toEqual([]));
      await settle(LOADING_ANNOUNCED_BY_MS);
      await act(() => afterAnimationFrames(3));
      expect({
        previewed: previewedVersions(),
        failure: screen.getByTestId('file-history-failure').textContent,
        loadingAnnounced: screen.queryByText('Loading timeline history') !== null,
      }).toEqual({ previewed: [], failure: 'History unavailable', loadingAnnounced: false });
    },
  );
});

describe('a refresh that cannot reach the history of a listed file', () => {
  const SERVICE_UNAVAILABLE = () => publicApiError(503, 'SERVICE_UNAVAILABLE', 'Unavailable');

  function countRefreshChecks(): () => number {
    let checks = 0;
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      get: () => {
        checks += 1;
        return 'visible';
      },
    });
    onTestFinished(() => {
      Reflect.deleteProperty(document, 'visibilityState');
    });
    return () => checks;
  }

  test.for([
    {
      failure: 'and its version list answer 503',
      lookup: SERVICE_UNAVAILABLE,
      list: SERVICE_UNAVAILABLE,
      copy: 'History unavailable',
    },
    {
      failure: 'cannot reach the cloud',
      lookup: () => Promise.reject(new TypeError('Failed to fetch')),
      list: undefined,
      copy: OFFLINE_COPY,
    },
  ])(
    'keeps the listed versions and the open preview when its lookup $failure, and says so',
    async ({ lookup, list, copy }) => {
      await openWithOlderVersionPreviewed();

      history.lookup = lookup;
      if (list !== undefined) history.list = list;
      await settle(FILE_HISTORY_POLL_BASE_MS);

      await vi.waitFor(() =>
        expect(screen.getByTestId('file-history-failure').textContent).toBe(copy),
      );
      expect(listedVersions()).toEqual([versionIdOf('v2'), versionIdOf('v1')]);
      expect(previewedVersions()).toEqual([versionIdOf('v1')]);
    },
  );

  test('after a lookup and version list that answer 503 it does not look the file up again within one refresh cycle, and does within two', async () => {
    await openWithOlderVersionPreviewed();

    history.lookup = SERVICE_UNAVAILABLE;
    history.list = SERVICE_UNAVAILABLE;
    await settle(FILE_HISTORY_POLL_BASE_MS);
    await vi.waitFor(() =>
      expect(screen.getByTestId('file-history-failure').textContent).toBe('History unavailable'),
    );
    const lookupsAfterFailure = lookups.length;
    history.lookup = (path) => assetLookupAnswer(path);
    const refreshChecks = countRefreshChecks();

    await settle(FILE_HISTORY_POLL_BASE_MS);
    expect(refreshChecks()).toBe(0);
    expect(lookups.length).toBe(lookupsAfterFailure);

    await settle(FILE_HISTORY_POLL_BASE_MS);
    expect(refreshChecks()).toBeGreaterThan(0);
    await vi.waitFor(() => expect(lookups.length).toBeGreaterThan(lookupsAfterFailure));
  });
});

describe('each file version row credits who made it', () => {
  function attributed(name: string, actor?: { name: string | null }): WriterCredit {
    return writtenBy(
      'principal-ada',
      name,
      actor === undefined ? undefined : (actor.name ?? GENERIC_AGENT_NAME),
    );
  }

  test('rows name the person, the agent acting for them and its client, and fall back to the existing copy where a name is missing', async () => {
    history.list = () =>
      listed([
        version('person', 1, { current: true, ...attributed('Ada Lovelace') }),
        version('synced', 2, {
          source: 'synced_folder',
          ...writtenBy('principal-bo', 'Bo Chen'),
        }),
        version('client', 3, {
          source: 'agent',
          ...attributed('Ada Lovelace', { name: 'Claude' }),
        }),
        version('agent', 4, {
          source: 'restored',
          ...attributed('Ada Lovelace', { name: null }),
        }),
        version('nameless-agent', 5, {
          source: 'agent',
          ...attributed('', { name: 'Claude' }),
        }),
        version('nameless', 6, { ...attributed('') }),
        uncredited(version('unrecorded-agent', 7, { source: 'agent' })),
        version('service', 8, {
          source: 'existing',
          createdBy: null,
          actor: { name: 'OpenKnowledge' },
        }),
        version('outside', 9, {
          source: 'synced_folder',
          createdBy: null,
          actor: { name: 'File System' },
        }),
      ]);

    await openTimeline();
    await vi.waitFor(() => expect(versionRows()).toHaveLength(9));

    expect(
      versionRows().map((row) => ({
        author: row.querySelector('[data-testid="file-version-author"]')?.textContent ?? null,
        icon:
          row.querySelector('[data-testid="file-version-author-icon"] svg title')?.textContent ??
          [
            ...(row.querySelector('[data-testid="file-version-author-icon"] svg')?.classList ?? []),
          ].find((name) => /^lucide-(?!icon$)/.test(name)),
      })),
    ).toEqual([
      { author: 'Ada Lovelace', icon: 'lucide-user' },
      { author: 'Bo Chen', icon: 'lucide-hard-drive' },
      { author: "Ada Lovelace's Claude", icon: 'Claude icon' },
      { author: "Ada Lovelace's agent", icon: 'lucide-sparkles' },
      { author: "Someone's agent", icon: 'Claude icon' },
      { author: 'Someone', icon: 'lucide-user' },
      { author: 'An agent', icon: 'lucide-sparkles' },
      { author: 'OpenKnowledge', icon: 'lucide-arrow-down-to-line' },
      { author: 'Outside change', icon: 'lucide-hard-drive' },
    ]);
  });

  test('rows name a member by their name in the brain’s member list, so a rename shows without the version being recorded again', async () => {
    setCommentsAvailable(true);
    roster = [{ userId: 'principal-ada', displayName: 'Ada King' }];
    history.list = () =>
      listed([
        version('person', 1, { current: true, ...attributed('Ada Lovelace') }),
        version('client', 2, {
          source: 'agent',
          ...attributed('Ada Lovelace', { name: 'Claude' }),
        }),
        version('agent', 3, {
          source: 'agent',
          ...attributed('Ada Lovelace', { name: null }),
        }),
        version('unlisted', 4, { ...writtenBy('principal-bo', 'Bo Chen') }),
      ]);

    await openTimeline();

    await vi.waitFor(async () => {
      await settle();
      expect(
        versionRows().map(
          (row) => row.querySelector('[data-testid="file-version-author"]')?.textContent ?? null,
        ),
      ).toEqual(['Ada King', "Ada King's Claude", "Ada King's agent", 'Bo Chen']);
    });
  });
});

describe('each file version row says how the version was made', () => {
  test('a synced-folder version and an editor save show their labels, and a source the app does not know shows as a change', async () => {
    history.list = () =>
      listed([
        version('synced', 1, { current: true, source: 'synced_folder', size: 1024 }),
        version('saved', 2, { source: 'editor_save', size: 1024 }),
        version('unknown', 3, { source: 'scanned_import', size: 1024 }),
      ]);

    await openTimeline();
    await vi.waitFor(() => expect(versionRows()).toHaveLength(3));

    expect(versionRows().map((row) => row.textContent)).toEqual([
      expect.stringContaining('From a synced folder · 1 KiB'),
      expect.stringContaining('Created · 1 KiB'),
      expect.stringContaining('Changed · 1 KiB'),
    ]);
  });
});
