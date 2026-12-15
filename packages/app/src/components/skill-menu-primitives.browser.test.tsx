import { cleanup, screen } from '@testing-library/react';
import { afterEach, expect, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { SkillMenuItem } from './skill-menu-primitives';
import { Button } from './ui/base-button';
import { ContextMenu, ContextMenuContent, ContextMenuTrigger } from './ui/base-context-menu';
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from './ui/base-dropdown-menu';

afterEach(cleanup);

test('a dropdown skill menu item renders as the dropdown kit item', async () => {
  renderWithI18n(
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button />}>Actions</DropdownMenuTrigger>
      <DropdownMenuContent>
        <SkillMenuItem menuKind="dropdown">Rename</SkillMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>,
  );
  await userEvent.click(screen.getByRole('button', { name: 'Actions' }));

  const item = await screen.findByRole('menuitem', { name: 'Rename' });
  expect(item).toHaveAttribute('data-slot', 'dropdown-menu-item');
});

test('a context skill menu item renders as the context menu kit item', async () => {
  renderWithI18n(
    <ContextMenu>
      <ContextMenuTrigger render={<div />}>Skill row</ContextMenuTrigger>
      <ContextMenuContent>
        <SkillMenuItem menuKind="context">Rename</SkillMenuItem>
      </ContextMenuContent>
    </ContextMenu>,
  );
  await userEvent.click(screen.getByText('Skill row'), { button: 'right' });

  const item = await screen.findByRole('menuitem', { name: 'Rename' });
  expect(item).toHaveAttribute('data-slot', 'context-menu-item');
});
