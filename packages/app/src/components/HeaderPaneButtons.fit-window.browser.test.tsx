import { expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { trackedTerminalPaneAnswers } from '@/cloud-web/desktop-window/terminal-pane-answers.test-helper';
import { openPaneDocument, openPaneWindow, paneButton, paneUnit } from './pane-window.test-helper';

test('sidebars yield to keep the editor usable beside Agents and a right terminal', async () => {
  const { terminal } = trackedTerminalPaneAnswers();
  await openPaneWindow({
    terminal,
    viewport: { width: 1450, height: 800 },
  });
  await openPaneDocument();
  const editor = page.getByText('A note in this brain.', { exact: true });
  const files = page.getByRole('treeitem', { name: 'note.md', exact: true }).element();
  const filesToggle = page.getByRole('button', { name: /^(Hide|Show) Files \(/ });
  const informationToggle = page.getByRole('button', { name: /^(Hide|Show) panel \(/ });
  const editorColumn = editor.element().closest('main');
  if (editorColumn === null) throw new Error('The document has no workspace column');
  const expectOpenAndUsable = async () => {
    await expect.element(paneButton('Terminal')).toHaveAttribute('aria-pressed', 'true');
    await expect.element(paneButton('Agents')).toHaveAttribute('aria-pressed', 'true');
    await expect.element(paneUnit('terminal')).toBeVisible();
    await expect.element(page.getByRole('region', { name: 'Agent panel' })).toBeVisible();
    await expect.element(editor).toBeVisible();
    await expect.poll(() => editorColumn.getBoundingClientRect().width).toBeGreaterThanOrEqual(300);
  };

  await expect.element(informationToggle).toHaveAttribute('aria-expanded', 'true');
  await informationToggle.click();
  await expect.element(informationToggle).toHaveAttribute('aria-expanded', 'false');
  await paneButton('Terminal').click();
  await expect.element(page.getByRole('textbox', { name: 'Terminal input' })).toBeVisible();
  await page.getByRole('button', { name: 'Move Terminal to right', exact: true }).click();
  await expect
    .poll(() => paneUnit('terminal').getBoundingClientRect().left)
    .toBeGreaterThan(paneUnit('editor').getBoundingClientRect().left);
  await expect.element(files).toBeVisible();
  await expect.element(filesToggle).toHaveAttribute('aria-expanded', 'true');
  await paneButton('Agents').click();
  await expectOpenAndUsable();
  await expect.element(filesToggle).toHaveAttribute('aria-expanded', 'false');

  await paneButton('Agents').click();
  await paneButton('Terminal').click();
  await expect.element(filesToggle).toHaveAttribute('aria-expanded', 'true');
  await filesToggle.click();
  await expect.element(filesToggle).toHaveAttribute('aria-expanded', 'false');
  await informationToggle.click();
  const information = document.getElementById('doc-panel');
  if (information === null) throw new Error('The document panel has no rendered surface');
  await expect.element(information).toBeVisible();
  await paneButton('Terminal').click();
  await expect.element(paneUnit('terminal')).toBeVisible();
  await expect.element(information).toBeVisible();
  await paneButton('Agents').click();
  await expectOpenAndUsable();
  await expect.element(informationToggle).toHaveAttribute('aria-expanded', 'false');
  await expect.element(information).not.toBeVisible();
});
