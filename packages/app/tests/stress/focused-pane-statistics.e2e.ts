import { expect, test } from './_helpers';

test.use({ workerServerEnv: { OK_TEST_PRODUCTION_SHELL: '1' } });

test('the focused pane shows selection counts and document totals in a split', async ({
  page,
  api,
}) => {
  await api.seedDocs([
    { name: 'amber-page', markdown: '# Amber' },
    { name: 'river-page', markdown: '# River bank\n\nPebble' },
  ]);
  await page.setViewportSize({ width: 2400, height: 900 });
  await page.goto('/#/amber-page.md');

  const documentCounts = page.getByRole('region', { name: 'Document statistics' });
  await expect(documentCounts).toContainText('5 chars');
  await page.getByTestId('editor-new-tab-button').click();
  await page.getByRole('treeitem', { name: 'river-page.md', exact: true }).click();
  const river = page.getByRole('heading', { name: 'River bank', exact: true });
  await expect(river).toBeInViewport();
  await page.locator('[data-editor-tab-sortable][data-editor-tab-id="river-page.md"]').click({
    button: 'right',
  });
  await page.getByTestId('editor-tab-context-split-right').click();

  const panes = page.locator('section[data-editor-pane-id]');
  const amber = page.getByRole('heading', { name: 'Amber', exact: true });
  const riverPane = panes.filter({ has: river });
  const amberPane = panes.filter({ has: amber });
  await expect(amber).toBeInViewport();
  await expect(river).toBeInViewport();
  const passage = riverPane.getByText('Pebble', { exact: true });
  await passage.click();
  await passage.selectText();
  await expect.poll(() => page.evaluate(() => window.getSelection()?.toString())).toBe('Pebble');
  await expect(riverPane.getByRole('region', { name: 'Selection statistics' })).toContainText(
    '6 chars',
  );

  await amber.click();
  await expect(amberPane.getByRole('region', { name: 'Document statistics' })).toContainText(
    '5 chars',
  );
});
