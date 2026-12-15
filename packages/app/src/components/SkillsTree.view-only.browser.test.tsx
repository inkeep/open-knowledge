import type { SkillsListEntry } from '@inkeep/openknowledge-core';
import { cleanup, screen, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { TooltipProvider } from '@/components/ui/tooltip';
import { createEmptyEditorWorkspace } from '@/editor/editor-panes';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

let contextMenuPath = 'PROJECT/release-notes';

vi.mock('next-themes', () => ({ useTheme: () => ({ resolvedTheme: 'light' }) }));
vi.mock('@pierre/trees/react', () => ({
  useFileTree: () => ({
    model: {
      focusPath: () => {},
      getFocusedPath: () => null,
      getItem: () => undefined,
      getSelectedPaths: () => [],
      subscribe: () => () => {},
    },
  }),
}));
vi.mock('@/components/OkFileTree', () => ({
  OkFileTree: ({
    renderContextMenu,
  }: {
    renderContextMenu: (
      item: { path: string },
      context: { close: (options: { restoreFocus: boolean }) => void },
    ) => ReactNode;
  }) => (
    <div data-testid="skills-tree-host">
      {renderContextMenu({ path: contextMenuPath }, { close: () => {} })}
    </div>
  ),
}));
vi.mock('./handoff/useInstalledAgents', () => ({ useInstalledAgents: () => ({ states: {} }) }));
vi.mock('./handoff/useHandoffDispatch', () => ({
  buildSkillHandoffInput: () => null,
  useHandoffDispatch: () => ({ dispatch: async () => ({ ok: true as const }) }),
}));
vi.mock('@/hooks/use-open-skill', () => ({ useOpenSkill: () => () => {} }));
vi.mock('@/editor/DocumentContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/editor/DocumentContext')>()),
  useDocumentContext: () => ({
    getCommittedWorkspace: createEmptyEditorWorkspace,
    remapTabIds: () => {},
  }),
}));
vi.mock('@/components/SkillBulkDeleteDialog', () => ({ SkillBulkDeleteDialog: () => null }));

const { SkillsTree } = await import('./SkillsTree');
type SkillActions = import('./skill-actions').SkillActions;
type ProvenanceBucket = import('@/lib/skill-provenance-bucket').ProvenanceBucket;

const brainSkill: SkillsListEntry = {
  name: 'release-notes',
  scope: 'project',
  path: '.claude/skills/release-notes/SKILL.md',
  installed: true,
  hosts: ['claude'],
};

const CHANGES = /^(Duplicate|Rename|Delete|New file|Install|Move to)/;

afterEach(() => {
  cleanup();
  setBrowserBrainId(null);
});

function menuItemsAs(role: 'viewer' | 'editor', path: string): string[] {
  const items = menuItemsOrNullAs(role, path);
  if (items === null) throw new Error(`no menu opened on ${path}`);
  return items;
}

function menuItemsOrNullAs(
  role: 'viewer' | 'editor',
  path: string,
  groupByPrefix: ReadonlyMap<string, ProvenanceBucket> = new Map(),
): string[] | null {
  contextMenuPath = path;
  setBrowserBrainId('11111111-2222-4333-8444-555555555555');
  bindBrowserBrainPrincipal(brainPrincipalFor(role));
  renderWithI18n(
    <TooltipProvider>
      <SkillsTree
        paths={['PROJECT/release-notes', 'PROJECT/release-notes/references/style.md']}
        activePath={undefined}
        initialExpandedPaths={[]}
        onExpandedChange={() => {}}
        sort={() => 0}
        skillByPrefix={new Map([['PROJECT/release-notes', brainSkill]])}
        detectedByPrefix={new Map()}
        groupByPrefix={groupByPrefix}
        labelToScope={new Map([['PROJECT', 'project']])}
        scopeDescription={{ global: 'Global', project: 'Project' }}
        existingNames={{ global: new Set(), project: new Set(['release-notes']) }}
        actions={{} as SkillActions}
        onOpenSkillMd={() => {}}
        onOpenFile={() => {}}
        onOpenDetected={() => {}}
        onOpenManaged={() => {}}
        onNewSkill={() => {}}
        onAddSkill={() => {}}
      />
    </TooltipProvider>,
  );
  expect(screen.getByTestId('skills-tree-host')).toBeTruthy();
  const menu = screen.queryByRole('menu');
  if (menu === null) return null;
  return within(menu)
    .getAllByRole('menuitem')
    .map((item) => item.textContent ?? '');
}

function sourceGroup(url: string | null): ReadonlyMap<string, ProvenanceBucket> {
  return new Map([['PROJECT/acme', { kind: 'source', id: 'skills', publisher: 'acme', url }]]);
}

describe('the skills tree right-click menu on a brain source group for a Brain Viewer', () => {
  test('offers View source when the group has a source link', () => {
    expect(
      menuItemsOrNullAs('viewer', 'PROJECT/acme', sourceGroup('https://example.com/acme')),
    ).toEqual(['View source']);
    const menu = screen.getByRole('menu');
    expect(menu).toMatchTextContent('Skills from acme/skills.');
    expect(within(menu).getByText('acme', { exact: true })).toBeVisible();
    expect(within(menu).getByText('skills', { exact: true })).toBeVisible();
  });

  test('opens no menu when the group has nothing a viewer can do', () => {
    expect(menuItemsOrNullAs('viewer', 'PROJECT/acme', sourceGroup(null))).toBeNull();
  });
});

describe('the skills tree right-click menu on a project skill for each project role', () => {
  test('a Brain Viewer can copy the path but is offered nothing that changes it', () => {
    const items = menuItemsAs('viewer', 'PROJECT/release-notes');

    expect(items).toContain('Copy path');
    expect(items.filter((item) => CHANGES.test(item))).toEqual([]);
  });

  test('a Brain Editor can duplicate, rename, add a file to and delete the skill', () => {
    const items = menuItemsAs('editor', 'PROJECT/release-notes');

    expect(items).toEqual(expect.arrayContaining(['Copy path', 'Duplicate', 'Rename', 'Delete']));
  });

  test('a Brain Viewer can copy a bundle file path but not rename or delete the file', () => {
    const items = menuItemsAs('viewer', 'PROJECT/release-notes/references/style.md');

    expect(items).toContain('Copy path');
    expect(items.filter((item) => CHANGES.test(item))).toEqual([]);
  });

  test('a Brain Editor can rename and delete a bundle file', () => {
    const items = menuItemsAs('editor', 'PROJECT/release-notes/references/style.md');

    expect(items).toEqual(expect.arrayContaining(['Copy path', 'Rename', 'Delete']));
  });
});
