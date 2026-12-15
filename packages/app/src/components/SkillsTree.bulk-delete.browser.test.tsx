import type { SkillScope, SkillsListEntry } from '@inkeep/openknowledge-core';
import * as actualLinguiMacro from '@lingui/react/macro';
import { FILE_TREE_TAG_NAME } from '@pierre/trees';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { createElement, type ReactNode, type RefObject, useEffect } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import type { SkillActions } from '@/components/skill-actions';
import { TooltipProvider } from '@/components/ui/tooltip';
import { createEmptyEditorWorkspace } from '@/editor/editor-panes';
import { setBrainRuntime } from '@/lib/runtime-profile';
import type { Notice } from '@/lib/toast';
import { renderLinguiTemplate } from '@/test-utils/lingui-mock';
import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';

const behaviorPath = 'PROJECT/open-knowledge/';
const ordinaryPath = 'PROJECT/tasting/';
const model = {
  focusPath: () => {},
  getFocusedPath: () => null,
  getItem: () => undefined,
  getSelectedPaths: () => [],
  subscribe: () => () => {},
};

vi.doMock('@lingui/react/macro', () => ({
  ...actualLinguiMacro,
  Trans: ({ children }: { children?: ReactNode }) => <>{children}</>,
  useLingui: () => ({ t: renderLinguiTemplate }),
}));
vi.doMock('@pierre/trees/react', () => ({ useFileTree: () => ({ model }) }));
vi.doMock('@/components/OkFileTree', () => ({
  OkFileTree: ({ hostRef }: { hostRef: RefObject<HTMLDivElement | null> }) => {
    useEffect(() => {
      const tree = hostRef.current?.querySelector(FILE_TREE_TAG_NAME);
      if (!tree) return;
      const shadow = tree.shadowRoot ?? tree.attachShadow({ mode: 'open' });
      for (const path of [behaviorPath, ordinaryPath]) {
        const row = document.createElement('div');
        row.setAttribute('data-type', 'item');
        row.setAttribute('data-item-path', path);
        shadow.appendChild(row);
      }
    }, [hostRef]);
    return <div ref={hostRef}>{createElement(FILE_TREE_TAG_NAME)}</div>;
  },
}));
vi.doMock('@/components/SkillBulkDeleteDialog', () => ({
  SkillBulkDeleteDialog: ({ skills }: { skills: readonly SkillsListEntry[] | null }) =>
    skills ? <div data-testid="bulk-delete">{skills.map((s) => s.name).join(',')}</div> : null,
}));
vi.doMock('@/hooks/use-open-skill', () => ({ useOpenSkill: () => () => {} }));
vi.doMock('@/editor/DocumentContext', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/editor/DocumentContext')>()),
  useDocumentContext: () => ({
    getCommittedWorkspace: createEmptyEditorWorkspace,
    remapTabIds: () => {},
  }),
}));
const toastInfo = vi.fn<(notice: Notice) => void>();
vi.doMock('@/lib/toast', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/toast')>();
  return {
    ...actual,
    toast: {
      ...actual.toast,

      show: (notice: Notice) => {
        if (notice.tone === 'info') toastInfo(notice);
        return actual.toast.show(notice);
      },
    },
  };
});

const { SkillsTree } = await import('./SkillsTree');

afterEach(() => {
  cleanup();
  toastInfo.mockClear();
  setBrainRuntime(false);
});

const behaviorSkill: SkillsListEntry = {
  scope: 'project',
  name: 'openknowledge',
  path: '.claude/skills/openknowledge/SKILL.md',
  hosts: ['claude'],
  installed: true,
  managed: true,
};
const ordinarySkill: SkillsListEntry = {
  scope: 'project',
  name: 'tasting',
  path: '.claude/skills/tasting/SKILL.md',
  hosts: ['claude'],
  installed: true,
};

function renderTree() {
  render(
    <TooltipProvider>
      <SkillsTree
        paths={[behaviorPath, ordinaryPath]}
        activePath={undefined}
        initialExpandedPaths={[]}
        onExpandedChange={() => {}}
        sort={() => 0}
        skillByPrefix={
          new Map([
            ['PROJECT/open-knowledge', behaviorSkill],
            ['PROJECT/tasting', ordinarySkill],
          ])
        }
        detectedByPrefix={new Map()}
        groupByPrefix={new Map()}
        labelToScope={new Map<string, SkillScope>([['PROJECT', 'project']])}
        scopeDescription={{ global: 'Global', project: 'Project' }}
        existingNames={{ global: new Set(), project: new Set(['openknowledge', 'tasting']) }}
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
}

async function selectWithMetaClick(paths: readonly string[]) {
  const shadow = await waitFor(() => {
    const root = document.querySelector(FILE_TREE_TAG_NAME)?.shadowRoot;
    expect(root?.querySelectorAll('[data-item-path]').length).toBe(2);
    return root as ShadowRoot;
  });
  for (const path of paths) {
    const row = shadow.querySelector(`[data-item-path="${path}"]`) as HTMLElement;
    row.dispatchEvent(
      new MouseEvent('pointerdown', { bubbles: true, composed: true, button: 0, metaKey: true }),
    );
  }
}

function pressDelete() {
  act(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true }));
  });
}

test('the Delete key opens the bulk delete for ordinary skills of a SQLite or cloud brain', async () => {
  setBrainRuntime(true);
  renderTree();
  await selectWithMetaClick([ordinaryPath]);

  pressDelete();

  expect(screen.getByTestId('bulk-delete').textContent).toBe('tasting');
});

test("the Delete key never sends OpenKnowledge's own skill of a SQLite or cloud project to the bulk delete and says why", async () => {
  setBrainRuntime(true);
  renderTree();
  await selectWithMetaClick([behaviorPath, ordinaryPath]);

  pressDelete();

  expect(screen.queryByTestId('bulk-delete')).toBeNull();
  expect(toastInfo).toHaveBeenCalledWith(
    expect.objectContaining({
      title:
        "OpenKnowledge's own skill can't be deleted with other skills. Use Remove on its own row.",
    }),
  );
});
