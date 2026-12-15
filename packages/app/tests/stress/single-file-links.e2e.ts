import { readdirSync } from 'node:fs';
import { test as base, expect, type Locator, type Page } from '@playwright/test';
import { acpCatalogBody, waitForActiveProviderSynced } from './_helpers';
import { type SingleFileSession, withSingleFileSession } from './_helpers/single-file-session.ts';

const NOTE = 'trip-notes';
const BROWSER_NOTE = "This link won't open in the browser.";

interface LinkToAnotherFile {
  readonly written: string;
  readonly inNote: (editor: Locator) => Locator;
  readonly popover: string;
}

const markdownLink = (href: string, popover: string): LinkToAnotherFile => ({
  written: `[${href}](${href})`,
  inNote: (editor) => editor.getByRole('link', { name: `Link: ${href}`, exact: true }),
  popover,
});

const LINKS_TO_OTHER_FILES: readonly LinkToAnotherFile[] = [
  markdownLink('packing-list.md', 'Page link: packing-list'),
  markdownLink('days/day-one.md', 'Page link: days/day-one'),
  markdownLink('../budget.md', 'Page link: ../budget.md'),
  markdownLink('photo.jpg', 'Asset reference: photo.jpg'),
  {
    written: '[[itinerary.pdf]]',
    inNote: (editor) => editor.getByRole('button', { name: 'Wiki link: itinerary.pdf' }),
    popover: 'Asset: itinerary.pdf',
  },
];

const test = base.extend<{ session: SingleFileSession }>({
  // biome-ignore lint/correctness/noEmptyPattern: Playwright requires an object-destructuring pattern; this fixture has no dependencies.
  session: async ({}, use) => {
    await withSingleFileSession(
      {
        label: 'sf-links',
        note: `notes/${NOTE}.md`,
        files: {
          [`notes/${NOTE}.md`]: [
            [
              '---',
              `packing: 'see [Packing](packing-list.md)'`,
              `top: 'see [Top](#trip-notes)'`,
              `outside: 'see [Outside](file:///tmp/outside.pdf)'`,
              '---',
            ].join('\n'),
            '# Trip notes',
            ...LINKS_TO_OTHER_FILES.map((link) => link.written),
          ].join('\n\n'),
          'notes/packing-list.md': '# Packing list\n',
          'notes/days/day-one.md': '# Day one\n',
          'budget.md': '# Budget\n',
          'notes/photo.jpg': 'not-a-real-jpg',
          'notes/itinerary.pdf': 'not-a-real-pdf',
        },
      },
      use,
    );
  },
  baseURL: async ({ session }, use) => {
    await use(session.baseURL);
  },
});

test.beforeEach(async ({ page }) => {
  await page.route('**/v1/local/agents/catalog', (route) =>
    route.fulfill({ json: acpCatalogBody([]) }),
  );
});

async function openNote(page: Page): Promise<Locator> {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(`/#/${NOTE}.md`);
  await waitForActiveProviderSynced(page, { timeout: 60_000 });
  const editor = page.locator('.ProseMirror:not(.composer-prosemirror)').first();
  await expect(editor.getByRole('heading', { name: 'Trip notes' })).toBeVisible();
  return editor;
}

async function noPopoverOpen(page: Page): Promise<void> {
  await page.mouse.move(1, 1);
  await expect(page.locator('[data-ok-prop-panel]')).toHaveCount(0);
}

function folderListing(folder: string): string[] {
  return readdirSync(folder, { recursive: true, encoding: 'utf-8' }).sort();
}

test.describe('links to other files in a browser single-file session', () => {
  test('each shows the file-link popover with the browser note, and the side panel has no Comments tab', async ({
    page,
  }) => {
    const editor = await openNote(page);

    for (const link of LINKS_TO_OTHER_FILES) {
      await noPopoverOpen(page);
      await link.inNote(editor).hover();
      const popover = page.getByRole('dialog', { name: link.popover, exact: true });
      await expect(popover).toBeVisible();
      await expect(popover).toHaveAccessibleDescription(BROWSER_NOTE);
      await expect(popover.getByRole('button', { name: 'Copy link' })).toBeVisible();
      await expect(popover.getByRole('button', { name: 'Create page' })).toHaveCount(0);
      await expect(popover).not.toContainText('Page not found');
    }

    await noPopoverOpen(page);
    await page.locator('header[data-editor-header] [data-doc-panel-toggle]').click();
    const sidePanel = page.locator('#doc-panel');
    await expect(sidePanel.getByRole('heading', { name: 'Outline' })).toBeVisible();
    await expect(sidePanel.getByRole('tab', { name: 'Comments' })).toHaveCount(0);
  });

  test('a property shows a link to another file as text, and links to its own page', async ({
    page,
  }) => {
    await openNote(page);
    const noteAddress = page.url();
    const values = page.getByTestId('property-inline-links');
    for (const label of ['Packing', 'Outside']) {
      const value = values.filter({ hasText: `see ${label}` });
      await expect(value).toContainText(BROWSER_NOTE);
      await expect(value.getByRole('link')).toHaveCount(0);
    }
    await values.getByRole('link', { name: 'Top', exact: true }).click();
    await expect(page).toHaveURL(`${noteAddress}#trip-notes`);
  });

  test('clicking each, or the name in its popover, leaves the page where it is and the folder as it was', async ({
    page,
    context,
    session,
  }) => {
    const editor = await openNote(page);
    const noteAddress = page.url();
    const listingBefore = folderListing(session.folder);

    const pagesOpened: Page[] = [];
    context.on('page', (opened) => pagesOpened.push(opened));
    await page.evaluate(() => {
      window.open('about:blank', '_blank');
    });
    await expect.poll(() => pagesOpened.length).toBe(1);
    await pagesOpened[0]?.close();
    const pagesOpenedBeforeClicks = pagesOpened.length;

    for (const link of LINKS_TO_OTHER_FILES) {
      await noPopoverOpen(page);
      await expect(page).toHaveURL(noteAddress);
      await link.inNote(editor).click();
      await expect(page).toHaveURL(noteAddress);
      const popover = page.getByRole('dialog', { name: link.popover, exact: true });
      await expect(popover).toBeVisible();
      await popover.locator('[data-slot$="-prop-panel-text"]').click();
      await expect(page).toHaveURL(noteAddress);
    }

    await noPopoverOpen(page);
    await expect(page).toHaveURL(noteAddress);
    await expect(editor.getByRole('heading', { name: 'Trip notes' })).toBeVisible();
    expect(pagesOpened.slice(pagesOpenedBeforeClicks)).toEqual([]);
    expect(context.pages()).toEqual([page]);
    expect(folderListing(session.folder)).toEqual(listingBefore);
  });
});
