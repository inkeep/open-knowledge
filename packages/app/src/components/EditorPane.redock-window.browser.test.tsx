import { expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { trackedTerminalPaneAnswers } from '@/cloud-web/desktop-window/terminal-pane-answers.test-helper';
import { BRAIN_OPEN, setBrainOpenState } from '@/lib/brain-open-store';
import { openPaneDocument, openPaneWindow, paneButton, paneUnit } from './pane-window.test-helper';

test('dragging Terminal below Agents keeps the same session', async () => {
  const { terminal, requests } = trackedTerminalPaneAnswers();
  await openPaneWindow({ terminal });
  await openPaneDocument();
  await paneButton('Agents').click();
  await paneButton('Terminal').click();
  const input = page.getByRole('textbox', { name: 'Terminal input' });
  await expect.element(input).toBeVisible();
  const originalInput = input.element();
  const tab = page.getByRole('tablist', { name: 'Terminal sessions' }).getByRole('tab');
  await expect.element(tab).toBeVisible();
  const originalTab = tab.element();
  expect(requests.create).toHaveLength(1);
  expect(requests.start).toEqual(['pane-terminal-1']);
  const handle = paneUnit('terminal').querySelector('[data-dock-handle]');
  if (handle === null) throw new Error('Terminal has no draggable header');
  const rect = handle.getBoundingClientRect();
  const y = rect.top + rect.height / 2;
  let x = rect.right - 1;
  while (x > rect.left) {
    const hit = document.elementFromPoint(x, y);
    if (
      hit !== null &&
      handle.contains(hit) &&
      hit.closest('button, [role="tab"], [role="button"]') === null
    )
      break;
    x -= 1;
  }
  expect(x).toBeGreaterThan(rect.left);
  const agents = paneUnit('agents').getBoundingClientRect();
  expect(paneUnit('terminal').getBoundingClientRect().top).toBeLessThan(agents.bottom);
  await userEvent.pointer([
    { keys: '[MouseLeft>]', coords: { x, y } },
    { coords: { x: agents.x + agents.width / 2, y: agents.bottom - agents.height / 5 } },
  ]);
  await expect
    .poll(() => document.querySelector('[data-dock-drag-chip]')?.textContent)
    .toBe('Terminal');
  await userEvent.pointer({ keys: '[/MouseLeft]' });
  await expect
    .poll(() => {
      const terminalBox = paneUnit('terminal').getBoundingClientRect();
      const agentsBox = paneUnit('agents').getBoundingClientRect();
      return (
        terminalBox.top >= agentsBox.bottom &&
        Math.abs(terminalBox.left - agentsBox.left) <= 1 &&
        Math.abs(terminalBox.width - agentsBox.width) <= 1
      );
    })
    .toBe(true);
  await expect.element(input).toBeVisible();
  expect(input.element()).toBe(originalInput);
  expect(tab.element()).toBe(originalTab);
  expect(requests.create).toHaveLength(1);
  expect(requests.start).toEqual(['pane-terminal-1']);
  expect(requests.adopt).toEqual([]);
});

test('an unavailable page action explains its hold and a drag from it leaves the dock in place', async ({
  onTestFinished,
}) => {
  await openPaneWindow();
  await openPaneDocument();
  await paneButton('Agents').click();
  const actions = page.getByRole('group', { name: 'pane 1 note' });
  const properties = actions.getByRole('button', { name: 'Add properties' });
  await expect.element(properties).toBeEnabled();
  onTestFinished(() => setBrainOpenState(BRAIN_OPEN));
  setBrainOpenState({ phase: 'checking', done: 0, total: 1 });
  properties.element().focus();
  await expect.element(properties).toHaveFocus();
  await expect
    .element(properties)
    .toHaveAccessibleDescription('Finishing opening. You can edit in a few seconds.');
  await userEvent.keyboard('{Enter}');
  const input = page.getByRole('textbox', { name: 'New property name' });
  expect(input.query()).toBeNull();
  const editor = paneUnit('editor').getBoundingClientRect();
  const agents = paneUnit('agents').getBoundingClientRect();
  const box = properties.element().getBoundingClientRect();
  await userEvent.pointer([
    { keys: '[MouseLeft>]', coords: { x: box.left + box.width / 2, y: box.top + box.height / 2 } },
    { coords: { x: agents.x + agents.width / 2, y: agents.bottom - agents.height / 5 } },
    { keys: '[/MouseLeft]' },
  ]);
  expect(paneUnit('editor').getBoundingClientRect().toJSON()).toEqual(editor.toJSON());
  setBrainOpenState(BRAIN_OPEN);
  await properties.click();
  await expect.element(input).toBeVisible();
});
