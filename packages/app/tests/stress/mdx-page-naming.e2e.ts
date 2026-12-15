import { randomUUID } from 'node:crypto';
import type { APIResponse, Locator, Page } from '@playwright/test';
import { expect, test, waitForActiveProviderSynced } from './_helpers';
import { browserTabSessionStorageKey, savedPane } from './_helpers/tab-session-storage-key.ts';

test.use({ locale: 'en-US' });

function mdxDraft() {
  const id = randomUUID().slice(0, 8);
  const name = `draft-${id}`;
  return {
    name,
    file: `${name}.mdx`,
    body: `Draft body ${id} lives in an mdx page.`,
    markdown: `# Draft ${id}\n\nDraft body ${id} lives in an mdx page.\n`,
  };
}

const HOME = 'mdx-naming-home';

function editorShowing(page: Page, text: string): Locator {
  return page.locator('.ProseMirror:not(.composer-prosemirror)', { hasText: text });
}

function palette(page: Page): Locator {
  return page.getByRole('dialog', { name: 'Workspace Command Palette' });
}

async function openPalette(page: Page): Promise<void> {
  await page
    .getByRole('banner')
    .getByRole('button', { name: /^Search(\s|$)/ })
    .click();
  await expect(palette(page).getByRole('combobox')).toBeFocused();
}

async function searchItemsOnceBuilt(response: APIResponse) {
  if (response.status() === 503) {
    const { data } = (await response.json()) as { data?: { reason?: string } };
    if (data?.reason === 'index_building') return undefined;
  }
  expect(response.status()).toBe(200);
  return ((await response.json()) as { items: Array<{ kind: string; path?: string }> }).items;
}

async function openFromPaletteSearch(page: Page, draft: ReturnType<typeof mdxDraft>) {
  await expect
    .poll(
      async () => {
        const response = await page.request.fetch('/v1/brains/local/search', {
          method: 'QUERY',
          headers: { 'openknowledge-connection-type': 'browser' },
          data: { query: draft.name },
        });
        const items = await searchItemsOnceBuilt(response);
        return items?.some((hit) => hit.kind === 'document' && hit.path === draft.file);
      },
      { message: `The search service should list ${draft.file} before the palette searches` },
    )
    .toBe(true);

  await openPalette(page);
  const input = palette(page).getByRole('combobox');
  await Promise.all([
    page.waitForResponse(
      (response) =>
        response.ok() &&
        new URL(response.url()).pathname.endsWith('/search') &&
        response.request().method() === 'QUERY' &&
        response.request().postDataJSON()?.query === draft.name,
    ),
    input.fill(draft.name),
  ]);
  const result = palette(page)
    .getByRole('group', { name: 'Search' })
    .getByRole('option')
    .filter({ hasText: draft.name });
  await expect(result).toHaveCount(1);
  await result.click();
  await expect(palette(page)).toBeHidden();
}

async function expectDraftOpen(page: Page, draft: ReturnType<typeof mdxDraft>) {
  await expect(page).toHaveURL(new RegExp(`#/${draft.file.replace('.', '\\.')}$`));
  await expect(editorShowing(page, draft.body)).toBeVisible();
}

test.describe('an .mdx page is named by its full path', () => {
  test('opens from a command palette search result', async ({ page, api }) => {
    const draft = mdxDraft();
    await api.seedDocs([
      { name: HOME, markdown: '# Home\n' },
      { name: draft.file, markdown: draft.markdown },
    ]);
    await page.goto(`/#/${HOME}.md`);
    await expect(editorShowing(page, 'Home')).toBeVisible();

    await openFromPaletteSearch(page, draft);

    await expectDraftOpen(page, draft);
  });

  test('opens from its URL', async ({ page, api }) => {
    const draft = mdxDraft();
    await api.seedDocs([{ name: draft.file, markdown: draft.markdown }]);

    await page.goto(`/#/${draft.file}`);

    await expectDraftOpen(page, draft);
    await expect(
      page.getByRole('main').getByRole('button', { name: draft.file, exact: true }),
    ).toBeVisible();
  });

  test('opens from a wiki link in another page', async ({ page, api }) => {
    const draft = mdxDraft();
    const source = `mdx-linker-${randomUUID().slice(0, 8)}`;
    await api.seedDocs([
      { name: draft.file, markdown: draft.markdown },
      { name: source, markdown: `# Linker\n\nSee [[${draft.name}]] for details.\n` },
    ]);
    await page.goto(`/#/${source}.md`);
    await waitForActiveProviderSynced(page);

    const chip = editorShowing(page, 'See').locator('[data-wiki-link]');
    await expect(chip).toHaveCount(1);
    await chip.click();

    await expectDraftOpen(page, draft);
  });

  test('opens from an editor tab restored after a reload', async ({ page, api, workerServer }) => {
    const draft = mdxDraft();
    await api.seedDocs([
      { name: HOME, markdown: '# Home\n' },
      { name: draft.file, markdown: draft.markdown },
    ]);
    const storageKey = await browserTabSessionStorageKey(workerServer.baseURL);

    await page.goto(`/#/${draft.file}`);
    await expectDraftOpen(page, draft);
    await page.getByRole('main').getByTestId('editor-new-tab-button').click();
    await page
      .locator('[data-slot="sidebar-container"]')
      .getByRole('treeitem', { name: `${HOME}.md`, exact: true })
      .click();
    await expect(page).toHaveURL(new RegExp(`#/${HOME}\\.md$`));
    await expect(editorShowing(page, 'Home')).toBeVisible();
    await expect
      .poll(() => page.evaluate(savedPane, storageKey), {
        message: 'the tab session should be saved with the draft tab before the reload',
      })
      .toMatchObject({ openTabs: [draft.file, `${HOME}.md`], activeTabId: `${HOME}.md` });

    await page.reload();
    await expect(editorShowing(page, 'Home')).toBeVisible();
    const draftTab = page.getByRole('main').getByRole('button', { name: draft.file, exact: true });
    await expect(draftTab, 'the restored session should still hold the draft tab').toHaveCount(1);
    await draftTab.click();

    await expectDraftOpen(page, draft);
  });

  test('appears in the palette Recent list after opening it from a search result', async ({
    page,
    api,
  }) => {
    const draft = mdxDraft();
    await api.seedDocs([
      { name: HOME, markdown: '# Home\n' },
      { name: draft.file, markdown: draft.markdown },
    ]);
    await page.goto(`/#/${HOME}.md`);
    await expect(editorShowing(page, 'Home')).toBeVisible();
    await openFromPaletteSearch(page, draft);
    await expectDraftOpen(page, draft);

    await openPalette(page);
    await expect(palette(page).getByRole('combobox')).toHaveValue('');
    const recent = palette(page).getByRole('group', { name: 'Recently opened' });
    await expect(
      recent.getByRole('option').filter({ hasText: draft.name }),
      `the Recently opened list should hold ${draft.file} after opening it from search`,
    ).toHaveCount(1);
  });
});
