import { act, cleanup } from '@testing-library/react';
import { type ComponentType, useEffect, useState } from 'react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { Button } from '@/components/ui/base-button';
import { CommandGroup, CommandItem } from '@/components/ui/command';
import { TooltipProvider } from '@/components/ui/tooltip';
import { currentRoute } from '@/lib/app-route';
import { resetBrainApiReportsForTests } from '@/lib/brain-api-support';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { BRAIN_OPEN, setBrainOpenState } from '@/lib/brain-open-store';
import { lazyWithPreload } from '@/lib/lazy-with-preload';
import { subscribeLocalMenuAction } from '@/lib/local-menu-action-bus';
import {
  __resetServerCapabilitiesStoreForTests,
  setAdvertisedServerCapabilities,
} from '@/lib/server-capabilities-store';
import { __resetViewMenuStateForTests, setViewMenuState } from '@/lib/view-menu-state-store';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { type PaletteBrainSwitch, PaletteBrainSwitchContext } from './palette-brain-switch';
import { PaletteSettingsContext, type PaletteSettingsProps } from './palette-settings';

const BRAIN_ID = '0195ca00-0000-7000-8000-000000000001';
const EMPTY_FOOTER = /^No matches\./;
const COMMAND = 'Show hidden files';
const RETRY_AFTER_SECONDS = 1;
const SEARCH_FAILURE =
  /^(Try again later\.|Search is unavailable|Search is still being prepared|Not available offline|This brain's server is older|Available when setup finishes)/;
const originalUrl = window.location.href;
let listing = pageListDouble();

vi.doMock('@/components/PageListContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/PageListContext')>();
  return { ...actual, usePageList: () => listing };
});

vi.doMock('@/editor/DocumentContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/editor/DocumentContext')>();
  return {
    ...actual,
    useOpenBlobRunner: () => null,
    useDocumentContext: () => ({
      activeDocName: 'notes',
      activeTarget: { kind: 'doc', target: 'notes', docName: 'notes' },
    }),
  };
});

vi.doMock('@/components/handoff/useHandoffDispatch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/handoff/useHandoffDispatch')>();
  return { ...actual, useHandoffDispatch: () => ({ dispatch: async () => {} }) };
});

const { HIDDEN_FILES_PALETTE_ROW } = await import('@/lib/command-menu-parity.test-helper');
const { CommandPalette } = await import('./CommandPalette');
const { COMMAND_PALETTE_SEARCH_WARMING_BUDGET_MS } = await import('./command-palette-search');

beforeEach(() => {
  listing = pageListDouble();
  window.history.replaceState(null, '', `/projects/${BRAIN_ID}/`);
  setBrowserBrainId(BRAIN_ID);
  setViewMenuState({ hiddenFilesOffered: true, canChangeShowHiddenFiles: true });
  resetBrainApiReportsForTests();
});

afterEach(() => {
  cleanup();
  __resetViewMenuStateForTests();
  __resetServerCapabilitiesStoreForTests();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  setBrowserBrainId(null);
  window.history.replaceState(null, '', originalUrl);
});

const SEARCH_UNAVAILABLE_CODES = {
  index_building: 'DERIVED_INDEX_BUILDING',
  transient: 'DERIVED_INDEX_UNAVAILABLE',
  index_paused: 'DERIVED_INDEX_PAUSED',
  disabled: 'FEATURE_DISABLED',
} as const;

const NAMES_A_WAIT: ReadonlySet<string> = new Set(['index_building', 'transient']);

const SERVER_DEFAULT_RETRY_AFTER_SECONDS = 2;

function indexBuilding(answer: {
  readonly reason: keyof typeof SEARCH_UNAVAILABLE_CODES;
  readonly retryAfterSeconds?: number;
}): Response {
  const retryAfterSeconds =
    answer.retryAfterSeconds ??
    (NAMES_A_WAIT.has(answer.reason) ? SERVER_DEFAULT_RETRY_AFTER_SECONDS : undefined);
  return Response.json(
    {
      defined: true,
      code: SEARCH_UNAVAILABLE_CODES[answer.reason],
      message: 'Project search index is building',
      ...(retryAfterSeconds === undefined ? {} : { data: { retryAfterSeconds } }),
    },
    {
      status: 503,
      ...(retryAfterSeconds === undefined
        ? {}
        : { headers: { 'Retry-After': String(retryAfterSeconds) } }),
    },
  );
}

function stubBrainSearch(
  answer: (call: number, query: string) => Response | Promise<Response>,
  brainId = BRAIN_ID,
): () => number {
  let calls = 0;
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input, window.location.href);
    if (!url.pathname.endsWith(`/brains/${brainId}/search`)) {
      return Response.json({ skills: [], truncated: false });
    }
    calls += 1;
    const call = calls;
    const { query } = (await new Request(input, init).json()) as { query: string };
    return answer(call, query);
  });
  return () => calls;
}

async function typeInPalette(query: string) {
  renderWithI18n(
    <TooltipProvider>
      <CommandPalette open onOpenChange={() => {}} />
    </TooltipProvider>,
  );
  const dialog = page.getByRole('dialog', { name: 'Workspace Command Palette' });
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  await userEvent.fill(dialog.getByRole('combobox'), query);
  return dialog;
}

async function searchPalette(
  query: string,
  results: { kind: 'document'; path: string; title: string }[] = [],
  brainSwitch: PaletteBrainSwitch | null = null,
  settings: ComponentType<PaletteSettingsProps> | null = null,
) {
  const response = Response.json({ items: results });
  const search = vi
    .fn(async () => response)
    .mockResolvedValueOnce(
      indexBuilding({ reason: 'index_building', retryAfterSeconds: RETRY_AFTER_SECONDS }),
    );
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input, window.location.href);
    if (url.pathname.endsWith(`/brains/${BRAIN_ID}/search`)) {
      const request = new Request(input, init);
      expect(request.method).toBe('QUERY');
      expect(await request.json()).toMatchObject({ query });
      return search();
    }
    return Response.json({ items: [], truncated: false });
  });

  renderWithI18n(
    <TooltipProvider>
      <PaletteBrainSwitchContext value={brainSwitch}>
        <PaletteSettingsContext value={settings}>
          <CommandPalette open onOpenChange={() => {}} />
        </PaletteSettingsContext>
      </PaletteBrainSwitchContext>
    </TooltipProvider>,
  );

  const dialog = page.getByRole('dialog', { name: 'Workspace Command Palette' });
  const preparing = dialog.getByText('Preparing search', { exact: true });
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  await userEvent.fill(dialog.getByRole('combobox'), query);
  await expect.element(preparing).toBeVisible();
  expect(response.bodyUsed).toBe(false);
  await act(() => vi.advanceTimersByTimeAsync(RETRY_AFTER_SECONDS * 1000));
  await expect.element(preparing).not.toBeInTheDocument();
  expect(response.bodyUsed).toBe(true);
  expect(dialog.getByText(SEARCH_FAILURE).query()).toBeNull();
  return dialog;
}

test.each([
  { kind: 'file', brainId: 'local', route: '#/coral-note.md' },
  { kind: 'folder', brainId: BRAIN_ID, route: '#/coral-folder/' },
])('opens a listed $kind while content search is preparing', async ({ kind, brainId, route }) => {
  if (brainId === 'local') {
    window.history.replaceState(null, '', '/');
    setBrowserBrainId(null);
  }
  listing = pageListDouble({
    pages: new Set(['coral-note.md']),
    folderPaths: new Set(['coral-folder']),
  });
  const firstReply = Promise.withResolvers<void>();
  onTestFinished(() => firstReply.resolve());
  stubBrainSearch(async () => {
    await firstReply.promise;
    return indexBuilding({ reason: 'index_building', retryAfterSeconds: RETRY_AFTER_SECONDS });
  }, brainId);

  const dialog = await typeInPalette('coral');
  const file = dialog.getByTestId('command-palette-nav-file-coral-note.md');
  const folder = dialog.getByTestId('command-palette-nav-folder-coral-folder');
  await expect.element(file).toBeVisible();
  await expect.element(folder).toBeVisible();
  firstReply.resolve();
  await expect.element(dialog.getByText('Preparing search', { exact: true })).toBeVisible();
  expect(
    dialog.getByText(/^Search matches file names/).query(),
    'the settled file-name hint showed while content search was preparing',
  ).toBeNull();

  const target = kind === 'file' ? file : folder;
  expect(
    target.query(),
    `listed ${kind} disappeared while content search was preparing`,
  ).not.toBeNull();
  await target.click();
  expect(currentRoute()).toBe(route);
});

test('opens a listed non-Markdown file while content search is preparing', async () => {
  window.history.replaceState(null, '', '/');
  setBrowserBrainId(null);
  listing = pageListDouble({ filePaths: new Set(['scans/coral-receipt']) });
  const firstReply = Promise.withResolvers<void>();
  onTestFinished(() => firstReply.resolve());
  stubBrainSearch(async () => {
    await firstReply.promise;
    return indexBuilding({ reason: 'index_building', retryAfterSeconds: RETRY_AFTER_SECONDS });
  }, 'local');

  const dialog = await typeInPalette('coral-receipt');
  const row = dialog.getByRole('option', { name: /coral-receipt/ });
  await expect.element(row).toBeVisible();
  firstReply.resolve();
  await expect.element(dialog.getByText('Preparing search', { exact: true })).toBeVisible();
  expect(row.query(), 'listed non-Markdown file disappeared during preparation').not.toBeNull();
  await expect.element(dialog.getByRole('combobox')).toHaveFocus();
  await expect.element(row).toHaveAttribute('aria-selected', 'true');
  await userEvent.keyboard('{Enter}');
  expect(currentRoute()).toBe('#/__asset__/scans/coral-receipt');
});

test('a refined query keeps its listed path and the preparing notice until an empty answer clears both', async () => {
  listing = pageListDouble({ pages: new Set(['qzxv-note.md', 'qzxv-ledger.md']) });
  const queries: string[] = [];
  const refinedReply = Promise.withResolvers<Response>();
  onTestFinished(() => refinedReply.resolve(Response.json({ items: [] })));
  stubBrainSearch((_call, query) => {
    queries.push(query);
    if (query === 'qzxv-note') return refinedReply.promise;
    return indexBuilding({ reason: 'index_building', retryAfterSeconds: RETRY_AFTER_SECONDS });
  });

  const dialog = await typeInPalette('qzxv');
  const preparing = dialog.getByText('Preparing search', { exact: true });
  const row = dialog.getByTestId('command-palette-nav-file-qzxv-note.md');
  const broadOnlyRow = dialog.getByTestId('command-palette-nav-file-qzxv-ledger.md');
  await expect.element(preparing).toBeVisible();
  await expect.element(row).toBeVisible();
  await expect.element(broadOnlyRow).toBeVisible();

  await userEvent.fill(dialog.getByRole('combobox'), 'qzxv-note');
  await expect.poll(() => queries.includes('qzxv-note')).toBe(true);
  await act(() => Promise.resolve());
  expect(broadOnlyRow.query(), 'the listing kept a path only the earlier query matched').toBeNull();
  expect(preparing.query(), 'the preparing notice left when the query changed').not.toBeNull();
  expect(row.query(), 'the listed path left when the query changed').not.toBeNull();

  refinedReply.resolve(Response.json({ items: [] }));
  await expect.element(dialog.getByText(EMPTY_FOOTER)).toBeVisible();
  expect(preparing.query()).toBeNull();
  expect(row.query()).toBeNull();
});

test('a matching command has no empty footer when file search settles', async () => {
  const dialog = await searchPalette('hidden files');

  await expect.element(dialog.getByRole('option', { name: COMMAND })).toBeVisible();
  expect(dialog.getByText(EMPTY_FOOTER).query()).toBeNull();
});

test('an empty search still shows its footer when nothing matches', async () => {
  const dialog = await searchPalette('qzxvnoresult');

  expect(dialog.getByRole('option').elements()).toHaveLength(0);
  await expect.element(dialog.getByText(EMPTY_FOOTER)).toBeVisible();
});

test('a matching file keeps its row and file-name hint beside a matching command', async () => {
  const dialog = await searchPalette('hidden files', [
    { kind: 'document', path: 'hidden files.md', title: 'hidden files' },
  ]);

  await expect.element(dialog.getByRole('option', { name: COMMAND })).toBeVisible();
  await expect
    .element(dialog.getByRole('group', { name: 'Search' }).getByRole('option'))
    .toBeVisible();
  await expect.element(dialog.getByText(/^Search matches file names/)).toBeVisible();
});

test('a matching brain still has no empty footer', async () => {
  const dialog = await searchPalette('Orchard Manual', [], {
    brains: [{ key: 'orchard-manual', name: 'Orchard Manual', icon: null, switchTo: () => {} }],
  });

  await expect.element(dialog.getByRole('option', { name: 'Orchard Manual' })).toBeVisible();
  expect(dialog.getByText(EMPTY_FOOTER).query()).toBeNull();
});

function ThemeSetting({ query, onCount }: PaletteSettingsProps) {
  const shown = query.includes('theme');
  useEffect(() => onCount(shown ? 1 : 0), [onCount, shown]);
  if (!shown) return null;
  return (
    <CommandGroup heading="Settings">
      <CommandItem value="settings:theme">Theme</CommandItem>
    </CommandGroup>
  );
}

test('a matching setting has no empty footer when file search settles', async () => {
  const dialog = await searchPalette('theme', [], null, ThemeSetting);

  await expect.element(dialog.getByRole('option', { name: 'Theme' })).toBeVisible();
  expect(dialog.getByText(EMPTY_FOOTER).query()).toBeNull();
});

const SettingsChunkThatFails = lazyWithPreload<ComponentType<PaletteSettingsProps>>(() =>
  Promise.reject(
    new TypeError('Failed to fetch dynamically imported module: /assets/palette-settings.js'),
  ),
);

test('a Settings chunk that fails to load leaves file search and commands working', async () => {
  const dialog = await searchPalette('hidden files', [], null, SettingsChunkThatFails);

  await expect.element(dialog.getByRole('option', { name: COMMAND })).toBeVisible();
  expect(dialog.getByRole('group', { name: 'Settings' }).query()).toBeNull();
});

test('turning the tag filter on and off reads no settings, and a typed query then does', async () => {
  vi.stubGlobal('fetch', async () => Response.json({ items: [], skills: [], truncated: false }));
  const engaged: string[] = [];
  function RecordedSettings({ query }: PaletteSettingsProps) {
    useEffect(() => {
      engaged.push(query);
    }, [query]);
    return null;
  }
  renderWithI18n(
    <TooltipProvider>
      <PaletteSettingsContext value={RecordedSettings}>
        <CommandPalette open onOpenChange={() => {}} />
      </PaletteSettingsContext>
    </TooltipProvider>,
  );
  const dialog = page.getByRole('dialog', { name: 'Workspace Command Palette' });
  const tagFilter = dialog.getByTestId('command-palette-filter-tag');

  const tagBadge = dialog.getByTestId('command-palette-badge-tag');

  await tagFilter.click();
  await expect.element(tagBadge).toBeVisible();
  await expect.element(dialog.getByRole('combobox')).toHaveValue('');
  await tagFilter.click();
  await expect.poll(() => tagBadge.query()).toBeNull();
  await userEvent.fill(dialog.getByRole('combobox'), 'theme');

  await expect.poll(() => engaged.at(-1)).toBe('theme');
  expect(engaged.filter((query) => query !== 'theme')).toEqual([]);
});

test('a label match in View leads a keyword-only match in an earlier group', async () => {
  setAdvertisedServerCapabilities({ linkGraph: true });
  const dialog = await searchPalette('show');
  const rows = dialog.getByRole('option').elements();
  const hidden = dialog.getByTestId(HIDDEN_FILES_PALETTE_ROW.testid).element();
  const graph = dialog.getByTestId('command-palette-open-graph').element();
  expect(rows).toContain(hidden);
  expect(rows).toContain(graph);
  expect(rows.indexOf(hidden)).toBeLessThan(rows.indexOf(graph));
});

test('running Show hidden files dispatches its command and returns focus to the file row', async () => {
  vi.stubGlobal('fetch', async () => Response.json({ items: [], skills: [], truncated: false }));
  const ran = vi.fn();
  const unsubscribe = subscribeLocalMenuAction([HIDDEN_FILES_PALETTE_ROW.id], ran);
  function Editor() {
    const [open, setOpen] = useState(false);
    return (
      <TooltipProvider>
        <div role="tree" aria-label="Files">
          <Button type="button" role="treeitem" aria-selected="true" onClick={() => setOpen(true)}>
            notes.md
          </Button>
        </div>
        <CommandPalette open={open} onOpenChange={setOpen} />
      </TooltipProvider>
    );
  }
  try {
    renderWithI18n(<Editor />);
    const row = page.getByRole('treeitem', { name: 'notes.md' });
    await userEvent.click(row);
    await userEvent.fill(page.getByRole('combobox'), HIDDEN_FILES_PALETTE_ROW.query);
    await expect.element(page.getByRole('option', { name: COMMAND })).toBeVisible();
    await userEvent.keyboard('{Enter}');
    await expect.poll(() => ran.mock.calls.length).toBe(1);
    await expect.element(row).toHaveFocus();
  } finally {
    unsubscribe();
  }
});

test('a search index still building at the wait the server names shows the preparing state and polls until the index is ready', async () => {
  const searches = stubBrainSearch((call) =>
    call === 1
      ? indexBuilding({ reason: 'index_building' })
      : Response.json({ items: [{ kind: 'document', path: 'arch.md', title: 'Arch' }] }),
  );
  const dialog = await typeInPalette('arch');
  const preparing = dialog.getByText('Preparing search', { exact: true });
  await expect.element(preparing).toBeVisible();
  expect(dialog.getByText(SEARCH_FAILURE).query()).toBeNull();

  await act(() => vi.advanceTimersByTimeAsync(3000));
  await expect
    .element(dialog.getByRole('group', { name: 'Search' }).getByRole('option', { name: /Arch/ }))
    .toBeVisible();
  expect(searches()).toBe(2);
  await expect.element(preparing).not.toBeInTheDocument();
});

test('a search index still building at every wait it names stops asking at the warming budget and says search is still being prepared', async () => {
  const waitSeconds = 30;
  const searches = stubBrainSearch(() =>
    indexBuilding({ reason: 'index_building', retryAfterSeconds: waitSeconds }),
  );
  const dialog = await typeInPalette('arch');
  const preparing = dialog.getByText('Preparing search', { exact: true });
  await expect.element(preparing).toBeVisible();

  const stillPreparing = dialog.getByText(
    'Search is still being prepared. Try again in a few minutes.',
    { exact: true },
  );
  await expect
    .poll(
      async () => {
        await act(() => vi.advanceTimersByTimeAsync(waitSeconds * 1000));
        return stillPreparing.query() !== null;
      },
      { timeout: 15_000 },
    )
    .toBe(true);
  await expect.element(stillPreparing).toBeVisible();
  await expect.element(preparing).not.toBeInTheDocument();
  expect(dialog.getByText(EMPTY_FOOTER).query()).toBeNull();
  expect(dialog.getByText('No matching commands.', { exact: true }).query()).toBeNull();
  const callsAtLimit = searches();
  expect(callsAtLimit).toBeLessThanOrEqual(
    COMMAND_PALETTE_SEARCH_WARMING_BUDGET_MS / (waitSeconds * 1000) + 1,
  );
  await act(() => vi.advanceTimersByTimeAsync(10_000));
  expect(searches()).toBe(callsAtLimit);
});

function brainDidNotOpenAfterBuilding(call: number): Response {
  return call === 1
    ? Response.json(
        {
          defined: true,
          code: 'DERIVED_INDEX_BUILDING',
          message: 'Project search index is building',
          data: { retryAfterSeconds: 2 },
        },
        { status: 503, headers: { 'Retry-After': '2' } },
      )
    : Response.json(
        {
          defined: true,
          code: 'SERVICE_UNAVAILABLE',
          message: 'The brain did not finish opening.',
        },
        { status: 503 },
      );
}

test('a refusal naming no wait after the index was building stops asking and says search is unavailable, not to try again later', async () => {
  const searches = stubBrainSearch(brainDidNotOpenAfterBuilding);
  const dialog = await typeInPalette('arch');
  const preparing = dialog.getByText('Preparing search', { exact: true });
  await expect.element(preparing).toBeVisible();

  await act(() => vi.advanceTimersByTimeAsync(2_000));
  await expect
    .element(dialog.getByText('Search is unavailable for this brain.', { exact: true }))
    .toBeVisible();
  expect(dialog.getByText('Try again later.', { exact: true }).query()).toBeNull();
  expect(searches()).toBe(2);
  await expect.element(preparing).not.toBeInTheDocument();
  await act(() => vi.advanceTimersByTimeAsync(10_000));
  expect(searches()).toBe(2);
});

test('a refusal naming no wait while the brain failed to open points to Import again and stops asking', async () => {
  setBrainOpenState({
    phase: 'failed',
    failures: [{ file: 'arch.md', mismatch: 'stored-copy' }],
    failureCount: 1,
  });
  onTestFinished(() => setBrainOpenState(BRAIN_OPEN));
  const searches = stubBrainSearch(brainDidNotOpenAfterBuilding);
  const dialog = await typeInPalette('arch');
  await expect.element(dialog.getByText('Preparing search', { exact: true })).toBeVisible();

  await act(() => vi.advanceTimersByTimeAsync(2_000));
  await expect
    .element(
      dialog.getByText(
        'Search is unavailable because this brain did not finish opening. Use Import again in the editor to open it.',
        { exact: true },
      ),
    )
    .toBeVisible();
  expect(dialog.getByText('Try again later.', { exact: true }).query()).toBeNull();
  expect(searches()).toBe(2);
  await act(() => vi.advanceTimersByTimeAsync(10_000));
  expect(searches()).toBe(2);
});

test('a bare 503 from the relay while the index builds keeps polling and reaches results', async () => {
  const searches = stubBrainSearch((call) => {
    if (call === 1) return indexBuilding({ reason: 'index_building', retryAfterSeconds: 2 });
    if (call === 2) return new Response(null, { status: 503 });
    return Response.json({ items: [{ kind: 'document', path: 'arch.md', title: 'Arch' }] });
  });
  const dialog = await typeInPalette('arch');
  const preparing = dialog.getByText('Preparing search', { exact: true });
  await expect.element(preparing).toBeVisible();

  const result = dialog
    .getByRole('group', { name: 'Search' })
    .getByRole('option', { name: /Arch/ });
  const tryAgainLater = dialog.getByText('Try again later.', { exact: true });
  let showedTryAgainLater = false;
  await expect
    .poll(
      async () => {
        await act(() => vi.advanceTimersByTimeAsync(500));
        showedTryAgainLater ||= tryAgainLater.query() !== null;
        return result.query() !== null;
      },
      { timeout: 10_000 },
    )
    .toBe(true);
  expect(showedTryAgainLater).toBe(false);
  expect(searches()).toBe(3);
  await expect.element(preparing).not.toBeInTheDocument();
});

test('a search answer without an items list shows "Try again later.", not an empty result', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  onTestFinished(() => warn.mockRestore());
  stubBrainSearch(() => Response.json({}));
  const dialog = await typeInPalette('qzxv');

  await expect.element(dialog.getByText('Try again later.', { exact: true })).toBeVisible();
  expect(dialog.getByText(EMPTY_FOOTER).query()).toBeNull();
  expect(dialog.getByText('No matching commands.', { exact: true }).query()).toBeNull();
});
