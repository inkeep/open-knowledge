import type { OkUpdateRelaunchResult } from '@inkeep/openknowledge-core/desktop-bridge';
import { expect, test } from 'vitest';
import { page } from 'vitest/browser';
import { openCornerWindow } from './corner-stack-window.test-helper';

test('a relaunch from the terminal-only layout stays visible while editor and terminal placement change', async () => {
  const attempt = Promise.withResolvers<OkUpdateRelaunchResult>();
  const opened = await openCornerWindow({
    terminal: true,
    answers: { relaunchNow: () => attempt.promise },
  });
  await page.getByRole('treeitem', { name: 'note.md', exact: true }).click();
  const editor = page.getByText('A note in this brain.', { exact: true });
  await expect.element(editor).toBeVisible();
  const terminalButton = page.getByRole('button', { name: 'Terminal', exact: true });
  const editorButton = page.getByRole('button', { name: 'Editor', exact: true });
  await terminalButton.click();
  const terminal = page.getByRole('textbox', { name: 'Terminal input' });
  await expect.element(terminal).toBeVisible();
  await page.viewport(700, 900);
  await expect.element(terminal).toBeVisible();
  await expect.element(editor).not.toBeVisible();

  opened.bridge.updateEvents.downloaded({ version: '9.9.9' });
  const stack = page.getByRole('region', { name: 'Notifications', exact: true });
  await expect
    .element(stack.getByText('Version 9.9.9 ready to install', { exact: true }))
    .toBeVisible();
  await stack.getByRole('button', { name: 'Relaunch', exact: true }).click();
  const pending = stack
    .getByRole('dialog')
    .filter({ hasText: 'Relaunching to install the update…' });
  await expect.element(pending).toBeVisible();
  const originalNotice = pending.element();
  const remains = () => {
    expect(pending.element()).toBe(originalNotice);
    expect(pending.getByRole('button').elements()).toEqual(
      pending.getByRole('button', { name: 'Copy message', exact: true }).elements(),
    );
    expect(opened.bridge.requests.relaunchNow).toBe(1);
  };
  remains();
  await editorButton.click();
  await expect.element(editor).toBeVisible();
  await expect.element(pending).toBeVisible();
  remains();
  await page.viewport(1440, 900);
  await expect.element(terminal).toBeVisible();
  await expect.element(editor).toBeVisible();
  await expect.element(pending).toBeVisible();
  remains();
  opened.sendMenuAction('move-terminal');
  const terminalPane = terminal.element().closest('[data-slot="pane-card"]');
  if (terminalPane === null) throw new Error('The terminal has no pane');
  const editorPane = page.getByRole('region', { name: 'pane 1', exact: true });
  await expect
    .poll(
      () =>
        terminalPane.getBoundingClientRect().left >=
        editorPane.element().getBoundingClientRect().right,
    )
    .toBe(true);
  await expect.element(pending).toBeVisible();
  remains();
  opened.sendMenuAction('move-terminal');
  await expect
    .poll(
      () =>
        terminalPane.getBoundingClientRect().top >=
        editorPane.element().getBoundingClientRect().bottom,
    )
    .toBe(true);
  await expect.element(pending).toBeVisible();
  remains();
  attempt.resolve({ ok: true, status: 'not-pending' });
  await expect.element(pending).not.toBeInTheDocument();
});
