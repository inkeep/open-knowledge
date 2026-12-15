import { expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { trackedTerminalPaneAnswers } from '@/cloud-web/desktop-window/terminal-pane-answers.test-helper';
import {
  openPaneDocument,
  openPaneWindow,
  paneButton,
  paneUnit,
  runPaneCommand,
} from './pane-window.test-helper';

test('narrow terminal visits and hides preserve the wide pane choices', async () => {
  const { terminal } = trackedTerminalPaneAnswers();
  await openPaneWindow({ terminal });
  await openPaneDocument();
  const editor = paneUnit('editor');
  await expect.element(editor).toBeVisible();
  await userEvent.keyboard('{Control>}{Backquote}{/Control}');
  const input = page.getByRole('textbox', { name: 'Terminal input' });
  await expect.element(input).toBeVisible();
  await input.click();
  await userEvent.keyboard('{Control>}{Backquote}{/Control}');
  await expect.element(paneButton('Terminal')).toHaveAttribute('aria-pressed', 'false');
  await page.viewport(720, 800);
  await expect.element(editor).toBeVisible();
  await expect.element(paneUnit('terminal')).not.toBeVisible();
  await page.viewport(1600, 900);
  await paneButton('Terminal').click();
  await expect.element(input).toBeVisible();
  await paneButton('Terminal').click();
  await page.viewport(720, 800);
  await expect.element(editor).toBeVisible();
  await expect.element(paneUnit('terminal')).not.toBeVisible();
  await page.viewport(1600, 900);
  await paneButton('Agents').click();
  await expect.element(paneUnit('agents')).toBeVisible();
  await page.viewport(720, 800);
  await expect.element(paneButton('Agents')).toHaveAttribute('aria-pressed', 'true');
  await paneButton('Terminal').click();
  await expect.element(input).toBeVisible();
  await expect.element(editor).not.toBeVisible();
  await expect.element(paneUnit('agents')).not.toBeVisible();
  await page.viewport(1600, 900);
  await expect.element(editor).toBeVisible();
  await expect.element(paneUnit('agents')).toBeVisible();
  await expect.element(paneButton('Terminal')).toHaveAttribute('aria-pressed', 'false');
  await expect.element(paneUnit('terminal')).not.toBeVisible();
  await page.viewport(720, 800);
  await expect.element(input).toBeVisible();
  await runPaneCommand('Hide Terminal', 'toggle-terminal');
  await expect.element(editor).toBeVisible();
  await expect.element(paneButton('Editor')).toHaveAttribute('aria-pressed', 'true');
  await expect.element(paneUnit('terminal')).not.toBeVisible();
  await page.viewport(1600, 900);
  await expect.element(paneButton('Terminal')).toHaveAttribute('aria-pressed', 'false');
  await expect.element(editor).toBeVisible();
});

test('the Editor button appears only while narrow, and the editor is beside Agents again once wide', async () => {
  const { terminal } = trackedTerminalPaneAnswers();
  await openPaneWindow({ terminal });
  await openPaneDocument();
  const paneNames = () =>
    page
      .getByRole('group', { name: 'Panels', exact: true })
      .getByRole('button')
      .elements()
      .map((button) => button.getAttribute('aria-label'));
  const editor = paneUnit('editor');
  const agents = paneUnit('agents');
  await paneButton('Agents').click();
  await expect.element(agents).toBeVisible();
  await expect.element(editor).toBeVisible();
  expect(paneNames()).toEqual(['Terminal', 'Agents']);

  await page.viewport(720, 800);
  await expect.element(paneButton('Editor')).toHaveAttribute('aria-pressed', 'false');
  expect(paneNames()).toEqual(['Editor', 'Terminal', 'Agents']);
  await expect.element(agents).toBeVisible();
  await expect.element(editor).not.toBeVisible();

  await page.viewport(1600, 900);
  await expect.element(editor).toBeVisible();
  await expect.element(agents).toBeVisible();
  expect(paneNames()).toEqual(['Terminal', 'Agents']);
});

test('widening moves focus from the Editor button into the editor and leaves it on the Agents button', async () => {
  const { terminal } = trackedTerminalPaneAnswers();
  await openPaneWindow({ terminal });
  await openPaneDocument();
  await page.viewport(720, 800);
  await expect.element(paneButton('Editor')).toHaveAttribute('aria-pressed', 'true');
  paneButton('Editor').element().focus();
  await expect.element(paneButton('Editor')).toHaveFocus();

  await page.viewport(1600, 900);
  await expect.element(paneButton('Editor')).not.toBeInTheDocument();
  expect(paneUnit('editor').contains(document.activeElement)).toBe(true);

  await page.viewport(720, 800);
  await expect.element(paneButton('Editor')).toBeVisible();
  paneButton('Agents').element().focus();
  await page.viewport(1600, 900);
  await expect.element(paneButton('Editor')).not.toBeInTheDocument();
  await expect.element(paneButton('Agents')).toHaveFocus();
});
