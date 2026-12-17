import { randomUUID } from 'node:crypto';
import type { Page } from '@playwright/test';
import { expect, test, waitForActiveProviderSynced } from './_helpers';

const SEED =
  '<Toggle title="Setup">\n\nInstall the CLI.\n\n</Toggle>\n\n<Toggle title="Notes">\n\nRead the notes.\n\n</Toggle>\n';

function readSource(page: Page): Promise<string> {
  return page.evaluate(() => window.__activeProvider?.document.getText('source').toString() ?? '');
}

test('an old Toggle tag opens as an Accordion, and an edit saves it as an Accordion', async ({
  page,
  api,
}) => {
  const documentPath = `legacy-toggle-${randomUUID().slice(0, 8)}`;
  await api.createPage(`${documentPath}.md`);
  await api.testReset(documentPath);
  await api.replaceDoc(documentPath, SEED);
  await page.goto(`/#/${documentPath}.md`);
  await waitForActiveProviderSynced(page);

  const first = page.locator('.jsx-component-wrapper').first();
  await expect(first).toBeVisible();
  expect(await readSource(page), 'opening the document changed its bytes').toBe(SEED);

  await first.hover();
  await first.getByRole('button', { name: 'Accordion properties', exact: true }).click();
  const popover = page.locator('[data-slot="popover-content"]');
  await expect(popover.getByText('Accordion Properties', { exact: true })).toBeVisible();
  await popover.locator('#prop-title').fill('Install');
  await popover.getByRole('button', { name: 'Done' }).click();
  await expect(popover).toHaveCount(0);

  await expect.poll(() => readSource(page)).toContain('<Accordion title="Install">');
  expect(await readSource(page)).toBe(
    SEED.replace('<Toggle title="Setup">', '<Accordion title="Install">').replace(
      '</Toggle>',
      '</Accordion>',
    ),
  );
});
