import { expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { openBrainWindow } from './brain-window.test-helper';
import { openSpec, specTab } from './editor-tab-folder-hints.test-helper';

test('same-name pages show the shortest distinguishing folder in their tabs', async () => {
  await openBrainWindow({
    viewport: { width: 1440, height: 900 },
    documents: [
      'start.md',
      'east/shared/SPEC.md',
      'east/index.md',
      'west/shared/SPEC.md',
      'west/index.md',
    ],
  });

  await openSpec('east');
  await page.getByRole('treeitem', { name: 'east', exact: true }).click();
  await openSpec('west');

  await expect.element(specTab('east')).toMatchTextContent(/^SPEC\s*east\/shared$/);
  await expect.element(specTab('west')).toMatchTextContent(/^SPEC\s*west\/shared$/);

  await specTab('west').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Move to new pane right' }).click();
  await expect.element(page.getByRole('button', { name: 'New tab', exact: true })).toHaveLength(2);
  await expect.element(specTab('east')).toMatchTextContent(/^SPEC\s*east\/shared$/);
  await expect.element(specTab('west')).toMatchTextContent(/^SPEC\s*west\/shared$/);

  await expect
    .element(page.getByRole('group', { name: 'pane 1 SPEC east/shared', exact: true }))
    .toBeVisible();
  await expect
    .element(page.getByRole('group', { name: 'pane 2 SPEC west/shared', exact: true }))
    .toBeVisible();

  await page.getByRole('button', { name: 'Close west/shared/SPEC.md', exact: true }).click();
  await expect.element(specTab('west')).not.toBeInTheDocument();
  await expect.element(specTab('east')).toHaveTextContent('SPEC');
});
