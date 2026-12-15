import type { APIResponse } from '@playwright/test';
import { listedDocumentNames, readBrainListing } from '../brain-listing.test-helper';
import { expect, test } from './_helpers';

test.use({ locale: 'en-US' });

async function searchItemsOnceBuilt<T>(response: APIResponse): Promise<T[] | undefined> {
  if (response.status() === 503) {
    const { data } = (await response.json()) as { data?: { reason?: string } };
    if (data?.reason === 'index_building') return undefined;
  }
  expect(response.status()).toBe(200);
  return ((await response.json()) as { items: T[] }).items;
}

test('the palette describes content search after a filename match', async ({ page, api }) => {
  const docName = 'rhodolite';
  const filename = `${docName}.md`;
  const heading = 'Lamp inventory';
  const body = 'All lamps are on the shelf.';
  await api.seedDocs([
    { name: docName, markdown: `# ${heading}\n\n${body}\n` },
    { name: 'palette-search-home', markdown: '# Inventory home\n' },
  ]);
  await expect
    .poll(
      async () => {
        const response = await page.request.fetch('/v1/brains/local/search', {
          headers: { 'openknowledge-connection-type': 'browser' },
          method: 'QUERY',
          data: { query: 'shelf', intent: 'full_text' },
        });
        const items = await searchItemsOnceBuilt<{ path?: string; snippet?: string }>(response);
        return items?.find((entry) => entry.path === filename)?.snippet;
      },
      {
        message: `The search service should return a body snippet for ${filename} before the palette searches`,
      },
    )
    .toContain('shelf');
  await page.goto('/#/palette-search-home.md');
  await page
    .getByRole('banner')
    .getByRole('button', { name: /^Search(\s|$)/ })
    .click();

  const palette = page.getByRole('dialog', { name: 'Workspace Command Palette' });
  const query = palette.getByRole('combobox');
  const result = palette.getByRole('option').filter({ hasText: docName });
  await query.fill('shelf');
  await expect(result).toBeVisible();
  await expect(result).toContainText(body);

  const [filenameResponse] = await Promise.all([
    page.waitForResponse(
      (response) =>
        response.ok() &&
        new URL(response.url()).pathname.endsWith('/search') &&
        response.request().method() === 'QUERY' &&
        response.request().postDataJSON()?.query === docName,
    ),
    query.fill(docName),
  ]);
  expect(await filenameResponse.json()).toMatchObject({
    items: expect.arrayContaining([expect.objectContaining({ path: filename })]),
  });
  await expect(result).not.toContainText(body);
  await expect(result).toBeVisible();
  await expect(page).toHaveURL(/#\/palette-search-home\.md$/);

  const hint = palette.getByTestId('command-palette-search-hint-name-only');
  await expect(hint).toBeVisible();
  await expect(hint, 'The palette should tell people they can search page contents').toContainText(
    /(?:^|[.!?]\s+)search\b[^.!?]*\bcontents?\b/i,
  );
});

test('a Markdown content hit opens the listed page and stays in recents', async ({
  page,
  api,
  workerServer,
}) => {
  const documents = [
    { docName: 'notes/handbook', title: 'Fixture handbook', query: 'Marigold' },
    { docName: 'notes/handbook.md', title: 'Fixture supplement', query: 'Delphinium' },
  ].map((doc) => ({ ...doc, body: `${doc.query} fixture.` }));
  await api.seedDocs([
    { name: 'palette-search-home', markdown: '# Inventory home\n' },
    ...documents.map(({ docName, title, body }) => ({
      name: `${docName}.md`,
      markdown: `# ${title}\n\n${body}\n`,
    })),
  ]);

  const home = '/#/palette-search-home.md';
  const palette = page.getByRole('dialog', { name: 'Workspace Command Palette' });
  const openPalette = () =>
    page
      .getByRole('banner')
      .getByRole('button', { name: /^Search(\s|$)/ })
      .click();
  const input = palette.getByRole('combobox');
  const documentUrl = (docName: string) => `${workerServer.baseURL}/#/${docName}.md`;
  const listed = await readBrainListing(workerServer.baseURL);
  expect(listedDocumentNames(listed)).toEqual(
    expect.arrayContaining(documents.map(({ docName }) => docName)),
  );

  for (const { body, docName, query, title } of documents) {
    await test.step(`Open ${docName} from content search`, async () => {
      const filename = `${docName}.md`;
      await expect
        .poll(
          async () => {
            const searched = await page.request.fetch('/v1/brains/local/search', {
              headers: { 'openknowledge-connection-type': 'browser' },
              method: 'QUERY',
              data: { query, intent: 'full_text' },
            });
            const items = await searchItemsOnceBuilt<{
              kind: string;
              path?: string;
              title: string;
              snippet?: string;
            }>(searched);
            return items?.find(
              (hit) => hit.kind === 'document' && hit.path === filename && hit.title === title,
            )?.snippet;
          },
          {
            message: `The search service should return a body snippet for ${filename} before the palette searches`,
          },
        )
        .toContain(body);
      await page.goto(home);
      await openPalette();
      const [response] = await Promise.all([
        page.waitForResponse(async (candidate) => {
          if (
            !candidate.ok() ||
            !new URL(candidate.url()).pathname.endsWith('/search') ||
            candidate.request().method() !== 'QUERY' ||
            candidate.request().postDataJSON()?.query !== query
          ) {
            return false;
          }
          const answer = (await candidate.json()) as {
            items: Array<{ kind: string; title: string; snippet?: string }>;
          };
          return answer.items.some(
            (hit) => hit.kind === 'document' && hit.title === title && hit.snippet?.includes(body),
          );
        }),
        input.fill(query),
      ]);
      await test.info().attach(`search-${query}`, {
        body: JSON.stringify(await response.json()),
        contentType: 'application/json',
      });
      await palette.getByRole('option').filter({ hasText: body }).click();
      await expect(page).toHaveURL(documentUrl(docName));
      await expect(page.getByText(body, { exact: true })).toBeVisible();
    });
  }

  await page.goto(home);
  await page.reload();
  for (const { body, docName } of documents) {
    await test.step(`Reopen ${docName} from recents`, async () => {
      await openPalette();
      await expect(input).toHaveValue('');
      await expect(palette.getByText('Recently opened', { exact: true })).toBeVisible();
      await palette.getByTestId(`command-palette-nav-file-${docName}`).click();
      await expect(page).toHaveURL(documentUrl(docName));
      await expect(page.getByText(body, { exact: true })).toBeVisible();
      await page.goto(home);
    });
  }
});
