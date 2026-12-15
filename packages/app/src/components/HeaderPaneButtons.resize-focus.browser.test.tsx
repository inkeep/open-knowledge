import { expect, onTestFinished, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { trackedTerminalPaneAnswers } from '@/cloud-web/desktop-window/terminal-pane-answers.test-helper';
import { requestDockPaneMove } from '@/lib/dock-move-requests';
import { paneVisibilityStore } from '@/lib/pane-visibility-store';
import { settleAnimations } from '../../tests/foundation/theme-contrast.test-helper';
import { LazySessionsHost } from './AgentsPanel';
import { openPaneDocument, openPaneWindow, paneButton, paneUnit } from './pane-window.test-helper';

test('restoring Terminal keeps focus in place and opening it by keyboard focuses the input', async () => {
  const { innerWidth, innerHeight } = window;
  onTestFinished(() => page.viewport(innerWidth, innerHeight));
  expect(matchMedia('(pointer: fine)').matches).toBe(true);
  const { terminal } = trackedTerminalPaneAnswers();
  await openPaneWindow({ terminal });
  await openPaneDocument();
  const button = paneButton('Terminal');
  const input = page.getByRole('textbox', { name: 'Terminal input' });
  await button.click();
  await expect.element(input).toHaveFocus();
  await page.viewport(744, 900);
  await paneButton('Editor').click();
  await expect.element(paneUnit('editor')).toBeVisible();
  await expect.element(button).toHaveAttribute('aria-pressed', 'false');
  button.element().focus();
  await expect.element(button).toHaveFocus();

  await page.viewport(900, 900);
  await expect.element(input).toBeVisible();
  await expect.element(button).toHaveAttribute('aria-pressed', 'true');
  expect(button.element()).toHaveFocus();
  await page.viewport(744, 900);
  await expect.element(paneButton('Editor')).toHaveAttribute('aria-pressed', 'true');
  await expect.element(button).toHaveAttribute('aria-pressed', 'false');
  await expect.element(button).toHaveFocus();
  await userEvent.keyboard('{Enter}');
  await expect.element(input).toBeVisible();
  await expect.element(input).toHaveFocus();
});

test('a Terminal open request replaced before the dock shows leaves focus in place when the wide layout restores Terminal', async () => {
  const { innerWidth, innerHeight } = window;
  onTestFinished(() => page.viewport(innerWidth, innerHeight));
  expect(matchMedia('(pointer: fine)').matches).toBe(true);
  const { terminal } = trackedTerminalPaneAnswers();
  await openPaneWindow({ terminal });
  await openPaneDocument();
  const button = paneButton('Terminal');
  const input = page.getByRole('textbox', { name: 'Terminal input' });
  await button.click();
  await expect.element(input).toHaveFocus();
  await page.viewport(744, 900);
  await paneButton('Editor').click();
  await expect.element(paneUnit('editor')).toBeVisible();
  await expect.element(button).toHaveAttribute('aria-pressed', 'false');

  paneVisibilityStore.request('terminal', true, 'user');
  paneVisibilityStore.request('editor', true, 'user');
  await expect.element(paneUnit('editor')).toBeVisible();
  await expect.element(button).toHaveAttribute('aria-pressed', 'false');
  const focused = button.element();
  focused.focus();
  expect(focused).toHaveFocus();
  let blurred = false;
  focused.addEventListener('blur', () => {
    blurred = true;
  });

  await page.viewport(900, 900);
  await expect.element(input).toBeVisible();
  await expect.element(button).toHaveAttribute('aria-pressed', 'true');
  await settleAnimations();
  expect(focused).toHaveFocus();
  expect(blurred).toBe(false);
});

test('restoring Agents in the wide layout keeps focus on its header button', async () => {
  const { innerWidth, innerHeight } = window;
  onTestFinished(() => page.viewport(innerWidth, innerHeight));
  expect(matchMedia('(pointer: fine)').matches).toBe(true);
  await LazySessionsHost.preload();
  await openPaneWindow();
  await openPaneDocument();
  const agents = paneButton('Agents');
  const panel = page.getByRole('region', { name: 'Agent panel' });
  await agents.click();
  await expect.element(panel).toBeVisible();
  await expect.poll(() => paneUnit('agents').contains(document.activeElement)).toBe(true);

  await page.viewport(744, 900);
  await paneButton('Editor').click();
  await expect.element(paneUnit('editor')).toBeVisible();
  await expect.element(paneUnit('agents')).not.toBeVisible();
  await expect.element(agents).toHaveAttribute('aria-pressed', 'false');
  const button = agents.element();
  button.focus();
  expect(button).toHaveFocus();
  let blurred = false;
  button.addEventListener('blur', () => {
    blurred = true;
  });

  await page.viewport(900, 900);
  await expect.element(panel).toBeVisible();
  await expect.element(agents).toHaveAttribute('aria-pressed', 'true');
  await settleAnimations();
  expect(button).toHaveFocus();
  expect(blurred).toBe(false);
});

test('opening Terminal with its shortcut after a resize round trip focuses the input', async () => {
  const { innerWidth, innerHeight } = window;
  onTestFinished(() => page.viewport(innerWidth, innerHeight));
  expect(matchMedia('(pointer: fine)').matches).toBe(true);
  const { terminal } = trackedTerminalPaneAnswers();
  await openPaneWindow({ terminal });
  await openPaneDocument();
  const button = paneButton('Terminal');
  const editor = paneButton('Editor');
  const input = page.getByRole('textbox', { name: 'Terminal input' });
  await button.click();
  await expect.element(input).toHaveFocus();
  await page.viewport(744, 900);
  await editor.click();
  await expect.element(button).toHaveAttribute('aria-pressed', 'false');
  await page.viewport(900, 900);
  await expect.element(button).toHaveAttribute('aria-pressed', 'true');
  await page.viewport(744, 900);
  await expect.element(button).toHaveAttribute('aria-pressed', 'false');
  editor.element().focus();
  await expect.element(editor).toHaveFocus();
  await userEvent.keyboard('{Control>}{Backquote}{/Control}');
  await expect.element(input).toBeVisible();
  await expect.element(input).toHaveFocus();
});

test('moving a hidden Terminal to an edge from the palette after a resize round trip focuses the input', async () => {
  const { innerWidth, innerHeight } = window;
  onTestFinished(() => page.viewport(innerWidth, innerHeight));
  expect(matchMedia('(pointer: fine)').matches).toBe(true);
  const { terminal } = trackedTerminalPaneAnswers();
  await openPaneWindow({ terminal });
  await openPaneDocument();
  const button = paneButton('Terminal');
  const editor = paneButton('Editor');
  const input = page.getByRole('textbox', { name: 'Terminal input' });
  await button.click();
  await expect.element(input).toHaveFocus();
  await page.viewport(744, 900);
  await editor.click();
  await expect.element(button).toHaveAttribute('aria-pressed', 'false');
  await page.viewport(900, 900);
  await expect.element(button).toHaveAttribute('aria-pressed', 'true');
  await page.viewport(744, 900);
  await expect.element(button).toHaveAttribute('aria-pressed', 'false');
  editor.element().focus();
  await expect.element(editor).toHaveFocus();
  requestDockPaneMove({ pane: 'terminal', side: 'bottom' });
  await expect.element(input).toBeVisible();
  await expect.element(input).toHaveFocus();
});
