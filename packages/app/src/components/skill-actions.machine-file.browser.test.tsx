import type { SkillsListEntry } from '@inkeep/openknowledge-core';
import { cleanup, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { hideDeviceSkills, serveDeviceSkills } from '@/lib/device-skills.test-helper';
import { setBrainRuntime } from '@/lib/runtime-profile';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { type SkillActions, SkillFileContextMenuItems } from './skill-actions';
import { Button } from './ui/base-button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from './ui/base-dropdown-menu';

afterEach(() => {
  cleanup();
  setBrainRuntime(false);
});

const skill = {
  scope: 'global',
  name: 'pdf',
  path: '.claude/skills/pdf/SKILL.md',
  installed: true,
  hosts: ['claude'],
} as SkillsListEntry;

async function menu() {
  const actions = {
    requestFileRename: vi.fn(),
    requestFileDelete: vi.fn(),
  } as unknown as SkillActions;
  renderWithI18n(
    <DropdownMenu open>
      <DropdownMenuTrigger render={<Button />}>Actions</DropdownMenuTrigger>
      <DropdownMenuContent>
        <SkillFileContextMenuItems skill={skill} filePath="references/guide.md" actions={actions} />
      </DropdownMenuContent>
    </DropdownMenu>,
  );
  await screen.findByRole('menu');
}

test('a machine skill file menu offers Rename beside the other file actions', async () => {
  setBrainRuntime(true);
  serveDeviceSkills();
  await menu();
  expect(screen.getByRole('menuitem', { name: 'Rename' })).toBeTruthy();
  expect(screen.getByRole('menuitem', { name: 'Copy path' })).toBeTruthy();
  expect(screen.getByRole('menuitem', { name: 'Delete' })).toBeTruthy();
});

test('a global skill file menu hides Rename where this machine’s skills cannot be reached', async () => {
  setBrainRuntime(true);
  hideDeviceSkills();
  await menu();
  expect(screen.queryByRole('menuitem', { name: 'Rename' })).toBeNull();
  expect(screen.getByRole('menuitem', { name: 'Copy path' })).toBeTruthy();
});

test('a folder brain global skill file retains Rename in the desktop app', async () => {
  setBrainRuntime(false);
  serveDeviceSkills();
  await menu();
  expect(screen.getByRole('menuitem', { name: 'Rename' })).toBeTruthy();
});
