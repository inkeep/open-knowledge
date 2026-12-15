import { expect, test } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { primaryModifierKey } from '@/lib/keyboard-shortcuts';
import { openBrainWindow } from './brain-window.test-helper';

test('one Markdown editor toggle switches both panes and reflects the keyboard shortcut', async () => {
  await openBrainWindow({
    viewport: { width: 1440, height: 900 },
    documents: ['first.md', 'second.md'],
  });
  const tree = page.getByRole('tree');
  await tree.getByRole('treeitem', { name: 'first.md', exact: true }).dblClick();
  await tree.getByRole('treeitem', { name: 'second.md', exact: true }).dblClick();
  await page.getByRole('button', { name: 'second.md', exact: true }).click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Move to new pane right' }).click();

  const first = page.getByRole('region', { name: 'pane 1', exact: true });
  const second = page.getByRole('region', { name: 'pane 2', exact: true });
  const toggle = { name: 'Markdown editor', exact: true };
  const firstToggle = page.getByRole('group', { name: 'pane 1 first' }).getByRole('button', toggle);
  const secondToggle = page
    .getByRole('group', { name: 'pane 2 second' })
    .getByRole('button', toggle);
  await expect.element(secondToggle).toBeVisible();
  expect(secondToggle.all()).toHaveLength(1);
  await expect.element(firstToggle).toHaveAttribute('aria-pressed', 'false');
  await expect.element(secondToggle).toHaveAttribute('aria-pressed', 'false');
  await page.getByRole('button', { name: 'first.md', exact: true }).click();
  const group = page.getByRole('group', { name: 'pane 2 second' });
  const newTab = page.getByRole('button', { name: 'New tab', exact: true }).nth(1);
  newTab.element().focus();
  await expect.element(first).toHaveAttribute('aria-current', 'true');
  await userEvent.tab();
  const download = group.getByRole('button', { name: 'Copy page' });
  await expect.element(download).toHaveFocus();
  const modifier = primaryModifierKey();
  await userEvent.keyboard(`{${modifier}>}f{/${modifier}}`);
  const find = second.getByRole('textbox', { name: 'Find', exact: true });
  await expect.element(find).toHaveFocus();
  await userEvent.keyboard('{Escape}');
  download.element().focus();
  await userEvent.tab();
  await expect.element(group.getByRole('button', { name: 'Add properties' })).toHaveFocus();
  await userEvent.tab();
  await expect.element(secondToggle).toHaveFocus();
  for (const control of group.getByRole('button').elements()) {
    expect(getComputedStyle(control).getPropertyValue('-webkit-app-region')).toBe('no-drag');
  }
  await secondToggle.click();

  const source = { name: 'Markdown source', exact: true };
  await expect.element(first.getByRole('textbox', source)).toBeVisible();
  await expect.element(second.getByRole('textbox', source)).toBeVisible();
  await expect.element(firstToggle).toHaveAttribute('aria-pressed', 'true');
  await expect.element(secondToggle).toHaveAttribute('aria-pressed', 'true');
  expect(group.getByRole('button', { name: 'Add properties' }).query()).toBeNull();

  await userEvent.keyboard(`{${modifier}>}{Alt>}m{/Alt}{/${modifier}}`);
  await expect.element(firstToggle).toHaveAttribute('aria-pressed', 'false');
  await expect.element(secondToggle).toHaveAttribute('aria-pressed', 'false');
  await expect.element(page.getByRole('textbox', source)).not.toBeInTheDocument();
});

test('a disconnected page can leave Markdown but needs a connection to enter it again', async () => {
  await openBrainWindow({
    viewport: { width: 1440, height: 900 },
    documents: ['offline.md'],
  });
  await page.getByRole('treeitem', { name: 'offline.md', exact: true }).dblClick();
  const toggle = page.getByRole('button', { name: 'Markdown editor', exact: true });
  await expect.element(toggle).not.toHaveAttribute('aria-disabled', 'true');
  await toggle.hover();
  const tooltip = page.getByRole('tooltip');
  const shortcut = primaryModifierKey() === 'Meta' ? '⌥⌘ M' : 'Ctrl Alt M';
  await expect.element(tooltip).toHaveTextContent(`Markdown editor ${shortcut}`);
  await toggle.click();
  const source = page.getByRole('textbox', { name: 'Markdown source', exact: true });
  await expect.element(source).toBeVisible();

  const provider = window.__activeProvider;
  if (!provider) throw new Error('The active document has no collaboration provider');
  const socket = provider.configuration.websocketProvider;
  expect(provider.isSynced).toBe(true);
  socket.disconnect();
  expect(socket.status).toBe('disconnected');

  await expect.element(toggle).toHaveAttribute('aria-pressed', 'true');
  await expect.element(toggle).not.toHaveAttribute('aria-disabled', 'true');
  await toggle.click();
  await expect.element(source).not.toBeInTheDocument();
  await expect.element(toggle).toHaveAttribute('aria-pressed', 'false');
  await expect.element(toggle).toHaveAttribute('aria-disabled', 'true');
  const reason =
    'Source mode requires a live connection — your edits are saved and will appear when you reconnect.';
  await expect.element(toggle).toHaveAccessibleDescription(reason);
  await page.getByRole('button', { name: 'offline.md', exact: true }).hover();
  await toggle.hover();
  await expect.element(tooltip).toHaveTextContent(reason);
  await toggle.click({ force: true });
  expect(toggle.element()).toHaveAttribute('aria-pressed', 'false');
  expect(source.query()).toBeNull();

  const pane = toggle.element().closest<HTMLElement>('[data-editor-pane-tab-group]');
  if (!pane) throw new Error('The toggle has no pane');
  pane.style.maxInlineSize = '240px';
  const more = page.getByRole('button', { name: 'More actions' });
  await more.click();
  const item = page.getByRole('menuitemcheckbox', { name: 'Markdown editor' });
  await expect.element(item).toHaveAccessibleDescription(reason);
  expect(item.element()).toHaveAttribute('aria-disabled', 'true');
  expect(item.element()).not.toBeChecked();
  item.element().focus();
  await userEvent.keyboard('{Enter}');
  expect(source.query()).toBeNull();
  await socket.connect();
  await expect.element(item).not.toHaveAttribute('aria-disabled', 'true');
  await item.click();
  await expect.element(source).toBeVisible();
  await more.click();
  await expect.element(item).toBeChecked();
  await item.click();
  await expect.element(source).not.toBeInTheDocument();
  pane.style.removeProperty('max-inline-size');
  await expect.element(toggle).not.toHaveAttribute('aria-disabled', 'true');
  await toggle.click();
  await expect.element(source).toBeVisible();
});
