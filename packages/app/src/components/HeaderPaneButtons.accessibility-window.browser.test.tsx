import axe from 'axe-core';
import { expect, onTestFinished, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { trackedTerminalPaneAnswers } from '@/cloud-web/desktop-window/terminal-pane-answers.test-helper';
import { accessibilityNodes } from '@/test-utils/chromium-accessibility.test-helper';
import { openPaneWindow, paneButton } from './pane-window.test-helper';

async function expectPaneAccessibilityTree(pressed: {
  readonly agents: boolean;
  readonly terminal: boolean;
}) {
  const nodes = await accessibilityNodes();
  const group = nodes.find((node) => node.role?.value === 'group' && node.name?.value === 'Panels');
  expect(group).toBeDefined();
  const buttons = nodes.filter(
    (node) => node.parentId === group?.nodeId && node.role?.value === 'button',
  );
  expect(
    buttons.map((node) => ({
      name: node.name?.value,
      pressed: node.properties?.find((property) => property.name === 'pressed')?.value.value,
    })),
  ).toEqual([
    { name: 'Terminal', pressed: String(pressed.terminal) },
    { name: 'Agents', pressed: String(pressed.agents) },
  ]);
  const resources = nodes.find(
    (node) => node.role?.value === 'button' && node.name?.value === 'Resources',
  );
  expect(resources).toBeDefined();
  expect(resources?.properties?.some((property) => property.name === 'pressed')).toBe(false);
}

test('the shell pane controls follow keyboard order, show the Agents shortcut, and expose toggle states to Chromium', async () => {
  const previousPlatform = Object.getOwnPropertyDescriptor(navigator, 'platform');
  Object.defineProperty(navigator, 'platform', { configurable: true, value: 'MacIntel' });
  onTestFinished(() => {
    if (previousPlatform === undefined) Reflect.deleteProperty(navigator, 'platform');
    else Object.defineProperty(navigator, 'platform', previousPlatform);
  });
  const { terminal } = trackedTerminalPaneAnswers();
  await openPaneWindow({ terminal });
  const resources = page
    .getByRole('banner')
    .getByRole('button', { name: 'Resources', exact: true });
  resources.element().focus();
  await expect.element(resources).toHaveFocus();
  await userEvent.tab();
  await expect.element(paneButton('Terminal')).toHaveFocus();
  await userEvent.tab();
  const agents = paneButton('Agents');
  await expect.element(agents).toHaveFocus();
  await expect.element(agents).toHaveAttribute('aria-describedby');
  const tooltip = page.getByRole('tooltip').filter({ hasText: 'Agents ⌘ L' });
  await expect.element(tooltip).toBeInTheDocument();
  expect(tooltip.element().id).toBe(agents.element().getAttribute('aria-describedby'));
  await expect.element(agents).toHaveAccessibleDescription('Agents Command L');
  const bubble = tooltip.element().closest('[data-slot="tooltip-content"]');
  if (bubble === null) throw new Error('The Agents shortcut has no tooltip bubble');
  await expect.element(bubble).toBeVisible();
  const terminalButton = paneButton('Terminal').element().getBoundingClientRect();
  expect({ width: terminalButton.width, height: terminalButton.height }).toEqual({
    width: 28,
    height: 28,
  });
  const agentsButton = paneButton('Agents').element().getBoundingClientRect();
  expect(agentsButton.height).toBe(28);
  expect(agentsButton.width).toBeGreaterThan(28);
  await expectPaneAccessibilityTree({ agents: false, terminal: false });
  paneButton('Terminal').element().focus();
  await expect.element(paneButton('Terminal')).toHaveFocus();
  await userEvent.keyboard('{Enter}');
  await expect.element(page.getByRole('textbox', { name: 'Terminal input' })).toBeVisible();
  await expectPaneAccessibilityTree({ agents: false, terminal: true });
  await paneButton('Agents').click();
  await expectPaneAccessibilityTree({ agents: true, terminal: true });
  await paneButton('Agents').click();
  await paneButton('Terminal').click();
  await expectPaneAccessibilityTree({ agents: false, terminal: false });
  const group = page.getByRole('group', { name: 'Panels', exact: true });
  const { violations } = await axe.run(group.element());
  expect(violations.map(({ id }) => id)).toEqual([]);
});

test('opening Terminal with a screen reader active exposes the shell prompt in an accessible row', async () => {
  const { terminal } = trackedTerminalPaneAnswers();
  await openPaneWindow({
    terminal,
    members: {
      accessibility: {
        isScreenReaderActive: () => true,
        onScreenReaderChanged: () => () => {},
      },
    },
  });
  await paneButton('Terminal').click();

  const rows = page.getByRole('region', { name: 'Terminal', exact: true }).getByRole('listitem');
  await expect.element(rows.filter({ hasText: '$' })).toBeInTheDocument();
});
