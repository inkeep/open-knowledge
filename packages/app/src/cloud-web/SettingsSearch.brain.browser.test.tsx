import { screen, within } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, beforeEach, expect, onTestFinished, test } from 'vitest';
import { commands, page, userEvent } from 'vitest/browser';
import type { SettingsApiFake } from '@/lib/data/settings-api.test-helper';
import { cleanupCloudWeb, renderCloudWebAt } from './cloud-web-shell.test-helper';
import {
  ACME,
  EVERY_VOWEL,
  HANDBOOK_ID,
  handbook,
  misplacedHits,
  pageNamed,
  resultsSettled,
  searchField,
  searchFor,
  shownPages,
  sidebar,
  sidebarLink,
} from './settings-search.test-helper';

let stylesheet: HTMLStyleElement;

beforeAll(async () => {
  stylesheet = document.createElement('style');
  stylesheet.textContent = await commands.buildAppStylesheet();
  document.head.append(stylesheet);
});

afterAll(() => stylesheet.remove());

beforeEach(async () => {
  const { innerWidth, innerHeight } = window;
  onTestFinished(() => page.viewport(innerWidth, innerHeight));
  await page.viewport(1280, 800);
});

afterEach(cleanupCloudWeb);

async function openBrainSettings(
  role: 'owner' | 'editor',
  prepare?: (fake: SettingsApiFake) => void,
) {
  const shell = renderCloudWebAt(
    '/acme/handbook/?settings=general',
    { workspaces: [ACME], brains: [handbook(role)] },
    undefined,
    prepare,
  );
  await shell.shownAt('/acme/handbook/');
  await screen.findByRole('heading', { name: 'General' });
  return shell;
}

test('an owner searching for delete finds Delete brain on its page, without a section title over it', async () => {
  await openBrainSettings('owner');

  await searchFor('delete');

  const pane = await resultsSettled();
  expect(shownPages(pane)).toEqual(['Brain › General', 'Brain › Trash']);
  const general = pageNamed(pane, 'Brain › General');
  expect(within(general).getByRole('button', { name: 'Delete brain' })).toBeVisible();
  const title = within(general).getByRole('heading', { name: 'Danger zone' });
  expect(title.getBoundingClientRect().width).toBeLessThanOrEqual(1);
});

test('an editor searching for delete finds no Delete brain, since the page does not show them that row', async () => {
  await openBrainSettings('editor');

  await searchFor('delete');

  const pane = await resultsSettled();
  expect(shownPages(pane)).toEqual(['Brain › Trash']);
  expect(within(pane).queryByRole('button', { name: 'Delete brain' })).toBeNull();

  await searchFor('delete brain');

  const narrowed = await resultsSettled();
  expect(within(narrowed).getByText('No settings match "delete brain"')).toBeVisible();
});

test('Workspace access shows as a choice for an owner and as read-only text for an editor', async () => {
  await openBrainSettings('owner');
  await searchFor('access');
  const owner = pageNamed(await resultsSettled(), 'Brain › People and access');
  expect(within(owner).getByRole('combobox', { name: 'Workspace access' })).toBeVisible();
  cleanupCloudWeb();

  await openBrainSettings('editor');
  await searchFor('access');
  const editor = pageNamed(await resultsSettled(), 'Brain › People and access');
  expect(within(editor).getByRole('group', { name: 'Workspace access' })).toMatchTextContent(
    /Everyone in Acme/,
  );
  expect(within(editor).queryByRole('combobox', { name: 'Workspace access' })).toBeNull();
});

test('searching the old name, general access, still finds Workspace access', async () => {
  await openBrainSettings('owner');

  await searchFor('general access');

  const people = pageNamed(await resultsSettled(), 'Brain › People and access');
  expect(within(people).getByRole('combobox', { name: 'Workspace access' })).toBeVisible();
});

test('with a query nothing matches, no setting of any brain page is drawn: every row is reached through a search entry', async () => {
  await openBrainSettings('owner');

  await searchFor('qqzz');

  const pane = await resultsSettled();
  const pages = [...pane.querySelectorAll<HTMLElement>('[data-slot="settings-search-page"]')];
  expect(pages.length).toBeGreaterThanOrEqual(5);
  for (const block of pages) expect(block.textContent).toBe('');
  expect(within(pane).getByText('No settings match "qqzz"')).toBeVisible();
});

test('a link inside the results opens its page and ends the search', async () => {
  const { shownAt } = await openBrainSettings('owner');
  await searchFor('workspace capacity');
  const pane = await resultsSettled();

  await userEvent.click(within(pane).getByRole('link', { name: 'View storage' }));

  await shownAt('/acme/~/settings/storage');
  expect(await screen.findByRole('heading', { level: 1, name: 'Storage' })).toBeVisible();
  expect(await searchField()).toHaveValue('');
  expect(document.querySelector('[data-slot="settings-search-results"]')).toBeNull();
});

test('a page whose read fails shows its error and Try again in the results, not "No settings match", and the sidebar does not dim it as searched', async () => {
  const shell = renderCloudWebAt(
    '/acme/handbook/?settings=general',
    { workspaces: [ACME], brains: [handbook('owner')] },
    undefined,
    (fake) => {
      fake.failEvery('brains.trash.list', { status: 500 });
    },
  );
  await shell.shownAt('/acme/handbook/');
  await screen.findByRole('heading', { name: 'General' });

  await searchFor('deleted items');

  const pane = await resultsSettled();
  const trash = pageNamed(pane, 'Brain › Trash');
  expect(within(trash).getByRole('button', { name: 'Try again' })).toBeVisible();
  expect(within(pane).queryByText(/No settings match/)).toBeNull();
  const unsearched = getComputedStyle(sidebarLink('Trash')).color;
  expect(unsearched).not.toBe(getComputedStyle(sidebarLink('Published pages')).color);
});

test('a People page that cannot read who can open the brain shows the reload message in the results, not "No settings match"', async () => {
  await openBrainSettings('owner', (fake) => {
    fake.replaceEveryAnswer('brains.audience.get', {
      brainId: HANDBOOK_ID,
      workspaceId: ACME.workspaceId,
      audience: 'organization',
      etag: '"audience-1"',
      inheritedMembers: [],
    });
  });

  await searchFor('general access');

  const pane = await resultsSettled();
  const people = pageNamed(pane, 'Brain › People and access');
  expect(within(people).getByRole('alert').textContent).toBe(
    "This version of OpenKnowledge can't read who can open this brain. Reload the page to get the latest version.",
  );
  expect(within(pane).queryByText(/No settings match/)).toBeNull();
});

test('the match counts in the sidebar add up to the settings found', async () => {
  await openBrainSettings('owner');

  await searchFor('delete');

  const pane = await resultsSettled();
  const counts = [...sidebar().querySelectorAll('li span[aria-hidden="true"]')]
    .map((count) => Number(count.textContent))
    .filter((count) => count > 0);
  const total = counts.reduce((sum, count) => sum + count, 0);
  expect(within(pane).getByRole('status')).toHaveTextContent(`${total} settings found`);
});

test('a brain search finds only brain settings, each on the page its search entry declares', async () => {
  await openBrainSettings('owner');

  const { pages, misplaced } = await misplacedHits(EVERY_VOWEL);

  expect(misplaced).toEqual([]);
  expect(new Set([...pages].map((page) => page.split('/')[0]))).toEqual(new Set(['project']));
});

test('a workspace list that fails during a brain search shows once in the results, under one Search results heading', async () => {
  const shell = renderCloudWebAt(
    '/acme/handbook/?settings=general',
    { workspaces: [ACME], brains: [handbook('owner')] },
    undefined,
    (fake) => {
      fake.failEvery('workspaces.list', { status: 500 });
    },
  );
  await shell.shownAt('/acme/handbook/');

  await searchFor('theme');

  const pane = await resultsSettled();
  expect(await within(pane).findAllByText("This section couldn't be loaded.")).toHaveLength(1);
  expect(screen.getAllByRole('heading', { name: 'Search results' })).toHaveLength(1);
  expect(within(pane).queryByText(/No settings match/)).toBeNull();
});
