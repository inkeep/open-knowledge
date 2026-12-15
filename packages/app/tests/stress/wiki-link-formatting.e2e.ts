import { randomUUID } from 'node:crypto';
import { expect, test, waitForActiveProviderSynced } from './_helpers';

test('Bold formats the clicked unresolved wiki link', async ({ page, api }) => {
  const name = `link-formatting-${randomUUID()}`;
  await api.seedDocs([{ name, markdown: '# Planning\n\nFollow up on [[Roadmap 2024]].' }]);
  await page.goto(`/#/${name}.md`);
  await waitForActiveProviderSynced(page);

  const link = page.getByRole('button', { name: 'Wiki link: Roadmap 2024', exact: true });
  await link.click();
  await expect(page.getByRole('button', { name: 'Create page', exact: true })).toBeVisible();
  await page
    .getByTestId('bubble-menu-bar')
    .getByRole('button', { name: 'bold', exact: true })
    .click();

  await expect(page.getByRole('strong').filter({ has: link })).toBeVisible();
});

test('Comment remains usable after hovering its command for the clicked wiki link', async ({
  page,
  api,
}) => {
  const name = `link-comment-${randomUUID()}`;
  await page.clock.install();
  await api.seedDocs([{ name, markdown: '# Planning\n\nFollow up on [[Roadmap 2024]].' }]);
  await page.goto(`/#/${name}.md`);
  await waitForActiveProviderSynced(page);

  const link = page.getByRole('button', { name: 'Wiki link: Roadmap 2024', exact: true });
  await link.click();
  await expect(page.getByRole('button', { name: 'Create page', exact: true })).toBeVisible();
  const comment = page.getByTestId('bubble-menu-bar').getByRole('button', { name: 'Comment' });

  await comment.hover();
  await page.clock.runFor(1000);
  await expect(comment).toBeVisible();
  await comment.click();
  await expect(page.getByTestId('comment-composer').getByRole('textbox')).toBeVisible();
});
