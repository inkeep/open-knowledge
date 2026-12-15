import type { SkillsListEntry } from '@inkeep/openknowledge-core';
import { cleanup, screen, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import { serveDeviceSkills } from '@/lib/device-skills.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { ContextMenu, ContextMenuContent, ContextMenuTrigger } from './ui/base-context-menu';

vi.mock('./handoff/useInstalledAgents', () => ({ useInstalledAgents: () => ({ states: {} }) }));
vi.mock('./handoff/useHandoffDispatch', () => ({
  buildSkillHandoffInput: () => null,
  useHandoffDispatch: () => ({ dispatch: async () => ({ ok: true as const }) }),
}));

const { SkillContextMenuItems, SkillFileContextMenuItems } = await import('./skill-actions');
type SkillActions = import('./skill-actions').SkillActions;

const brainSkill: SkillsListEntry = {
  scope: 'project',
  name: 'release-notes',
  path: '.claude/skills/release-notes/SKILL.md',
  installed: true,
  hosts: ['claude'],
};

const CHANGES = /^(Duplicate|Rename|Delete|New file|Install|Move to)/;

afterEach(() => {
  cleanup();
  setBrowserBrainId(null);
});

async function openTabMenuAs(
  role: 'viewer' | 'editor',
  items: (actions: SkillActions) => ReactNode,
): Promise<string[]> {
  setBrowserBrainId('11111111-2222-4333-8444-555555555555');
  bindBrowserBrainPrincipal(brainPrincipalFor(role));
  const actions = {} as SkillActions;
  renderWithI18n(
    <ContextMenu>
      <ContextMenuTrigger render={<span />}>release-notes tab</ContextMenuTrigger>
      <ContextMenuContent>{items(actions)}</ContextMenuContent>
    </ContextMenu>,
  );
  await userEvent.click(screen.getByText('release-notes tab'), { button: 'right' });
  const menu = await screen.findByRole('menu');
  return within(menu)
    .getAllByRole('menuitem')
    .map((item) => item.textContent ?? '');
}

const skillTab = (actions: SkillActions) => (
  <SkillContextMenuItems
    skill={brainSkill}
    actions={actions}
    existingNames={new Set()}
    menuKind="context"
  />
);

const bundleFileTab = (actions: SkillActions) => (
  <SkillFileContextMenuItems
    skill={brainSkill}
    filePath="references/style.md"
    actions={actions}
    menuKind="context"
  />
);

const globalSkillTab = (actions: SkillActions) => (
  <SkillContextMenuItems
    skill={{ ...brainSkill, scope: 'global', path: '~/.claude/skills/release-notes/SKILL.md' }}
    actions={actions}
    existingNames={new Set()}
    menuKind="context"
  />
);

describe('the right-click menu on a global skill tab for each brain role', () => {
  beforeEach(() => {
    serveDeviceSkills();
  });

  test('a Brain Viewer keeps changes to the machine skill but cannot move it into the brain', async () => {
    const items = await openTabMenuAs('viewer', globalSkillTab);

    expect(items).toEqual(expect.arrayContaining(['Duplicate', 'Rename', 'Delete']));
    expect(items).not.toContain('Move to Brain');
  });

  test('a Brain Editor can move the machine skill into the brain', async () => {
    const items = await openTabMenuAs('editor', globalSkillTab);

    expect(items).toContain('Move to Brain');
  });
});

describe('the right-click menu on the Global openknowledge-write-skill added from Explore', () => {
  const writeSkillTab = (actions: SkillActions) => (
    <SkillContextMenuItems
      skill={{
        ...brainSkill,
        scope: 'global',
        name: 'openknowledge-write-skill',
        path: '~/.agents/skills/openknowledge-write-skill/SKILL.md',
      }}
      actions={actions}
      existingNames={new Set()}
      menuKind="context"
    />
  );

  test('offers Rename and Delete but not the scope move or a duplicate under its reserved name', async () => {
    serveDeviceSkills();
    const items = await openTabMenuAs('editor', writeSkillTab);

    expect(items).toEqual(expect.arrayContaining(['Rename', 'Delete']));
    expect(items).not.toContain('Move to Brain');
    expect(items).not.toContain('Duplicate');
  });
});

describe('the right-click menu on a project skill tab for each project role', () => {
  test('a Brain Viewer can copy the path but is offered nothing that changes the skill', async () => {
    const items = await openTabMenuAs('viewer', skillTab);

    expect(items).toContain('Copy path');
    expect(items.filter((item) => CHANGES.test(item))).toEqual([]);
  });

  test('a Brain Editor can duplicate, rename, add a file to and delete the skill', async () => {
    const items = await openTabMenuAs('editor', skillTab);

    expect(items).toEqual(
      expect.arrayContaining(['Copy path', 'Duplicate', 'Rename', 'New file', 'Delete']),
    );
  });

  test('a Brain Viewer can copy a bundle file path but not rename or delete the file', async () => {
    const items = await openTabMenuAs('viewer', bundleFileTab);

    expect(items).toContain('Copy path');
    expect(items.filter((item) => CHANGES.test(item))).toEqual([]);
  });

  test('a Brain Editor can rename and delete a bundle file', async () => {
    const items = await openTabMenuAs('editor', bundleFileTab);

    expect(items).toEqual(expect.arrayContaining(['Copy path', 'Rename', 'Delete']));
  });
});
