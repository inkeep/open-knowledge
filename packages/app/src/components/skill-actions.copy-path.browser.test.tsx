import type { SkillsListEntry } from '@inkeep/openknowledge-core';
import { I18nProvider } from '@lingui/react';
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNotices } from '@/components/ui/base-toast.test-helper';
import { i18n } from '@/lib/i18n';
import { toast } from '@/lib/toast';
import { type SkillActions, SkillFileContextMenuItems } from './skill-actions';
import { Button } from './ui/base-button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from './ui/base-dropdown-menu';

const FULL_PATH = '/Users/sam/acme/.claude/skills/release-notes/references/style.md';
const RELATIVE_PATH = '.claude/skills/release-notes/references/style.md';

const skill = {
  scope: 'project',
  name: 'release-notes',
  path: '.claude/skills/release-notes/SKILL.md',
  absolutePath: '/Users/sam/acme/.claude/skills/release-notes/SKILL.md',
  installed: true,
  hosts: ['claude'],
} as SkillsListEntry;

afterEach(() => {
  toast.clearAll();
  cleanup();
  vi.restoreAllMocks();
});

function mountFileMenu() {
  const actions = {
    requestFileRename: vi.fn(),
    requestFileDelete: vi.fn(),
  } as unknown as SkillActions;
  render(
    <I18nProvider i18n={i18n}>
      <DropdownMenu>
        <DropdownMenuTrigger render={<Button />}>Actions</DropdownMenuTrigger>
        <DropdownMenuContent>
          <SkillFileContextMenuItems
            skill={skill}
            filePath="references/style.md"
            actions={actions}
          />
        </DropdownMenuContent>
      </DropdownMenu>
      <BaseToaster />
    </I18nProvider>,
  );
}

async function openCopyPath(): Promise<HTMLElement> {
  await userEvent.click(screen.getByRole('button', { name: 'Actions' }));
  await userEvent.click(await screen.findByRole('menuitem', { name: 'Copy path' }));
  const submenu = await vi.waitFor(() => {
    const [, opened] = screen.getAllByRole('menu');
    if (opened === undefined) throw new Error('the Copy path submenu did not open');
    return opened;
  });
  await within(submenu).findByRole('menuitem', { name: 'Full path' });
  return submenu;
}

describe('Copy path in a skill file menu', () => {
  test('offers the full and the relative path under "Copy path"', async () => {
    mountFileMenu();

    const submenu = await openCopyPath();

    expect(
      within(submenu)
        .getAllByRole('menuitem')
        .map((item) => item.textContent),
    ).toEqual(['Full path', 'Relative path']);
  });

  test('Full path copies the file path and the toast shows it', async () => {
    const written = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue();
    mountFileMenu();

    await userEvent.click(
      within(await openCopyPath()).getByRole('menuitem', { name: 'Full path' }),
    );

    await vi.waitFor(() =>
      expect(shownNotices()).toEqual([
        { type: 'success', title: 'Full path copied', description: FULL_PATH },
      ]),
    );
    expect(written.mock.calls).toEqual([[FULL_PATH]]);
  });

  test('a refused copy of the relative path says so in a red toast', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(document, 'execCommand').mockReturnValue(false);
    const written = vi
      .spyOn(navigator.clipboard, 'writeText')
      .mockRejectedValue(new DOMException('Write permission denied.', 'NotAllowedError'));
    mountFileMenu();

    await userEvent.click(
      within(await openCopyPath()).getByRole('menuitem', { name: 'Relative path' }),
    );

    await vi.waitFor(() =>
      expect(shownNotices()).toEqual([
        { type: 'error', title: "Couldn't copy the relative path", description: null },
      ]),
    );
    expect(written.mock.calls).toEqual([[RELATIVE_PATH]]);
  });
});
