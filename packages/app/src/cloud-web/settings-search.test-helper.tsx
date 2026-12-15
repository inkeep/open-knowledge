import type { QueryFilters } from '@tanstack/react-query';
import { screen, waitFor, within } from '@testing-library/react';
import { expect } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { queryClient } from '@/lib/data/query-client';
import type {
  SettingsApiBrainSeed,
  SettingsApiWorkspaceSeed,
} from '@/lib/data/settings-api.test-helper';
import { settingsSearchPageKey } from '@/settings/search/settings-search';
import {
  SETTINGS_SEARCH_ENTRY_IDS,
  settingsSearchEntryPage,
} from '@/settings/search/settings-search-pages';
import type { SettingsLayer } from './settings-sections';

export const ACME: SettingsApiWorkspaceSeed = {
  workspaceId: 'ws_acme',
  name: 'Acme',
  alias: 'acme',
  role: 'owner',
  kind: 'team',
};

export const GLOBEX: SettingsApiWorkspaceSeed = {
  workspaceId: 'ws_globex',
  name: 'Globex',
  alias: 'globex',
  role: 'owner',
  kind: 'team',
};

export const HANDBOOK_ID = '5c2e9b7a-1d4f-4a8e-b3c6-7f0a2d9e1b4c';

export function handbook(role: 'owner' | 'editor'): SettingsApiBrainSeed {
  return {
    brainId: HANDBOOK_ID,
    workspaceId: ACME.workspaceId,
    name: 'Handbook',
    alias: 'handbook',
    role,
  };
}

export function searchField(): Promise<HTMLElement> {
  return screen.findByRole('searchbox', { name: 'Search settings' });
}

export async function searchFor(query: string): Promise<void> {
  if (screen.queryByRole('searchbox', { name: 'Search settings' }) === null) {
    const toggle = screen.queryByRole('button', { name: 'Search settings' });
    if (toggle !== null) await userEvent.click(toggle);
  }
  const field = await searchField();
  await userEvent.clear(field);
  await userEvent.type(field, query);
}

export function resultsPane(): HTMLElement {
  const pane = document.querySelector<HTMLElement>('[data-slot="settings-search-results"]');
  if (pane === null) throw new Error('The search results pane is not shown.');
  return pane;
}

export async function resultsSettled(): Promise<HTMLElement> {
  const pane = await waitFor(resultsPane);
  await waitFor(() =>
    expect(pane.querySelector('[data-slot^="settings-search-page"][aria-busy="true"]')).toBeNull(),
  );
  return pane;
}

export function shownPages(pane: HTMLElement): string[] {
  return [...pane.querySelectorAll<HTMLElement>('[data-slot="settings-search-page"]')]
    .filter((page) => !page.hidden)
    .map((page) => page.querySelector('p')?.textContent ?? '');
}

export function pageNamed(pane: HTMLElement, trail: string): HTMLElement {
  const found = [...pane.querySelectorAll<HTMLElement>('[data-slot="settings-search-page"]')].find(
    (page) => !page.hidden && page.querySelector('p')?.textContent === trail,
  );
  if (found === undefined) throw new Error(`No search result page is labelled ${trail}.`);
  return found;
}

export function highlighted(scope: HTMLElement): string[] {
  return [...scope.querySelectorAll('[data-slot="settings-search-match"]')].map(
    (mark) => mark.textContent ?? '',
  );
}

export function sidebar(): HTMLElement {
  const nav =
    document.querySelector<HTMLElement>('[data-slot="brain-settings-sidebar"]') ??
    document.querySelector<HTMLElement>('[data-slot="shell-sidebar"]');
  if (nav === null) throw new Error('The shell sidebar is not shown.');
  return nav;
}

export function sidebarLink(name: string | RegExp): HTMLElement {
  return within(sidebar()).getByRole('link', { name });
}

export const EVERY_VOWEL = ['a', 'e', 'i', 'o', 'u'] as const;

async function routedHits(
  query: string,
  loadingInThisFixture: readonly string[],
): Promise<readonly { readonly page: string; readonly entry: string }[]> {
  await searchFor(query);
  const pane = await waitFor(resultsPane);
  await waitFor(() =>
    expect(
      [...pane.querySelectorAll<HTMLElement>('[data-settings-page][aria-busy="true"]')]
        .map((block) => block.dataset.settingsPage)
        .filter((page) => page === undefined || !loadingInThisFixture.includes(page)),
    ).toEqual([]),
  );
  return [...pane.querySelectorAll<HTMLElement>('[data-settings-page]')].flatMap((block) =>
    (block.dataset.settingsEntries ?? '')
      .split(' ')
      .filter(Boolean)
      .map((entry) => ({ page: block.dataset.settingsPage ?? '', entry })),
  );
}

export async function misplacedHits(
  queries: readonly string[],
  loadingInThisFixture: readonly string[] = [],
): Promise<{
  readonly pages: ReadonlySet<string>;
  readonly misplaced: readonly string[];
}> {
  const pages = new Set<string>();
  const misplaced: string[] = [];
  for (const query of queries) {
    for (const { page, entry: hit } of await routedHits(query, loadingInThisFixture)) {
      pages.add(page);
      const entry = SETTINGS_SEARCH_ENTRY_IDS.find((id) => id === hit);
      if (entry === undefined || settingsSearchPageKey(settingsSearchEntryPage(entry)) !== page)
        misplaced.push(`${hit} on ${page}`);
    }
  }
  return { pages, misplaced };
}

async function routedPages(
  query: string,
  loadingInThisFixture: readonly string[],
): Promise<{ readonly found: ReadonlySet<string>; readonly failed: ReadonlySet<string> }> {
  await routedHits(query, loadingInThisFixture);
  const pane = resultsPane();
  const blocks = [...pane.querySelectorAll<HTMLElement>('[data-settings-page]')];
  return {
    found: new Set(
      blocks.flatMap((block) => (block.dataset.settingsEntries ?? '').split(' ').filter(Boolean)),
    ),
    failed: new Set(
      blocks
        .filter((block) => block.querySelector('[data-slot="shell-load-error"]') !== null)
        .map((block) => block.dataset.settingsPage ?? ''),
    ),
  };
}

function paletteEntries(palette: Element): ReadonlySet<string> {
  return new Set(
    [...palette.querySelectorAll('[cmdk-item][data-value^="settings:"]')].map(
      (item) => item.getAttribute('data-value')?.split(':')[2] ?? '',
    ),
  );
}

async function offeredByPalette(
  query: string,
  paletteReadFilter: Omit<QueryFilters, 'fetchStatus'> | undefined,
): Promise<ReadonlySet<string>> {
  await page
    .getByRole('banner')
    .getByRole('button', { name: /^Search(\s|$)/ })
    .click();
  const palette = page.getByRole('dialog', { name: 'Workspace Command Palette' });
  await palette.getByRole('combobox').fill(query);
  await expect.element(palette.getByRole('group', { name: 'Settings' })).toBeVisible();
  await expect.poll(() => queryClient.isFetching(paletteReadFilter)).toBe(0);
  await expect.poll(() => paletteEntries(palette.element()).size).toBeGreaterThan(0);
  const entries = paletteEntries(palette.element());
  await userEvent.keyboard('{Escape}');
  await expect.element(palette).not.toBeInTheDocument();
  return entries;
}

export async function paletteAndSearchDifferences({
  queries,
  searches,
  offeredWhateverThePageState,
  loadingInThisFixture = [],
  paletteReadFilter,
}: {
  readonly queries: readonly string[];
  readonly searches: readonly {
    readonly layers: readonly SettingsLayer[];
    readonly open: () => Promise<void>;
  }[];
  readonly offeredWhateverThePageState: ReadonlySet<string>;
  readonly loadingInThisFixture?: readonly string[];
  readonly paletteReadFilter?: Omit<QueryFilters, 'fetchStatus'>;
}): Promise<readonly string[]> {
  await expect
    .element(page.getByRole('banner').getByRole('button', { name: /^Search(\s|$)/ }))
    .toBeEnabled();
  await expect.poll(() => queryClient.isFetching(paletteReadFilter)).toBe(0);
  const [first] = queries;
  if (first !== undefined) await offeredByPalette(first, paletteReadFilter);
  const offered = new Map<string, ReadonlySet<string>>();
  for (const query of queries) offered.set(query, await offeredByPalette(query, paletteReadFilter));
  const differences: string[] = [];
  const searchedLayers = new Set(searches.flatMap(({ layers }) => layers));
  for (const [query, entries] of offered)
    for (const entry of entries) {
      const known = SETTINGS_SEARCH_ENTRY_IDS.find((id) => id === entry);
      if (known === undefined || !searchedLayers.has(settingsSearchEntryPage(known).layer))
        differences.push(`${query}: offered, in no search: ${entry}`);
    }
  for (const { layers, open } of searches) {
    await open();
    for (const query of queries) {
      const { found, failed } = await routedPages(query, loadingInThisFixture);
      const compared = (entry: string) => {
        const known = SETTINGS_SEARCH_ENTRY_IDS.find((id) => id === entry);
        if (known === undefined) return true;
        const section = settingsSearchEntryPage(known);
        const page = settingsSearchPageKey(section);
        return (
          layers.includes(section.layer) &&
          !loadingInThisFixture.includes(page) &&
          !failed.has(page)
        );
      };
      const listed = offered.get(query) ?? new Set();
      for (const entry of listed)
        if (compared(entry) && !found.has(entry) && !offeredWhateverThePageState.has(entry))
          differences.push(`${query}: offered, not on its page: ${entry}`);
      for (const entry of found)
        if (compared(entry) && !listed.has(entry))
          differences.push(`${query}: on its page, not offered: ${entry}`);
    }
  }
  return differences;
}
