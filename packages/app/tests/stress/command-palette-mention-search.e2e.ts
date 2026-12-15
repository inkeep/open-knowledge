import { randomUUID } from 'node:crypto';
import { commentMentionToken } from '@inkeep/openknowledge-core/comments-api';
import type { APIResponse } from '@playwright/test';
import { expect, test } from './_helpers';

async function searchItemsOnceBuilt<T>(response: APIResponse): Promise<T[] | undefined> {
  if (response.status() === 503) {
    const { data } = (await response.json()) as { data?: { reason?: string } };
    if (data?.reason === 'index_building') return undefined;
  }
  expect(response.status()).toBe(200);
  return ((await response.json()) as { items: T[] }).items;
}

function person(name: string) {
  return {
    userId: `usr_${randomUUID().replaceAll('-', '').slice(0, 12)}`,
    displayName: `${name} ${randomUUID().slice(0, 8)}`,
    email: null,
  };
}

test('command palette lists the pages that mention the picked person, not a namesake', async ({
  page,
  api,
}) => {
  const alex = person('Alex Mention');
  const other = { ...person('Alex Mention'), displayName: alex.displayName };
  const alexPage = `mentions-alex-${randomUUID().slice(0, 8)}`;
  const otherPage = `mentions-other-${randomUUID().slice(0, 8)}`;
  const moreAlexPages = Array.from(
    { length: 6 },
    (_, index) => `mentions-alex-more-${index}-${randomUUID().slice(0, 8)}`,
  );
  await api.seedDocs([
    { name: alexPage, markdown: `# Alex plan\n\nAsk <@${alex.userId}> about the launch.\n` },
    { name: otherPage, markdown: `# Other plan\n\nAsk <@${other.userId}> about the launch.\n` },
    ...moreAlexPages.map((name) => ({
      name,
      markdown: `# More for Alex\n\nAsk <@${alex.userId}> about this one too.\n`,
    })),
  ]);
  await page.route('**/comments/mention-candidates', (route) =>
    route.fulfill({
      json: {
        candidates: [alex, other].map((candidate) => ({
          ...candidate,
          mentionToken: commentMentionToken(candidate.userId),
        })),
        people: [alex, other].map(({ userId, displayName }) => ({
          userId,
          displayName,
          removed: false,
        })),
      },
    }),
  );

  await page.goto(`/#/${otherPage}.md`);
  await page.waitForSelector('[role="treeitem"]', { timeout: 15_000 });
  await expect
    .poll(
      async () => {
        const response = await page.request.fetch('/v1/brains/local/search', {
          headers: { 'openknowledge-connection-type': 'browser' },
          method: 'QUERY',
          data: {
            query: alex.userId,
            intent: 'full_text',
            ranking: 'relevance',
            scopes: ['content'],
            limit: 20,
          },
        });
        const items = await searchItemsOnceBuilt<unknown>(response);
        return items?.length;
      },
      { message: 'The search index should hold all seven pages that mention the person' },
    )
    .toBe(7);
  await page.keyboard.press('ControlOrMeta+p');
  const input = page
    .getByRole('dialog', { name: 'Workspace Command Palette' })
    .getByRole('combobox');
  await input.fill('@Alex Ment');
  await expect(page.getByTestId('command-palette-filter-mention')).toHaveAttribute(
    'aria-pressed',
    'true',
  );
  await expect(page.getByTestId(`command-palette-mention-${other.userId}`)).toBeVisible();
  await page.getByTestId(`command-palette-mention-${alex.userId}`).click();
  const badge = page.getByTestId('command-palette-badge-mention');
  await expect(badge).toContainText(alex.displayName);
  await expect(input).toHaveValue('');

  const result = page.getByTestId(`command-palette-mention-doc-${alexPage}.md`);
  await expect(result).toBeVisible();
  await expect(page.getByTestId(`command-palette-mention-doc-${otherPage}.md`)).toHaveCount(0);
  await expect(page.locator('[data-testid^="command-palette-mention-doc-"]')).toHaveCount(7);

  await input.press('Backspace');
  await expect(badge).toHaveCount(0);
  await expect(result).toHaveCount(0);
  await input.press('ControlOrMeta+z');
  await expect(badge).toContainText(alex.displayName);
  await expect(result).toBeVisible();
  await expect(page.getByTestId(`command-palette-mention-doc-${otherPage}.md`)).toHaveCount(0);

  await input.fill('no-such-page');
  await expect(badge).toContainText(alex.displayName);
  await expect(result).toHaveCount(0);
  await input.fill(alexPage.slice(0, 4));
  await expect(result).toBeVisible();
  await input.fill('');
  await expect(result).toBeVisible();
  await result.click();
  await expect(page).toHaveURL(new RegExp(`#/${alexPage}\\.md$`));
});

test('the By mention chip adds and removes the @ badge, Backspace removes it, and a typed fullwidth at sign also starts a search', async ({
  page,
}) => {
  await page.route('**/comments/mention-candidates', (route) =>
    route.fulfill({ json: { candidates: [], people: [] } }),
  );
  await page.goto('/');
  await page.waitForSelector('[role="treeitem"]', { timeout: 15_000 });
  await page.keyboard.press('ControlOrMeta+p');
  const input = page
    .getByRole('dialog', { name: 'Workspace Command Palette' })
    .getByRole('combobox');
  const chip = page.getByTestId('command-palette-filter-mention');
  const badge = page.getByTestId('command-palette-badge-mention');
  await chip.click();
  await expect(badge).toHaveText('@');
  await expect(input).toHaveValue('');
  await expect(chip).toHaveAttribute('aria-pressed', 'true');
  await chip.click();
  await expect(badge).toHaveCount(0);
  await expect(chip).toHaveAttribute('aria-pressed', 'false');
  await chip.click();
  await expect(badge).toBeVisible();
  await input.press('Backspace');
  await expect(badge).toHaveCount(0);
  await expect(chip).toHaveAttribute('aria-pressed', 'false');
  await input.fill('\uff20');
  await expect(chip).toHaveAttribute('aria-pressed', 'true');
});
