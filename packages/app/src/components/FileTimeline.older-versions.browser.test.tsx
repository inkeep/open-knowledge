import type { AssetVersion } from '@inkeep/openknowledge-core/uploads';
import { act, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { FILE_HISTORY_POLL_BASE_MS, FileTimeline } from '@/components/FileTimeline';
import { TooltipProvider } from '@/components/ui/tooltip';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import {
  assetIdOf,
  assetLookupAnswer,
  assetVersionsRequest,
  writtenBy,
} from '@/test-utils/asset-versions-fetch.test-helper';
import {
  brainApiQuery,
  localApiRoute,
  publicApiError,
} from '@/test-utils/brain-api-fetch.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const BRAIN = 'p1';
const PATH = 'files/archive.zip';
const FIRST_PAGE = 50;
const HOUR_MS = 3_600_000;
const OPENED_AT = Date.now();

let listed: AssetVersion[] = [];
let olderPageFails = false;
let olderPagesHeld = false;
const heldOlderPages: (() => void)[] = [];
const olderCursors: string[] = [];

function version(prefix: string, index: number): AssetVersion {
  const id = `${prefix}${index}`;
  return {
    brainId: BRAIN,
    assetId: assetIdOf(PATH),
    version: id,
    name: 'archive.zip',
    etag: `"sha256-${id.padEnd(64, '0')}"`,
    size: 2048,
    contentType: 'application/zip',
    assetClass: 'zip',
    source: 'upload',
    ...writtenBy('principal-ada', 'Ada Lovelace'),
    createdAt: new Date(OPENED_AT - index * HOUR_MS).toISOString(),
    current: index === 0,
    restoredFrom: null,
  };
}

function versionsOf(prefix: string, count: number): AssetVersion[] {
  return Array.from({ length: count }, (_, index) => version(prefix, index));
}

function pageOf(query: URLSearchParams) {
  const cursor = query.get('cursor');
  const limit = Number(query.get('limit') ?? listed.length);
  const start =
    cursor === null ? 0 : listed.findIndex((entry) => `before-${entry.version}` === cursor) + 1;
  const items = listed.slice(start, start + limit);
  const last = items.at(-1);
  return {
    items,
    nextCursor:
      start + limit < listed.length && last !== undefined ? `before-${last.version}` : null,
  };
}

async function answer(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const request =
    input instanceof Request ? input : new Request(new URL(String(input), location.origin), init);
  const versions = assetVersionsRequest(request);
  if (versions?.kind === 'lookup') return assetLookupAnswer(versions.path);
  if (versions?.kind === 'list' && versions.assetId === assetIdOf(PATH)) {
    const query = brainApiQuery(request);
    const cursor = query.get('cursor');
    if (cursor !== null) {
      olderCursors.push(cursor);
      if (olderPagesHeld) await new Promise<void>((resolve) => heldOlderPages.push(resolve));
      if (olderPageFails) return publicApiError(503, 'SERVICE_UNAVAILABLE', 'Unavailable');
    }
    return Response.json(pageOf(query));
  }
  if (localApiRoute(request) === 'comments/mention-candidates')
    return publicApiError(503, 'SERVICE_UNAVAILABLE', 'Unavailable');
  return new Response(null, { status: 404 });
}

function versionRows(): HTMLElement[] {
  return screen.queryAllByTestId('file-version-row');
}

function listedVersions(): (string | null)[] {
  return versionRows().map(
    (row) => row.closest('[data-version]')?.getAttribute('data-version') ?? null,
  );
}

function showOlder(): HTMLElement {
  return screen.getByRole('button', { name: 'Show older' });
}

function showOlderState() {
  const button = showOlder();
  return {
    offered: button.getAttribute('aria-disabled') !== 'true',
    said: button.parentElement?.querySelector('[role="status"]')?.textContent ?? null,
  };
}

async function settle(ms = 0): Promise<void> {
  await act(() => vi.advanceTimersByTimeAsync(ms));
}

async function openTimeline(): Promise<void> {
  renderWithI18n(
    <TooltipProvider>
      <FileTimeline path={PATH} onScreen />
    </TooltipProvider>,
  );
  await vi.waitFor(async () => {
    await settle();
    expect(versionRows()).toHaveLength(FIRST_PAGE);
  });
}

async function pressShowOlder(): Promise<void> {
  showOlder().click();
  await settle();
}

async function refreshWithAnotherFile(): Promise<void> {
  listed = versionsOf('n', FIRST_PAGE * 2 + 20);
  await vi.waitFor(async () => {
    await settle(FILE_HISTORY_POLL_BASE_MS);
    expect(listedVersions()[0]).toBe('n0');
  });
}

const originalLocation = `${location.pathname}${location.search}${location.hash}`;

beforeEach(() => {
  listed = versionsOf('a', FIRST_PAGE * 2 + 20);
  olderPageFails = false;
  olderPagesHeld = false;
  heldOlderPages.length = 0;
  olderCursors.length = 0;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  vi.stubGlobal('fetch', answer);
  window.history.replaceState(null, '', `/projects/${BRAIN}/`);
  setBrowserBrainId(BRAIN);
});

afterEach(() => {
  for (const release of heldOlderPages) release();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  setBrowserBrainId(null);
  window.history.replaceState(null, '', originalLocation);
});

describe('Show older after a refresh replaced the list in the file Timeline', () => {
  test('a failure to load an older page of the replaced list is not shown under the new list', async () => {
    olderPageFails = true;
    await openTimeline();
    await pressShowOlder();
    await vi.waitFor(() =>
      expect(showOlderState()).toEqual({ offered: true, said: 'History unavailable' }),
    );

    await refreshWithAnotherFile();

    expect(showOlderState()).toEqual({ offered: true, said: '' });
  });

  test('Show older is offered for the new list at once, while the page of the replaced list is still loading', async () => {
    olderPagesHeld = true;
    await openTimeline();
    await pressShowOlder();
    expect(showOlderState()).toEqual({ offered: false, said: '' });

    await refreshWithAnotherFile();

    expect(showOlderState()).toEqual({ offered: true, said: '' });
    await pressShowOlder();
    expect(showOlderState()).toEqual({ offered: false, said: '' });
    olderPageFails = true;
    heldOlderPages.shift()?.();
    await settle();
    expect(showOlderState()).toEqual({ offered: false, said: '' });

    olderPageFails = false;
    olderPagesHeld = false;
    heldOlderPages.shift()?.();
    await vi.waitFor(async () => {
      await settle();
      expect(listedVersions()).toHaveLength(FIRST_PAGE * 2);
    });
    expect(olderCursors).toEqual(['before-a49', 'before-n49']);
    expect(listedVersions().at(-1)).toBe('n99');
    expect(showOlderState()).toEqual({ offered: true, said: '' });
  });
});
