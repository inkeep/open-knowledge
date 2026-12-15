import type { SkillsListEntry } from '@inkeep/openknowledge-core';
import { cleanup, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { setBrainRuntime } from '@/lib/runtime-profile';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { type SkillActions, SkillManagedContextMenuItems } from './skill-actions';
import { Button } from './ui/base-button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from './ui/base-dropdown-menu';

afterEach(() => {
  cleanup();
  setBrainRuntime(false);
});

const behaviorSkill = {
  scope: 'project',
  name: 'openknowledge',
  path: '.claude/skills/openknowledge/SKILL.md',
  installed: true,
  hosts: ['claude'],
  managed: true,
} as SkillsListEntry;

async function menu(skill: SkillsListEntry) {
  const actions = {
    installingName: null,
    requestDelete: vi.fn(),
  } as unknown as SkillActions;
  renderWithI18n(
    <DropdownMenu open>
      <DropdownMenuTrigger render={<Button />}>Actions</DropdownMenuTrigger>
      <DropdownMenuContent>
        <SkillManagedContextMenuItems skill={skill} actions={actions} />
      </DropdownMenuContent>
    </DropdownMenu>,
  );
  await screen.findByRole('menu');
}

test('the behavior skill row of a SQLite or cloud brain offers Remove and no Install', async () => {
  setBrainRuntime(true);
  await menu(behaviorSkill);
  expect(screen.getByRole('menuitem', { name: 'Copy path' })).toBeTruthy();
  expect(screen.getByRole('menuitem', { name: 'Remove' })).toBeTruthy();
  expect(screen.queryByRole('menuitem', { name: 'Delete' })).toBeNull();
  expect(screen.queryByRole('menuitem', { name: 'Install' })).toBeNull();
});
