import type { AssetVersion } from '@inkeep/openknowledge-core/uploads';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { TooltipProvider } from '@/components/ui/tooltip';
import {
  assetIdOf,
  assetLookupAnswer,
  assetVersionsRequest,
  writtenBy,
} from '@/test-utils/asset-versions-fetch.test-helper';
import { publicApiError } from '@/test-utils/brain-api-fetch.test-helper';
import { FIXTURE_BRAIN_ID } from '@/test-utils/file-items.test-helper';

const { FileTimeline } = await import('./FileTimeline');

const PATH = 'images/diagram.png';
const ADA = writtenBy('principal-ada', 'Ada Lovelace');

function version(
  id: string,
  minutesAgo: number,
  overrides: Partial<AssetVersion> = {},
): AssetVersion {
  return {
    brainId: FIXTURE_BRAIN_ID,
    assetId: assetIdOf(PATH),
    version: id,
    name: 'diagram.png',
    etag: `"sha256-${id.padEnd(64, '0')}"`,
    size: 2048,
    contentType: 'image/png',
    assetClass: 'png',
    source: 'upload',
    ...ADA,
    createdAt: new Date(Date.now() - minutesAgo * 60_000).toISOString(),
    current: false,
    restoredFrom: null,
    ...overrides,
  };
}

function withoutCredit(entry: AssetVersion): AssetVersion {
  return { ...entry, createdBy: null, actor: { name: 'Agent' } };
}

interface ListCall {
  readonly assetId: string;
  readonly cursor: string | null;
}

let listCalls: ListCall[] = [];
let originalFetch: typeof globalThis.fetch;

type VersionPage = { items: AssetVersion[]; nextCursor: string | null };

function serveVersions(answer: (call: ListCall) => Response | VersionPage | Promise<Response>) {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const versions = assetVersionsRequest(input);
    if (versions?.kind === 'lookup') return assetLookupAnswer(versions.path);
    if (versions?.kind === 'list') {
      const call = { assetId: versions.assetId, cursor: versions.query.get('cursor') };
      listCalls.push(call);
      const answered = await answer(call);
      return answered instanceof Response ? answered : Response.json(answered);
    }
    return new Response(null, { status: 404 });
  }) as typeof globalThis.fetch;
}

function routeNotFound(): Response {
  return Response.json(
    { defined: false, code: 'NOT_FOUND', message: 'Route not found' },
    { status: 404 },
  );
}

function renderTimeline() {
  return render(
    <TooltipProvider>
      <FileTimeline path={PATH} onScreen />
    </TooltipProvider>,
  );
}

function versionRows() {
  return screen.getAllByTestId('file-version-row');
}

function offeredAsUnavailable(button: HTMLElement | null): boolean | null {
  if (button === null) return null;
  return (button as HTMLButtonElement).disabled || button.getAttribute('aria-disabled') === 'true';
}

beforeEach(() => {
  listCalls = [];
  originalFetch = globalThis.fetch;
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  globalThis.fetch = originalFetch;
  Reflect.deleteProperty(window, 'okDesktop');
});

describe('FileTimeline list', () => {
  test('lists the file’s versions newest first, badging only the current one, with who, size and source', async () => {
    serveVersions(() => ({
      items: [
        version('v3', 1, { current: true, source: 'editor_save', size: 512 }),
        version('v2', 90, {
          source: 'synced_folder',
          ...writtenBy('principal-bo', 'Bo Chen'),
          size: 3 * 1024,
        }),
        version('v1', 300, {
          source: 'agent',
          ...writtenBy('principal-ada', 'Ada Lovelace', 'Agent'),
          size: 2048,
        }),
      ],
      nextCursor: null,
    }));

    renderTimeline();
    await waitFor(() => expect(versionRows()[0]?.textContent).toContain('Ada Lovelace'));

    expect(await screen.findAllByTestId('file-version-row')).toHaveLength(3);
    const [newest, middle, oldest] = versionRows();
    if (!newest || !middle || !oldest) throw new Error('three version rows expected');
    expect(within(newest).getByText('Current')).toBeTruthy();
    expect(within(middle).queryByText('Current')).toBeNull();
    expect(within(oldest).queryByText('Current')).toBeNull();
    expect(newest.textContent).toContain('Ada Lovelace');
    expect(newest.textContent).toContain('Created');
    expect(newest.textContent).toContain('512 B');
    expect(middle.textContent).toContain('Bo Chen');
    expect(middle.textContent).toContain('From a synced folder');
    expect(middle.textContent).toContain('3 KiB');
    expect(oldest.textContent).toContain('Ada Lovelace');
    expect(oldest.textContent).toContain('By an agent');
    expect(oldest.textContent).not.toContain('agent-claude-code');
    expect(listCalls[0]).toEqual({ assetId: assetIdOf(PATH), cursor: null });
  });

  test('uploads seconds apart by one person each list as their own version row, with nothing to expand', async () => {
    serveVersions(() => ({
      items: [
        version('v5', 1, { current: true, source: 'upload' }),
        version('v4', 20, { source: 'upload' }),
        version('v3', 20.1, { source: 'upload' }),
        version('v2', 20.2, { source: 'upload' }),
        version('v1', 600, { source: 'editor_save' }),
      ],
      nextCursor: null,
    }));

    renderTimeline();

    await waitFor(() => expect(versionRows()).toHaveLength(5));
    const rows = versionRows();
    expect(rows.map((row) => row.closest('[data-version]')?.getAttribute('data-version'))).toEqual([
      'v5',
      'v4',
      'v3',
      'v2',
      'v1',
    ]);
    expect(rows.slice(1, 4).map((row) => row.textContent)).toEqual([
      expect.stringContaining('Uploaded · 2 KiB'),
      expect.stringContaining('Uploaded · 2 KiB'),
      expect.stringContaining('Uploaded · 2 KiB'),
    ]);
    const list = screen.getByRole('list', { name: 'Versions' });
    expect(list.querySelector('[aria-expanded]')).toBeNull();
    expect(within(list).getAllByRole('button')).toHaveLength(5);

    const inner = rows[2];
    if (!inner) throw new Error('the v3 row expected');
    fireEvent.click(inner);
    expect(rows.map((row) => row.getAttribute('aria-pressed'))).toEqual([
      'false',
      'false',
      'true',
      'false',
      'false',
    ]);
  });

  test('Show older reads the next page by its cursor and appends it until none is left', async () => {
    serveVersions((call) =>
      call.cursor === null
        ? {
            items: [version('v4', 1, { current: true }), version('v3', 60)],
            nextCursor: 'older-page',
          }
        : { items: [version('v2', 600), version('v1', 6000)], nextCursor: null },
    );

    renderTimeline();

    fireEvent.click(await screen.findByRole('button', { name: 'Show older' }));

    await waitFor(() => expect(versionRows()).toHaveLength(4));
    expect(listCalls.at(-1)).toEqual({ assetId: assetIdOf(PATH), cursor: 'older-page' });
    expect(screen.queryByRole('button', { name: 'Show older' })).toBeNull();
    await waitFor(() =>
      expect(document.activeElement).toBe(
        document.querySelector('[data-version="v2"] [data-testid="file-version-row"]'),
      ),
    );
    expect(screen.queryByText(/No earlier versions/)).toBeNull();
  });

  test('an older page that fails to load says so under Show older and keeps the versions already shown', async () => {
    serveVersions((call) =>
      call.cursor === null
        ? {
            items: [version('v4', 1, { current: true }), version('v3', 60)],
            nextCursor: 'older-page',
          }
        : publicApiError(503, 'SERVICE_UNAVAILABLE', 'Unavailable'),
    );

    renderTimeline();
    const showOlder = await screen.findByRole('button', { name: 'Show older' });
    const announcer = showOlder.parentElement?.querySelector('[role="status"]');
    expect(announcer?.textContent).toBe('');

    fireEvent.click(showOlder);

    expect(await screen.findByText('History unavailable')).toBe(announcer);
    expect(versionRows()).toHaveLength(2);
    expect(offeredAsUnavailable(screen.getByRole('button', { name: 'Show older' }))).toBe(false);
  });

  test('a version recorded while the list is open appears on the next poll, above the ones already shown', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let page: VersionPage = {
      items: [version('v2', 5, { current: true }), version('v1', 60)],
      nextCursor: null,
    };
    serveVersions(() => page);

    renderTimeline();
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(versionRows()).toHaveLength(2);
    expect(vi.getTimerCount()).toBeGreaterThan(0);

    page = {
      items: [
        version('v3', 0, { current: true, source: 'restored', restoredFrom: 'v1' }),
        version('v2', 5),
        version('v1', 60),
      ],
      nextCursor: null,
    };
    await act(() => vi.advanceTimersByTimeAsync(10_000));

    const rows = versionRows();
    expect(rows).toHaveLength(3);
    expect(within(rows[0] as HTMLElement).getByText('Current')).toBeTruthy();
    expect(rows.filter((row) => within(row).queryByText('Current') !== null)).toHaveLength(1);
    expect(rows[0]?.textContent).toContain('Restored from an earlier version');
  });

  test('a newer version arriving after Show older keeps every older version listed exactly once', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let newest: VersionPage = {
      items: [version('v4', 1, { current: true }), version('v3', 60)],
      nextCursor: 'before-v3',
    };
    serveVersions((call) =>
      call.cursor === null
        ? newest
        : { items: [version('v2', 600), version('v1', 6000)], nextCursor: null },
    );

    renderTimeline();
    await act(() => vi.advanceTimersByTimeAsync(0));
    fireEvent.click(screen.getByRole('button', { name: 'Show older' }));
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(versionRows()).toHaveLength(4);

    newest = {
      items: [version('v5', 0, { current: true }), version('v4', 1)],
      nextCursor: 'before-v4',
    };
    await act(() => vi.advanceTimersByTimeAsync(10_000));

    expect(versionRows().map((row) => row.textContent?.includes('Current') ?? false)).toEqual([
      true,
      false,
      false,
      false,
      false,
    ]);
    expect(versionRows()).toHaveLength(5);
    expect(screen.queryByRole('button', { name: 'Show older' })).toBeNull();
  });

  test('an older page that answers after a refresh replaced the list is dropped, so every version is listed once and in order', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let newest: VersionPage = {
      items: [version('v4', 1, { current: true }), version('v3', 60)],
      nextCursor: 'before-v3',
    };
    let answerOlder: (response: Response) => void = () => {};
    serveVersions((call) => {
      if (call.cursor === null) return newest;
      const { promise, resolve } = Promise.withResolvers<Response>();
      answerOlder = resolve;
      return promise;
    });
    const listed = () =>
      versionRows().map((row) => row.closest('[data-version]')?.getAttribute('data-version'));
    const showOlder = () => screen.queryByRole('button', { name: 'Show older' });

    renderTimeline();
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(listed()).toEqual(['v4', 'v3']);
    fireEvent.click(showOlder() as HTMLElement);
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(listCalls.at(-1)).toEqual({ assetId: assetIdOf(PATH), cursor: 'before-v3' });
    expect(offeredAsUnavailable(showOlder())).toBe(true);

    newest = {
      items: [version('v9', 0, { current: true }), version('v8', 2)],
      nextCursor: 'before-v8',
    };
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(listed()).toEqual(['v9', 'v8']);

    await act(async () => {
      answerOlder(
        Response.json({ items: [version('v2', 600), version('v1', 6000)], nextCursor: null }),
      );
      await vi.advanceTimersByTimeAsync(0);
    });
    await vi.waitFor(() => expect(offeredAsUnavailable(showOlder())).toBe(false));

    expect(listed()).toEqual(['v9', 'v8']);
    expect(offeredAsUnavailable(showOlder())).toBe(false);
  });

  test('an older last page dropped by a refresh that replaced the list moves no focus when a later page lists its versions', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const PAGE_SIZE = 50;
    const hoursAgo = (id: string, hours: number) => version(id, hours * 60);
    let recorded = Array.from({ length: PAGE_SIZE + 10 }, (_, index) =>
      hoursAgo(`a${index}`, 100 + index),
    );
    const pageAfter = (cursor: string | null): VersionPage => {
      const start =
        cursor === null
          ? 0
          : recorded.findIndex((entry) => `before-${entry.version}` === cursor) + 1;
      const items = recorded
        .slice(start, start + PAGE_SIZE)
        .map((entry, index) => ({ ...entry, current: start + index === 0 }));
      const last = items.at(-1);
      return {
        items,
        nextCursor:
          start + PAGE_SIZE < recorded.length && last !== undefined
            ? `before-${last.version}`
            : null,
      };
    };
    let holdOlder = true;
    let answerOlder: () => void = () => {};
    serveVersions((call) =>
      call.cursor === null || !holdOlder
        ? pageAfter(call.cursor)
        : new Promise<Response>((resolve) => {
            answerOlder = () => resolve(Response.json(pageAfter(call.cursor)));
          }),
    );
    const listed = () =>
      versionRows().map((row) => row.closest('[data-version]')?.getAttribute('data-version'));
    const showOlder = () => screen.getByRole('button', { name: 'Show older' });
    const pressShowOlder = async () => {
      showOlder().focus();
      fireEvent.click(showOlder());
      await act(() => vi.advanceTimersByTimeAsync(0));
    };

    renderTimeline();
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(listed()).toHaveLength(PAGE_SIZE);
    await pressShowOlder();
    expect(listCalls.at(-1)).toEqual({ assetId: assetIdOf(PATH), cursor: 'before-a49' });

    recorded = [
      ...Array.from({ length: 95 }, (_, index) => hoursAgo(`n${index}`, index)),
      ...recorded,
    ];
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(listed().at(0)).toBe('n0');
    await act(async () => {
      answerOlder();
      await vi.advanceTimersByTimeAsync(0);
    });
    await vi.waitFor(() => expect(offeredAsUnavailable(showOlder())).toBe(false));
    expect(listed()).not.toContain('a50');
    holdOlder = false;

    await pressShowOlder();
    await vi.waitFor(() => expect(listed()).toContain('a4'));
    await pressShowOlder();
    await vi.waitFor(() => expect(listed()).toContain('a54'));

    expect(listed()).toContain('a50');
    const focused = document.activeElement;
    expect({
      onShowOlder: focused === showOlder(),
      row: focused?.closest('[data-version]')?.getAttribute('data-version') ?? null,
    }).toEqual({ onShowOlder: true, row: null });
  });

  test('pressing Show older again while its page loads asks for that page once', async () => {
    const heldOlderAnswers: ((response: Response) => void)[] = [];
    serveVersions((call) =>
      call.cursor === null
        ? {
            items: [version('v4', 1, { current: true }), version('v3', 60)],
            nextCursor: 'older-page',
          }
        : new Promise<Response>((resolve) => {
            heldOlderAnswers.push(resolve);
          }),
    );
    const showOlder = () => screen.queryByRole('button', { name: 'Show older' });
    const olderPageRequests = () => listCalls.filter((call) => call.cursor === 'older-page');
    const listed = () =>
      versionRows().map((row) => row.closest('[data-version]')?.getAttribute('data-version'));

    renderTimeline();
    fireEvent.click(await screen.findByRole('button', { name: 'Show older' }));
    await waitFor(() => expect(olderPageRequests()).toHaveLength(1));
    await waitFor(() => expect(offeredAsUnavailable(showOlder())).toBe(true));

    fireEvent.click(showOlder() as HTMLElement);

    await act(async () => {
      for (const answer of heldOlderAnswers) {
        answer(
          Response.json({ items: [version('v2', 600), version('v1', 6000)], nextCursor: null }),
        );
      }
    });
    await waitFor(() => expect(listed()).toEqual(['v4', 'v3', 'v2', 'v1']));
    expect(showOlder()).toBeNull();
    expect(olderPageRequests()).toHaveLength(1);
  });
});

describe('FileTimeline while versions keep arriving', () => {
  test('a selected and focused current version keeps its row, selection and focus when a new version takes its place as current', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const secondsAgo = (seconds: number) => new Date(Date.now() - seconds * 1000).toISOString();
    const save = (id: string, seconds: number, current = false) =>
      version(id, 0, { source: 'editor_save', createdAt: secondsAgo(seconds), current });
    let page: VersionPage = {
      items: [save('v4', 5, true), save('v3', 10), save('v2', 15), version('v1', 600)],
      nextCursor: null,
    };
    serveVersions(() => page);

    renderTimeline();
    await act(() => vi.advanceTimersByTimeAsync(0));
    const rowOf = (id: string) =>
      document.querySelector<HTMLElement>(
        `[data-version="${id}"] [data-testid="file-version-row"]`,
      );
    const current = rowOf('v4');
    if (current === null) throw new Error('the current version should be listed');
    current.focus();
    fireEvent.click(current);
    expect(within(current).queryByText('Current')).not.toBeNull();

    page = {
      items: [
        save('v5', 2, true),
        save('v4', 5),
        save('v3', 10),
        save('v2', 15),
        version('v1', 600),
      ],
      nextCursor: null,
    };
    await act(() => vi.advanceTimersByTimeAsync(10_000));

    expect(
      versionRows().map((row) => row.closest('[data-version]')?.getAttribute('data-version')),
    ).toEqual(['v5', 'v4', 'v3', 'v2', 'v1']);
    expect(rowOf('v4')).toBe(current);
    expect(within(current).queryByText('Current')).toBeNull();
    expect(current.getAttribute('aria-pressed')).toBe('true');
    expect(document.activeElement).toBe(current);
  });

  test('a refresh that fails after a successful list says so above the versions it keeps, until a refresh succeeds', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const page: VersionPage = {
      items: [version('v2', 5, { current: true }), version('v1', 60)],
      nextCursor: null,
    };
    let failing = false;
    serveVersions(() =>
      failing ? publicApiError(503, 'SERVICE_UNAVAILABLE', 'Unavailable') : page,
    );

    renderTimeline();
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(versionRows()).toHaveLength(2);
    expect(screen.getByTestId('file-history-failure').textContent).toBe('');

    failing = true;
    await act(() => vi.advanceTimersByTimeAsync(10_000));

    expect(screen.getByTestId('file-history-failure').textContent).toBe('History unavailable');
    expect(versionRows()).toHaveLength(2);

    failing = false;
    await act(() => vi.advanceTimersByTimeAsync(20_000));

    expect(screen.getByTestId('file-history-failure').textContent).toBe('');
    expect(versionRows()).toHaveLength(2);
  });

  test('the versions are not read while the panel is off screen, and are read once it is shown', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    serveVersions(() => ({ items: [version('v1', 5, { current: true })], nextCursor: null }));
    const shown = (onScreen: boolean) => (
      <TooltipProvider>
        <FileTimeline path={PATH} onScreen={onScreen} />
      </TooltipProvider>
    );

    const view = render(shown(false));
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(listCalls).toEqual([]);

    view.rerender(shown(true));
    await act(() => vi.advanceTimersByTimeAsync(0));

    expect(listCalls).toEqual([{ assetId: assetIdOf(PATH), cursor: null }]);
    expect(versionRows()).toHaveLength(1);
  });
});

describe('FileTimeline states', () => {
  test('shows the existing loading rows until the first page answers', async () => {
    let release: (response: Response) => void = () => {};
    serveVersions(() => {
      const { promise, resolve } = Promise.withResolvers<Response>();
      release = resolve;
      return promise;
    });

    renderTimeline();

    await waitFor(() => expect(listCalls).toHaveLength(1));
    const loading = await screen.findByText('Loading timeline history');
    expect(loading.closest('[role="status"]')).toBeTruthy();
    act(() =>
      release(Response.json({ items: [version('v1', 1, { current: true })], nextCursor: null })),
    );
    await screen.findByTestId('file-version-row');
    expect(screen.queryByText('Loading timeline history')).toBeNull();
  });

  test('a file with one version says no earlier versions exist and that versions are kept from when file history started', async () => {
    serveVersions(() => ({
      items: [version('v1', 1, { current: true, source: 'existing' })],
      nextCursor: null,
    }));

    renderTimeline();

    expect(
      await screen.findByText(
        'No earlier versions. Versions are kept from the day file history started.',
      ),
    ).toBeTruthy();
    const [only] = versionRows();
    expect(only?.textContent).toContain('2 KiB');
    expect(only?.textContent).not.toContain('·');
  });

  test('a failed list shows the existing unavailable copy', async () => {
    serveVersions(() => publicApiError(503, 'SERVICE_UNAVAILABLE', 'Unavailable'));

    renderTimeline();

    expect(await screen.findByText('History unavailable')).toBeTruthy();
    expect(screen.queryByTestId('file-version-row')).toBeNull();
  });

  test('a browser whose server does not serve the list keeps the unavailable copy', async () => {
    serveVersions(() => routeNotFound());

    renderTimeline();

    expect(await screen.findByText('History unavailable')).toBeTruthy();
  });
});

describe('FileTimeline rows', () => {
  test('a restore row names its source version and jumps to it, scrolling to and focusing that version', async () => {
    const scrolled: string[] = [];
    vi.spyOn(HTMLElement.prototype, 'scrollIntoView').mockImplementation(function (
      this: HTMLElement,
    ) {
      scrolled.push(this.textContent ?? '');
    });
    serveVersions(() => ({
      items: [
        version('v5', 1, { current: true, source: 'restored', restoredFrom: 'v2' }),
        version('v4', 20, { source: 'editor_save' }),
        version('v3', 20.1, { source: 'editor_save' }),
        version('v2', 20.2, { source: 'editor_save', size: 7 }),
        version('v1', 600, { source: 'upload' }),
      ],
      nextCursor: null,
    }));

    renderTimeline();

    const jump = await screen.findByTestId('file-version-restored-from');
    expect(jump.textContent).toMatch(/^Restored to the version from /);
    expect(jump.getAttribute('title')).toBe(jump.textContent);
    fireEvent.click(jump);

    expect(scrolled).toHaveLength(1);
    expect(scrolled[0]).toContain('7 B');
    await waitFor(() =>
      expect(document.activeElement).toBe(
        document.querySelector('[data-version="v2"] [data-testid="file-version-row"]'),
      ),
    );
    vi.restoreAllMocks();
  });

  test('a restore row whose source is not loaded yet names no version to jump to', async () => {
    serveVersions(() => ({
      items: [version('v9', 1, { current: true, source: 'restored', restoredFrom: 'v1' })],
      nextCursor: 'older-page',
    }));

    renderTimeline();

    const [row] = await screen.findAllByTestId('file-version-row');
    expect(row?.textContent).toContain('Restored from an earlier version');
    expect(screen.queryByTestId('file-version-restored-from')).toBeNull();
  });

  test('rows name members by their display name and never show the id of anyone the names do not list', async () => {
    serveVersions(() => ({
      items: [
        version('v3', 1, { current: true }),
        version('v2', 60, { ...writtenBy('principal-bo', '') }),
        withoutCredit(version('v1', 120, { source: 'agent' })),
      ],
      nextCursor: null,
    }));

    renderTimeline();

    await waitFor(() => expect(versionRows()[0]?.textContent).toContain('Ada Lovelace'));
    expect(versionRows()[1]?.textContent).toContain('Someone');
    expect(versionRows()[1]?.textContent).not.toContain('principal-bo');
    expect(versionRows()[2]?.textContent).toContain('An agent');
  });

  test('a version an agent wrote is shown as agent work crediting its member, whatever its source', async () => {
    const adaAgent = writtenBy('principal-ada', 'Ada Lovelace', 'Agent');
    serveVersions(() => ({
      items: [
        version('v3', 1, {
          current: true,
          source: 'restored',
          restoredFrom: 'v1',
          ...adaAgent,
        }),
        version('v2', 60, { source: 'upload' }),
        version('v1', 120, { source: 'existing', ...adaAgent }),
      ],
      nextCursor: null,
    }));

    renderTimeline();

    await waitFor(() => expect(versionRows()[0]?.textContent).toContain("Ada Lovelace's agent"));
    const [restored, uploaded, seeded] = versionRows();
    expect(restored?.querySelector('.lucide-sparkles')).not.toBeNull();
    expect(uploaded?.textContent).toContain('Ada Lovelace');
    expect(uploaded?.textContent).not.toContain('agent');
    expect(uploaded?.querySelector('.lucide-user')).not.toBeNull();
    expect(seeded?.textContent).toContain("Ada Lovelace's agent");
    expect(seeded?.querySelector('.lucide-sparkles')).not.toBeNull();
  });

  test('a first version an agent wrote names the member and client its run recorded', async () => {
    serveVersions(() => ({
      items: [
        version('v1', 120, {
          current: true,
          source: 'existing',
          ...writtenBy('principal-ada', 'Ada Lovelace', 'Claude Code'),
        }),
      ],
      nextCursor: null,
    }));

    renderTimeline();

    await waitFor(() =>
      expect(versionRows()[0]?.textContent).toContain('Ada Lovelace via Claude Code'),
    );
    expect(versionRows()[0]?.textContent).not.toContain('An agent');
    expect(versionRows()[0]?.querySelector('.lucide-sparkles')).not.toBeNull();
  });

  test('a first version an agent session wrote for a member is shown as that member’s agent', async () => {
    serveVersions(() => ({
      items: [
        version('v1', 120, {
          current: true,
          source: 'existing',
          ...writtenBy('principal-ada', 'Ada Lovelace', 'Agent'),
        }),
      ],
      nextCursor: null,
    }));

    renderTimeline();

    await waitFor(() => expect(versionRows()[0]?.textContent).toContain("Ada Lovelace's agent"));
    expect(versionRows()[0]?.querySelector('.lucide-sparkles')).not.toBeNull();
    expect(versionRows()[0]?.textContent).not.toContain('api-caller-skill-write');
  });
});
