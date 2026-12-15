import { expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { CORNER_CHAT_THREAD, openCornerWindow, tabStops } from './corner-stack-window.test-helper';

test('an arriving update toast preserves editor and terminal focus and stays reachable after leaving the terminal', async () => {
  const opened = await openCornerWindow({ terminal: true, thread: CORNER_CHAT_THREAD });
  await page.getByRole('treeitem', { name: 'note.md', exact: true }).click();
  const editorText = page.getByText('A note in this brain.', { exact: true });
  await expect.element(editorText).toBeVisible();
  await editorText.click();
  const editorFocus = document.activeElement;
  const editable = editorText.element().closest('[contenteditable="true"]');
  expect(editable).not.toBeNull();
  expect(editorFocus).toBe(editable);
  const before = tabStops();
  opened.bridge.updateEvents.relaunchFailed({
    version: '9.9.9',
    downloadUrl: 'https://example.test/download',
  });
  const tray = page.getByRole('region', { name: 'Notifications', exact: true });
  const failure = tray.getByRole('dialog').filter({ hasText: "Update to 9.9.9 didn't install." });
  await expect.element(failure).toBeVisible();
  expect(document.activeElement).toBe(editorFocus);
  expect(before.length).toBeGreaterThan(0);
  expect(tabStops({ outside: tray.element() })).toEqual(before);
  await failure.getByRole('button', { name: 'Close toast' }).click();
  await expect.element(failure).not.toBeInTheDocument();
  await page.getByRole('button', { name: 'Terminal', exact: true }).click();
  const terminal = page.getByRole('textbox', { name: 'Terminal input' });
  await expect.element(terminal).toBeVisible();
  await terminal.click();
  await expect.element(terminal).toHaveFocus();
  const terminalFocus = document.activeElement;
  const beforeTerminal = tabStops();
  opened.bridge.updateEvents.relaunchFailed({
    version: '9.9.9',
    downloadUrl: 'https://example.test/download',
  });
  await expect.element(failure).toBeVisible();
  expect(document.activeElement).toBe(terminalFocus);
  expect(tabStops({ outside: tray.element() })).toEqual(beforeTerminal);

  await page.viewport(700, 900);
  await page.getByRole('button', { name: 'Agents', exact: true }).click();
  await expect
    .element(page.getByRole('textbox', { name: 'Message Codex', exact: true }))
    .toHaveFocus();
  await expect
    .element(page.getByRole('button', { name: 'Terminal', exact: true }))
    .toHaveAttribute('aria-pressed', 'false');
  const stops = tabStops({ outside: tray.element() });
  const visited: Element[] = [];
  for (
    let index = 0;
    index <= stops.length && !failure.element().contains(document.activeElement);
    index += 1
  ) {
    await userEvent.tab();
    if (document.activeElement) visited.push(document.activeElement);
  }
  expect(failure.element().contains(document.activeElement)).toBe(true);
  expect(visited).not.toContain(terminalFocus);
});
