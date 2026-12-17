import type { Locator, Page } from '@playwright/test';
import {
  type ApiHelpers,
  clickEmptyTreeArea,
  expect,
  settleFrames,
  test,
  waitForActiveEditor,
} from './_helpers';

const CHILD_COUNT = 60;

function uniqueStamp(): string {
  return `${Date.now().toString(36)}${Math.floor(Math.random() * 1e8).toString(36)}`;
}

const sidebar = (page: Page) => page.locator('[data-slot="sidebar-container"]');

const pinnedHeader = (page: Page) => sidebar(page).locator('[data-file-tree-sticky-row="true"]');

test('clicking a pinned folder header collapses the folder', async ({ page, api }) => {
  const folder = `sticky-collapse-${uniqueStamp()}`;

  await api.seedDocs(
    Array.from({ length: CHILD_COUNT }, (_, index) => ({
      name: `${folder}/child-${String(index).padStart(3, '0')}`,
      markdown: `# child ${index}\n`,
    })),
  );

  await page.goto(`/#/${folder}/`);
  await page.waitForLoadState('domcontentloaded');

  const folderRow = sidebar(page).getByRole('treeitem', { name: folder, exact: true });
  await expect(folderRow).toBeVisible({ timeout: 30_000 });

  if ((await folderRow.getAttribute('aria-expanded')) !== 'true') {
    await folderRow.focus();
    await folderRow.press('ArrowRight');
  }
  await expect(folderRow).toHaveAttribute('aria-expanded', 'true');

  await expect(async () => {
    await sidebar(page).hover();
    await page.mouse.wheel(0, 400);
    await expect(pinnedHeader(page)).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout: 30_000 });

  await pinnedHeader(page).click({ scroll: 'none' });

  await expect(folderRow).toHaveAttribute('aria-expanded', 'false');
  await expect(pinnedHeader(page)).toHaveCount(0);
});

const ACTIVE_FOLDER = 'Atlas';
const ACTIVE_DOCUMENT = 'Atlas/Page-000';
const OUTSIDE_DOCUMENT = 'Overview';

async function expectActiveDocument(page: Page, documentPath: string, heading: string) {
  await expect(page).toHaveURL((url) => url.hash === `#/${documentPath}.md`);
  await waitForActiveEditor(page, documentPath);
  await expect(
    page.locator('.tiptap-editor .ProseMirror:visible').getByRole('heading', { name: heading }),
  ).toBeVisible();
}

async function openOverviewWithFolderExpanded(
  page: Page,
  api: ApiHelpers,
  childCount: number,
  extraDocs: { name: string; markdown: string }[] = [],
) {
  await api.seedDocs([
    { name: OUTSIDE_DOCUMENT, markdown: '# Overview\n\nSynthetic index.\n' },
    ...extraDocs,
    ...Array.from({ length: childCount }, (_, index) => {
      const name = `Page-${String(index).padStart(3, '0')}`;
      return {
        name: `${ACTIVE_FOLDER}/${name}`,
        markdown: `# ${name}\n\nSynthetic field notes.\n`,
      };
    }),
    ...Array.from({ length: childCount }, (_, index) => ({
      name: `Reference-${String(index).padStart(3, '0')}`,
      markdown: '# Reference\n',
    })),
  ]);

  await page.goto(`/#/${OUTSIDE_DOCUMENT}.md`);
  await expectActiveDocument(page, OUTSIDE_DOCUMENT, 'Overview');

  const folderRow = sidebar(page).getByRole('treeitem', { name: ACTIVE_FOLDER, exact: true });
  const caret = folderRow.locator('[data-item-section="icon"]');
  const childRow = sidebar(page).getByRole('treeitem', { name: 'Page-000.md', exact: true });
  await expect(folderRow).toBeVisible();
  if ((await folderRow.getAttribute('aria-expanded')) !== 'true') {
    await caret.click();
  }
  await expect(folderRow).toHaveAttribute('aria-expanded', 'true');
  await expect(childRow).toBeVisible();

  return { folderRow, caret, childRow };
}

async function openFolderChild(page: Page, api: ApiHelpers, childCount: number) {
  const rows = await openOverviewWithFolderExpanded(page, api, childCount);
  await rows.childRow.click();
  await expectActiveDocument(page, ACTIVE_DOCUMENT, 'Page-000');
  return rows;
}

async function scrollUntilFolderPins(page: Page, folderRow: Locator) {
  const scroll = sidebar(page).locator('[data-file-tree-virtualized-scroll]');
  const tree = sidebar(page).locator('[data-file-tree-virtualized-root]');
  const pinned = sidebar(page).locator(
    `[data-file-tree-sticky-row="true"][data-file-tree-sticky-path="${ACTIVE_FOLDER}/"]`,
  );

  await scroll.hover();
  await page.mouse.wheel(0, 450);
  await expect(pinned).toBeInViewport();
  await expect(tree).not.toHaveAttribute('data-is-scrolling', '');
  await expect(folderRow).not.toBeInViewport();
  return pinned;
}

async function expectFolderCollapsedByPinnedClick(page: Page, folderRow: Locator, pinned: Locator) {
  await expect.soft(folderRow).toHaveAttribute('aria-expanded', 'false');
  await expect.soft(pinned).toHaveCount(0);
  await settleFrames(page);
  await expect.soft(folderRow).toHaveAttribute('aria-expanded', 'false');
  await expect.soft(folderRow).toBeInViewport();
}

test('clicking a pinned folder header keeps its open document active and its folder collapsed', async ({
  page,
  api,
}) => {
  const { folderRow, childRow } = await openFolderChild(page, api, CHILD_COUNT);
  const pinned = await scrollUntilFolderPins(page, folderRow);
  await pinned.click({ scroll: 'none' });
  await settleFrames(page);

  await expect(folderRow).toHaveAttribute('aria-expanded', 'false');
  await expect(folderRow).toBeInViewport();
  await expect(pinned).toHaveCount(0);
  await expect(childRow).toHaveCount(0);
  await expectActiveDocument(page, ACTIVE_DOCUMENT, 'Page-000');
  await expect(folderRow).toBeFocused();
  await expect(folderRow).not.toHaveAttribute('aria-selected', 'true');
});

async function foldOpenFolderFromPinnedHeader(page: Page, api: ApiHelpers) {
  const rows = await openFolderChild(page, api, CHILD_COUNT);
  const pinned = await scrollUntilFolderPins(page, rows.folderRow);
  await pinned.click({ scroll: 'none' });
  await expect(rows.folderRow).toHaveAttribute('aria-expanded', 'false');
  await expect(rows.childRow).toHaveCount(0);
  await expect(rows.folderRow).toBeFocused();
  await expectActiveDocument(page, ACTIVE_DOCUMENT, 'Page-000');
  return rows;
}

test('Delete after folding a folder from its pinned header targets the focused row', async ({
  page,
  api,
}) => {
  await foldOpenFolderFromPinnedHeader(page, api);
  const outsideRow = sidebar(page).getByRole('treeitem', {
    name: `${OUTSIDE_DOCUMENT}.md`,
    exact: true,
  });

  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await expect(outsideRow).toBeFocused();
  await page.keyboard.press('Delete');
  const dialog = page.getByRole('alertdialog');
  await expect(dialog).toBeVisible();
  const title = await dialog.getByRole('heading').innerText();
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(dialog).toBeHidden();

  expect(title).toBe(`Move ${OUTSIDE_DOCUMENT}.md to the Trash`);
});

test('Delete after folding the open folder from its pinned header targets the focused row', async ({
  page,
  api,
}) => {
  const expanded = await openOverviewWithFolderExpanded(page, api, CHILD_COUNT);
  const folderRow = expanded.folderRow.and(
    sidebar(page).locator(':not([data-item-parked="true"])'),
  );
  const outsideRow = sidebar(page).getByRole('treeitem', {
    name: `${OUTSIDE_DOCUMENT}.md`,
    exact: true,
  });

  await page.goto(`/#/${ACTIVE_FOLDER}/`);
  await expect(page).toHaveURL((url) => url.hash === `#/${ACTIVE_FOLDER}/`);
  await expect(folderRow).toHaveAttribute('aria-selected', 'true');
  if ((await folderRow.getAttribute('aria-expanded')) !== 'true') {
    await expanded.caret.click();
  }
  await expect(folderRow).toHaveAttribute('aria-expanded', 'true');

  const pinned = await scrollUntilFolderPins(page, folderRow);
  await pinned.click({ scroll: 'none' });
  await expectFolderCollapsedByPinnedClick(page, folderRow, pinned);
  await expect(page).toHaveURL((url) => url.hash === `#/${ACTIVE_FOLDER}/`);

  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await expect(outsideRow).toBeFocused();
  await page.keyboard.press('Delete');
  const dialog = page.getByRole('alertdialog');
  await expect(dialog).toBeVisible();
  const title = await dialog.getByRole('heading').innerText();
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(dialog).toBeHidden();

  expect(title).toBe(`Move ${OUTSIDE_DOCUMENT}.md to the Trash`);
});

async function deleteDialogTitle(page: Page) {
  await page.keyboard.press('Delete');
  const dialog = page.getByRole('alertdialog');
  await expect(dialog).toBeVisible();
  const title = await dialog.getByRole('heading').innerText();
  await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(dialog).toBeHidden();
  return title;
}

async function foldOpenFolderFromCaret(page: Page, api: ApiHelpers) {
  const rows = await openFolderChild(page, api, 1);
  await rows.caret.click();
  await expect(rows.folderRow).toHaveAttribute('aria-expanded', 'false');
  await expect(rows.childRow).toHaveCount(0);
  await expect(rows.folderRow).toBeFocused();
  await expectActiveDocument(page, ACTIVE_DOCUMENT, 'Page-000');
  return rows;
}

test('Delete after folding the open document with its folder caret targets the focused row', async ({
  page,
  api,
}) => {
  await foldOpenFolderFromCaret(page, api);
  const outsideRow = sidebar(page).getByRole('treeitem', {
    name: `${OUTSIDE_DOCUMENT}.md`,
    exact: true,
  });

  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('ArrowDown');
  await expect(outsideRow).toBeFocused();

  expect(await deleteDialogTitle(page)).toBe(`Move ${OUTSIDE_DOCUMENT}.md to the Trash`);
});

test('Ctrl-click after folding the open document with its folder caret leaves it out of Delete', async ({
  page,
  api,
}) => {
  await foldOpenFolderFromCaret(page, api);
  const outsideRow = sidebar(page).getByRole('treeitem', {
    name: `${OUTSIDE_DOCUMENT}.md`,
    exact: true,
  });

  await outsideRow.click({ modifiers: ['ControlOrMeta'] });
  await expect(outsideRow).toHaveAttribute('aria-selected', 'true');
  await expect(sidebar(page).getByRole('treeitem', { selected: true })).toHaveCount(1);
  await expect(outsideRow).toBeFocused();

  expect(await deleteDialogTitle(page)).toBe(`Move ${OUTSIDE_DOCUMENT}.md to the Trash`);
});

test('folding a pinned folder header keeps the brain root chosen for New file', async ({
  page,
  api,
}) => {
  const notesDocument = 'Notes/Draft';
  await api.seedDocs([
    { name: notesDocument, markdown: '# Draft\n\nSynthetic draft.\n' },
    ...Array.from({ length: CHILD_COUNT }, (_, index) => {
      const name = `Page-${String(index).padStart(3, '0')}`;
      return { name: `${ACTIVE_FOLDER}/${name}`, markdown: `# ${name}\n` };
    }),
  ]);
  await page.goto(`/#/${notesDocument}.md`);
  await expectActiveDocument(page, notesDocument, 'Draft');

  const folderRow = sidebar(page)
    .getByRole('treeitem', { name: ACTIVE_FOLDER, exact: true })
    .and(sidebar(page).locator(':not([data-item-parked="true"])'));
  await expect(folderRow).toHaveAttribute('aria-expanded', 'false');
  await expect(
    sidebar(page).getByRole('treeitem', { name: 'Draft.md', exact: true, selected: true }),
  ).toBeVisible();

  await clickEmptyTreeArea(page);
  await expect(
    sidebar(page).getByRole('treeitem', { name: 'Draft.md', exact: true, selected: true }),
  ).toHaveCount(0);

  await folderRow.locator('[data-item-section="icon"]').click();
  await expect(folderRow).toHaveAttribute('aria-expanded', 'true');
  const pinned = await scrollUntilFolderPins(page, folderRow);
  await pinned.click({ scroll: 'none' });
  await expectFolderCollapsedByPinnedClick(page, folderRow, pinned);
  await expectActiveDocument(page, notesDocument, 'Draft');

  await page.getByRole('button', { name: 'New file', exact: true }).click();
  const nameField = page.getByRole('textbox', { name: /rename Untitled\.md/i });
  await expect(nameField).toBeVisible();
  const draftRowPath = await sidebar(page)
    .locator('[data-item-path]', { has: nameField })
    .getAttribute('data-item-path');
  await nameField.press('Escape');
  await expect(nameField).toHaveCount(0);

  expect(draftRowPath).toBe('Untitled.md');
});

test('navigating back to a document reveals its deliberately collapsed folder', async ({
  page,
  api,
}) => {
  const { folderRow, caret, childRow } = await openFolderChild(page, api, 1);

  await caret.click();
  await expect(folderRow).toHaveAttribute('aria-expanded', 'false');
  await expect(childRow).toHaveCount(0);
  await expectActiveDocument(page, ACTIVE_DOCUMENT, 'Page-000');

  await sidebar(page).getByRole('treeitem', { name: 'Overview.md', exact: true }).click();
  await expectActiveDocument(page, OUTSIDE_DOCUMENT, 'Overview');
  await expect(folderRow).toHaveAttribute('aria-expanded', 'false');

  await page.goBack();
  await expectActiveDocument(page, ACTIVE_DOCUMENT, 'Page-000');
  await expect(folderRow).toHaveAttribute('aria-expanded', 'true');
  await expect(childRow).toBeVisible();
});

test('clicking a pinned parent header keeps an open folder index page active', async ({
  page,
  api,
}) => {
  const sectionFolder = `${ACTIVE_FOLDER}/Section`;
  const { folderRow } = await openOverviewWithFolderExpanded(page, api, CHILD_COUNT, [
    { name: `${sectionFolder}/index`, markdown: '# Section Index\n\nSynthetic section notes.\n' },
  ]);
  const sectionTab = page
    .locator('[data-active-tab="true"]')
    .getByRole('button', { name: `${sectionFolder}/`, exact: true });
  const indexHeading = page
    .getByRole('main')
    .getByRole('heading', { name: 'Section Index', exact: true });

  await sidebar(page).getByRole('treeitem', { name: 'Section', exact: true }).click();
  await expect(page).toHaveURL((url) => url.hash === `#/${sectionFolder}/`);
  await expect(sectionTab).toBeVisible();
  await expect(indexHeading).toBeVisible();

  const pinned = await scrollUntilFolderPins(page, folderRow);
  await pinned.click({ scroll: 'none' });
  await expectFolderCollapsedByPinnedClick(page, folderRow, pinned);

  await expect(page).toHaveURL((url) => url.hash === `#/${sectionFolder}/`);
  await expect(sectionTab).toBeVisible();
  await expect(indexHeading).toBeVisible();
});

test('alt-clicking a pinned folder header keeps its open document active and its folder collapsed', async ({
  page,
  api,
}) => {
  const { folderRow, childRow } = await openFolderChild(page, api, CHILD_COUNT);

  const pinned = await scrollUntilFolderPins(page, folderRow);
  await pinned.click({ scroll: 'none', modifiers: ['Alt'] });
  await expectFolderCollapsedByPinnedClick(page, folderRow, pinned);

  await expect(childRow).toHaveCount(0);
  await expectActiveDocument(page, ACTIVE_DOCUMENT, 'Page-000');
});

test('clicking the pinned header of a folder outside the open document keeps that document active', async ({
  page,
  api,
}) => {
  const expanded = await openOverviewWithFolderExpanded(page, api, CHILD_COUNT);
  const folderRow = expanded.folderRow.and(
    sidebar(page).locator(':not([data-item-parked="true"])'),
  );
  const outsideRow = sidebar(page).getByRole('treeitem', {
    name: `${OUTSIDE_DOCUMENT}.md`,
    exact: true,
  });

  const pinned = await scrollUntilFolderPins(page, folderRow);
  await pinned.click({ scroll: 'none' });
  await expectFolderCollapsedByPinnedClick(page, folderRow, pinned);

  await expect(expanded.childRow).toHaveCount(0);
  await expectActiveDocument(page, OUTSIDE_DOCUMENT, 'Overview');
  await expect(outsideRow).toBeVisible();
  await expect(outsideRow).toHaveAttribute('aria-selected', 'true');
});
