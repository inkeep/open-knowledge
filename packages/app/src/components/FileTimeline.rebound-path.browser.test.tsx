import { generateResourceId } from '@inkeep/openknowledge-core/resource-ids';
import type { AssetVersion } from '@inkeep/openknowledge-core/uploads';
import { act, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { FILE_HISTORY_POLL_BASE_MS, FileTimeline } from '@/components/FileTimeline';
import { FileVersionPreviewHost } from '@/components/FileVersionPreviewHost';
import { TooltipProvider } from '@/components/ui/tooltip';
import { setBrowserBrainEntryAccess, setBrowserBrainId } from '@/lib/brain-capabilities';
import { getBrainScope, switchBrainScope } from '@/lib/brain-scope';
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
import { FIXTURE_BRAIN_ID, uploadingAssetItem } from '@/test-utils/file-items.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const PROJECT = 'p1';
const PATH = 'files/rebound.zip';
const FIRST_PAGE = 50;
const HOUR_MS = 3_600_000;
const OPENED_AT = Date.now();
const MOVED_AWAY = assetIdOf(PATH);

type PathBinding =
  | { readonly kind: 'file'; readonly assetId: string }
  | { readonly kind: 'not-ready' }
  | { readonly kind: 'absent' }
  | { readonly kind: 'unreachable' }
  | { readonly kind: 'link-refused' };

interface HeldLookup {
  readonly binding: PathBinding;
  readonly release: () => void;
}

let binding: PathBinding = { kind: 'file', assetId: MOVED_AWAY };
let historyById = new Map<string, AssetVersion[]>();
let failingLists = new Set<string>();
const olderRequests: { assetId: string; cursor: string }[] = [];
let holdingLookups = false;
let lookupPaths: string[] = [];
let lookupTimes: number[] = [];
let listedAssetIds: string[] = [];
let heldList: {
  readonly assetId: string;
  reached: boolean;
  readonly opened: Promise<void>;
} | null = null;
const heldLookups: HeldLookup[] = [];

function version(prefix: string, index: number, assetId = MOVED_AWAY): AssetVersion {
  const id = `${prefix}${index}`;
  return {
    brainId: FIXTURE_BRAIN_ID,
    assetId,
    version: id,
    name: 'rebound.zip',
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

function versionsOf(prefix: string, count: number, assetId = MOVED_AWAY): AssetVersion[] {
  return Array.from({ length: count }, (_, index) => version(prefix, index, assetId));
}

function pageOf(history: AssetVersion[], query: URLSearchParams) {
  const cursor = query.get('cursor');
  const limit = Number(query.get('limit') ?? history.length);
  const start =
    cursor === null ? 0 : history.findIndex((entry) => `before-${entry.version}` === cursor) + 1;
  const items = history.slice(start, start + limit);
  const last = items.at(-1);
  return {
    items,
    nextCursor:
      start + limit < history.length && last !== undefined ? `before-${last.version}` : null,
  };
}

function lookupAnswer(path: string, observed: PathBinding): Response {
  switch (observed.kind) {
    case 'not-ready':
      return Response.json(uploadingAssetItem(path));
    case 'absent':
      return publicApiError(404, 'NOT_FOUND', 'No file at this path.', {
        type: 'urn:openknowledge:error:asset-not-found',
      });
    case 'unreachable':
      return publicApiError(503, 'SERVICE_UNAVAILABLE', 'Unavailable');
    case 'link-refused':
      return publicApiError(
        503,
        'SERVICE_UNAVAILABLE',
        'A download link could not be made for this file',
      );
    case 'file':
      return assetLookupAnswer(path, observed.assetId);
  }
}

async function answer(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const request =
    input instanceof Request ? input : new Request(new URL(String(input), location.origin), init);
  const versions = assetVersionsRequest(request);
  if (versions?.kind === 'lookup') {
    lookupPaths.push(versions.path);
    lookupTimes.push(Date.now());
    const observed = binding;
    if (holdingLookups) {
      const { promise, resolve } = Promise.withResolvers<void>();
      heldLookups.push({ binding: observed, release: resolve });
      await promise;
    }
    return lookupAnswer(versions.path, observed);
  }
  if (versions?.kind === 'list') {
    listedAssetIds.push(versions.assetId);
    const history = historyById.get(versions.assetId);
    if (history === undefined) return new Response(null, { status: 404 });
    const hold = heldList;
    if (hold !== null && hold.assetId === versions.assetId) {
      hold.reached = true;
      await hold.opened;
    }
    if (failingLists.has(versions.assetId))
      return publicApiError(503, 'SERVICE_UNAVAILABLE', 'Unavailable');
    const query = brainApiQuery(request);
    const cursor = query.get('cursor');
    if (cursor !== null) olderRequests.push({ assetId: versions.assetId, cursor });
    return Response.json(pageOf(history, query));
  }
  if (localApiRoute(request) === 'comments/mention-candidates')
    return publicApiError(503, 'SERVICE_UNAVAILABLE', 'Unavailable');
  const { pathname } = new URL(request.url);
  if (pathname.startsWith(`/v1/brains/${PROJECT}/assets/`) && pathname.endsWith('/download'))
    return new Response(null, { status: 200 });
  return new Response(null, { status: 404 });
}

function listedVersions(): (string | null)[] {
  return screen
    .queryAllByTestId('file-version-row')
    .map((row) => row.closest('[data-version]')?.getAttribute('data-version') ?? null);
}

function rowButton(versionId: string): HTMLElement {
  const row = document.querySelector<HTMLElement>(
    `[data-version="${versionId}"] [data-testid="file-version-row"]`,
  );
  if (row === null) throw new Error(`no row for ${versionId}`);
  return row;
}

function focusedElement() {
  const element = document.activeElement;
  return {
    element: element?.tagName ?? null,
    text: element === document.body ? null : (element?.textContent ?? null),
  };
}

const FOCUS_ON_TIMELINE_HEADING = { element: 'H2', text: 'Timeline' };

function historyFailure(): string {
  return screen.getByTestId('file-history-failure').textContent ?? '';
}

async function settle(ms = 0): Promise<void> {
  await act(() => vi.advanceTimersByTimeAsync(ms));
}

async function openTimeline(): Promise<(path: string) => void> {
  const { rerender } = renderWithI18n(
    <TooltipProvider>
      <FileVersionPreviewHost path={PATH}>{null}</FileVersionPreviewHost>
      <FileTimeline path={PATH} onScreen />
    </TooltipProvider>,
  );
  await vi.waitFor(async () => {
    await settle();
    expect(listedVersions()).toHaveLength(FIRST_PAGE);
  });
  expect(listedVersions()[0]).toBe('a0');
  return (path) =>
    rerender(
      <TooltipProvider>
        <FileVersionPreviewHost path={path}>{null}</FileVersionPreviewHost>
        <FileTimeline path={path} onScreen />
      </TooltipProvider>,
    );
}

function moveAwayAndPutAnotherFileAtThePath(prefix = 'b'): string {
  const replacement = generateResourceId('asset');
  historyById.set(replacement, versionsOf(prefix, FIRST_PAGE * 2 + 20, replacement));
  binding = { kind: 'file', assetId: replacement };
  return replacement;
}

function holdListOf(assetId: string): {
  readonly reached: () => boolean;
  readonly release: () => void;
} {
  const { promise: opened, resolve: open } = Promise.withResolvers<void>();
  const hold = { assetId, reached: false, opened };
  heldList = hold;
  const release = () => {
    if (heldList === hold) heldList = null;
    open();
  };
  onTestFinished(release);
  return { reached: () => hold.reached, release };
}

const originalLocation = `${location.pathname}${location.search}${location.hash}`;

beforeEach(() => {
  binding = { kind: 'file', assetId: MOVED_AWAY };
  historyById = new Map([[MOVED_AWAY, versionsOf('a', FIRST_PAGE * 2 + 20)]]);
  failingLists = new Set();
  olderRequests.length = 0;
  holdingLookups = false;
  lookupPaths = [];
  lookupTimes = [];
  listedAssetIds = [];
  heldLookups.length = 0;
  heldList = null;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  vi.stubGlobal('fetch', answer);
  window.history.replaceState(null, '', `/projects/${PROJECT}/`);
  setBrowserBrainId(PROJECT);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  setBrowserBrainId(null);
  window.history.replaceState(null, '', originalLocation);
});

describe('the file Timeline after its path comes to name another file', () => {
  test('when the path now names another file whose versions fail to list, the moved file’s versions are no longer offered', async () => {
    await openTimeline();
    const replacement = moveAwayAndPutAnotherFileAtThePath();
    failingLists.add(replacement);
    const list = holdListOf(replacement);

    await settle(FILE_HISTORY_POLL_BASE_MS);
    await vi.waitFor(async () => {
      await settle();
      expect(list.reached()).toBe(true);
      expect(listedVersions()).toEqual([]);
    });
    list.release();
    await vi.waitFor(async () => {
      await settle();
      expect(historyFailure()).toBe('History unavailable');
    });

    expect(listedVersions()).toEqual([]);
  });

  test('when the path now holds only an upload that has not finished, the moved file’s versions are no longer offered', async () => {
    await openTimeline();
    binding = { kind: 'not-ready' };

    await settle(FILE_HISTORY_POLL_BASE_MS);
    await vi.waitFor(async () => {
      await settle();
      expect(historyFailure()).toBe('History unavailable');
    });

    expect(listedVersions()).toEqual([]);
  });

  test('a list refresh that fails for the same file keeps its versions on offer', async () => {
    await openTimeline();
    failingLists.add(MOVED_AWAY);

    await vi.waitFor(async () => {
      await settle(FILE_HISTORY_POLL_BASE_MS);
      expect(historyFailure()).toBe('History unavailable');
    });

    expect(listedVersions()).toHaveLength(FIRST_PAGE);
    expect(listedVersions()[0]).toBe('a0');
  });

  test('Show older pressed before the next poll notices the new file loads the new file’s history, not older versions of the moved file', async () => {
    await openTimeline();
    moveAwayAndPutAnotherFileAtThePath();

    screen.getByRole('button', { name: 'Show older' }).click();

    await vi.waitFor(async () => {
      await settle();
      expect(listedVersions()[0]).toBe('b0');
    });
    expect(listedVersions()).toHaveLength(FIRST_PAGE);
    expect(listedVersions().filter((entry) => entry?.startsWith('a'))).toEqual([]);
    expect(olderRequests.filter((request) => request.assetId === MOVED_AWAY)).toEqual([]);
  });

  test.each([
    { answer: 'no file', binding: { kind: 'absent' } as const },
    { answer: 'only an unfinished upload', binding: { kind: 'not-ready' } as const },
  ])(
    'Show older answered with $answer at the path stops offering the moved file’s versions',
    async ({ binding: atPath }) => {
      await openTimeline();
      binding = atPath;

      screen.getByRole('button', { name: 'Show older' }).click();

      await vi.waitFor(async () => {
        await settle();
        expect(screen.queryAllByText('History unavailable')).not.toEqual([]);
      });
      expect(listedVersions()).toEqual([]);
      expect(historyFailure()).toBe('History unavailable');
      expect(olderRequests).toEqual([]);
    },
  );

  test('Show older whose check of the path cannot reach the service keeps the listed versions on offer', async () => {
    await openTimeline();
    binding = { kind: 'unreachable' };

    screen.getByRole('button', { name: 'Show older' }).click();

    await vi.waitFor(async () => {
      await settle();
      expect(screen.queryAllByText('History unavailable')).not.toEqual([]);
    });
    expect(listedVersions()).toHaveLength(FIRST_PAGE);
    expect(listedVersions()[0]).toBe('a0');
    expect(historyFailure()).toBe('');
  });

  test('a Show older answer that arrives after a poll listed a newer file at the path leaves that newer file’s versions in place', async () => {
    await openTimeline();
    moveAwayAndPutAnotherFileAtThePath('b');
    holdingLookups = true;

    screen.getByRole('button', { name: 'Show older' }).click();
    await vi.waitFor(async () => {
      await settle();
      expect(heldLookups).toHaveLength(1);
    });
    expect(heldLookups[0]?.binding.kind).toBe('file');

    holdingLookups = false;
    moveAwayAndPutAnotherFileAtThePath('c');
    await vi.waitFor(async () => {
      await settle(FILE_HISTORY_POLL_BASE_MS);
      expect(listedVersions()[0]).toBe('c0');
    });
    expect(listedVersions()).toHaveLength(FIRST_PAGE);

    holdingLookups = true;
    heldLookups[0]?.release();
    await settle();
    await settle();

    expect(listedVersions()).toHaveLength(FIRST_PAGE);
    expect(listedVersions()[0]).toBe('c0');
    expect(heldLookups).toHaveLength(1);
  });
});

describe('the file Timeline when its path check cannot make a download link', () => {
  function addNewestVersion(): void {
    historyById.set(MOVED_AWAY, [
      { ...version('n', 0), current: true },
      ...versionsOf('a', FIRST_PAGE * 2 + 20).map((entry) => ({ ...entry, current: false })),
    ]);
  }

  test('keeps listing the file the path last named, with no failure shown', async () => {
    await openTimeline();
    binding = { kind: 'link-refused' };
    addNewestVersion();

    await settle(FILE_HISTORY_POLL_BASE_MS);
    await vi.waitFor(async () => {
      await settle();
      expect(listedVersions()[0]).toBe('n0');
    });

    expect(historyFailure()).toBe('');
    expect(listedVersions()[1]).toBe('a0');
  });

  test('after the Timeline moves to another path, a refused link there does not list the previous path’s file', async () => {
    const showPath = await openTimeline();
    binding = { kind: 'link-refused' };
    const listsBefore = listedAssetIds.length;

    showPath('files/other.zip');
    await vi.waitFor(async () => {
      await settle();
      expect(lookupPaths.at(-1)).toBe('files/other.zip');
      expect(historyFailure()).toBe('History unavailable');
    });

    expect(listedAssetIds.slice(listsBefore)).toEqual([]);
  });

  test('a Show older answer superseded by a newer listing is not the file it lists once the link is refused', async () => {
    await openTimeline();
    const superseded = moveAwayAndPutAnotherFileAtThePath('b');
    holdingLookups = true;
    screen.getByRole('button', { name: 'Show older' }).click();
    await vi.waitFor(async () => {
      await settle();
      expect(heldLookups).toHaveLength(1);
    });
    holdingLookups = false;
    const newer = moveAwayAndPutAnotherFileAtThePath('c');
    await settle(FILE_HISTORY_POLL_BASE_MS);
    await vi.waitFor(async () => {
      await settle();
      expect(listedVersions()[0]).toBe('c0');
    });
    heldLookups[0]?.release();
    await settle();
    expect(listedVersions()[0]).toBe('c0');

    binding = { kind: 'link-refused' };
    const listsBefore = listedAssetIds.length;
    await settle(FILE_HISTORY_POLL_BASE_MS);
    await vi.waitFor(async () => {
      await settle();
      expect(listedAssetIds.length).toBeGreaterThan(listsBefore);
    });

    expect(listedAssetIds.slice(listsBefore)).not.toContain(superseded);
    expect(new Set(listedAssetIds.slice(listsBefore))).toEqual(new Set([newer]));
    expect(listedVersions()[0]).toBe('c0');
  });

  test('a Show older answer superseded by a refresh that found no file is not the file it lists once the link is refused', async () => {
    await openTimeline();
    moveAwayAndPutAnotherFileAtThePath('b');
    holdingLookups = true;
    screen.getByRole('button', { name: 'Show older' }).click();
    await vi.waitFor(async () => {
      await settle();
      expect(heldLookups).toHaveLength(1);
    });
    holdingLookups = false;
    binding = { kind: 'absent' };
    await settle(FILE_HISTORY_POLL_BASE_MS);
    await vi.waitFor(async () => {
      await settle();
      expect(historyFailure()).toBe('History unavailable');
    });
    heldLookups[0]?.release();
    await settle();

    binding = { kind: 'link-refused' };
    const listsBefore = listedAssetIds.length;
    const lookupsBefore = lookupPaths.length;
    await settle(FILE_HISTORY_POLL_BASE_MS * 2);
    await vi.waitFor(async () => {
      await settle();
      expect(lookupPaths.length).toBeGreaterThan(lookupsBefore);
    });
    await settle();

    expect(listedAssetIds.slice(listsBefore)).toEqual([]);
    expect(historyFailure()).toBe('History unavailable');
  });

  async function confirmRestoreOf(versionId: string): Promise<void> {
    setBrowserBrainEntryAccess({ canEdit: true, canComment: true });
    onTestFinished(() => setBrowserBrainEntryAccess(null));
    rowButton(versionId).click();
    const restore = await vi.waitFor(async () => {
      await settle();
      return screen.getByTestId('file-version-restore');
    });
    restore.click();
    const confirm = await vi.waitFor(async () => {
      await settle();
      return screen.getByTestId('file-version-restore-confirm');
    });
    confirm.click();
  }

  async function answerHeldLookupThenRefuseLinks(): Promise<number> {
    await vi.waitFor(async () => {
      await settle();
      expect(heldLookups).toHaveLength(1);
    });
    binding = { kind: 'link-refused' };
    holdingLookups = false;
    const listsBefore = listedAssetIds.length;
    heldLookups[0]?.release();
    return listsBefore;
  }

  test('after a restore finds another file at the path, a refused link lists that file, not the one the Timeline showed', async () => {
    await openTimeline();
    const replacement = moveAwayAndPutAnotherFileAtThePath();
    holdingLookups = true;
    await confirmRestoreOf('a1');

    const listsBefore = await answerHeldLookupThenRefuseLinks();
    await vi.waitFor(async () => {
      await settle();
      expect(listedVersions()[0]).toBe('b0');
    });

    expect(listedAssetIds.slice(listsBefore)).not.toContain(MOVED_AWAY);
    expect(listedAssetIds.slice(listsBefore)).toContain(replacement);
  });

  const NO_FILE_FOUND_BY = [
    {
      by: 'a refresh',
      ask: async () => {
        await settle(FILE_HISTORY_POLL_BASE_MS);
      },
    },
    {
      by: 'Show older',
      ask: async () => {
        screen.getByRole('button', { name: 'Show older' }).click();
      },
    },
    { by: 'a restore', ask: () => confirmRestoreOf('a1') },
  ] as const;

  test.each(NO_FILE_FOUND_BY)(
    'after $by finds no file at the path, a refused link lists nothing',
    async ({ ask }) => {
      await openTimeline();
      binding = { kind: 'absent' };
      holdingLookups = true;
      await ask();

      const listsBefore = await answerHeldLookupThenRefuseLinks();
      await vi.waitFor(async () => {
        await settle();
        expect(historyFailure()).toBe('History unavailable');
      });
      const lookupsBefore = lookupPaths.length;
      await settle(FILE_HISTORY_POLL_BASE_MS * 2);
      await vi.waitFor(async () => {
        await settle();
        expect(lookupPaths.length).toBeGreaterThan(lookupsBefore);
      });
      await settle();

      expect(listedAssetIds.slice(listsBefore)).toEqual([]);
      expect(historyFailure()).toBe('History unavailable');
    },
  );

  test('after the brain is switched, a refused link does not list the file the path named in the previous brain', async () => {
    await openTimeline();
    binding = { kind: 'link-refused' };
    const listsBefore = listedAssetIds.length;
    const lookupsBefore = lookupPaths.length;

    switchBrainScope(getBrainScope());
    setBrowserBrainId(PROJECT);
    await settle(FILE_HISTORY_POLL_BASE_MS);
    await vi.waitFor(async () => {
      await settle();
      expect(lookupPaths.length).toBeGreaterThan(lookupsBefore);
      expect(historyFailure()).toBe('History unavailable');
    });

    expect(listedAssetIds.slice(listsBefore)).toEqual([]);
  });
});

describe('the file Timeline when its path names no file', () => {
  test('backs off its checks of the path, as it does for other failures, and keeps saying history is unavailable', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    await openTimeline();
    binding = { kind: 'absent' };

    await settle(FILE_HISTORY_POLL_BASE_MS);
    await vi.waitFor(async () => {
      await settle();
      expect(historyFailure()).toBe('History unavailable');
    });
    const absentCheck = lookupTimes.length;
    expect(absentCheck).toBeGreaterThan(0);

    await act(() => vi.advanceTimersToNextTimerAsync());
    await vi.waitFor(async () => {
      await settle();
      expect(lookupTimes.length).toBeGreaterThan(absentCheck);
    });

    const checkedAbsentAt = lookupTimes[absentCheck - 1] ?? Number.NaN;
    const checkedAgainAt = lookupTimes[absentCheck] ?? Number.NaN;
    expect(checkedAgainAt - checkedAbsentAt).toBeGreaterThan(FILE_HISTORY_POLL_BASE_MS * 1.5);
    expect(historyFailure()).toBe('History unavailable');
  });
});

describe('keyboard focus in the file Timeline once its path names another file or no file', () => {
  const REBINDS = [
    { now: 'another file', rebind: () => void moveAwayAndPutAnotherFileAtThePath() },
    {
      now: 'no file',
      rebind: () => {
        binding = { kind: 'absent' };
      },
    },
  ] as const;

  test.each(REBINDS)(
    'focus on a listed version’s row moves to the Timeline heading once a refresh finds $now at the path',
    async ({ rebind }) => {
      await openTimeline();
      const row = rowButton('a1');
      row.focus();
      expect(document.activeElement).toBe(row);
      rebind();

      await settle(FILE_HISTORY_POLL_BASE_MS);
      await vi.waitFor(async () => {
        await settle();
        expect(listedVersions().filter((entry) => entry?.startsWith('a'))).toEqual([]);
      });
      await settle();

      expect(row.isConnected).toBe(false);
      expect(focusedElement()).toEqual(FOCUS_ON_TIMELINE_HEADING);
    },
  );

  test.each(REBINDS)(
    'focus on Show older moves to the Timeline heading once pressing it finds $now at the path',
    async ({ rebind }) => {
      await openTimeline();
      const showOlder = screen.getByRole('button', { name: 'Show older' });
      showOlder.focus();
      expect(document.activeElement).toBe(showOlder);
      rebind();

      showOlder.click();
      await vi.waitFor(async () => {
        await settle();
        expect(listedVersions().filter((entry) => entry?.startsWith('a'))).toEqual([]);
      });
      await settle();

      expect(showOlder.isConnected).toBe(false);
      expect(focusedElement()).toEqual(FOCUS_ON_TIMELINE_HEADING);
    },
  );

  test('closing the restore dialog after a refresh finds no file at the path returns focus to the Timeline heading', async () => {
    setBrowserBrainEntryAccess({ canEdit: true, canComment: true });
    onTestFinished(() => setBrowserBrainEntryAccess(null));
    await openTimeline();
    rowButton('a1').click();
    const restore = await vi.waitFor(async () => {
      await settle();
      return screen.getByTestId('file-version-restore');
    });
    restore.focus();
    restore.click();
    const dialog = await vi.waitFor(async () => {
      await settle();
      return screen.getByRole('dialog');
    });
    binding = { kind: 'absent' };
    await settle(FILE_HISTORY_POLL_BASE_MS);
    await vi.waitFor(async () => {
      await settle();
      expect(historyFailure()).toBe('History unavailable');
    });
    expect(restore.isConnected).toBe(false);

    screen.getByTestId('file-version-restore-cancel').click();
    await vi.waitFor(async () => {
      await settle();
      expect(dialog.isConnected).toBe(false);
    });
    await settle();

    expect(focusedElement()).toEqual(FOCUS_ON_TIMELINE_HEADING);
  });
});
