import { I18nProvider } from '@lingui/react';
import { act, cleanup, screen } from '@testing-library/react';
import { useEffect, useRef } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { TooltipProvider } from '@/components/ui/tooltip';
import { emitCreateTopLevelFile } from '@/lib/create-file-events';
import { i18n } from '@/lib/i18n';
import { emitLocalMenuAction } from '@/lib/local-menu-action-bus';
import { applyToggleAtEveryWidth } from '@/lib/sidebar-pin-store';
import { render } from '@/test-utils/render-with-queries.test-helper';

vi.mock('@/components/FileTree', () => ({
  FileTree: ({ ref }: { ref?: (handle: unknown) => void }) => {
    const inputRef = useRef<HTMLInputElement>(null);
    useEffect(() => {
      ref?.({
        collapseAll: () => {},
        expandAll: () => {},
        getFolderState: () => ({ folderCount: 0, expandedCount: 0 }),
        isCreationTargetCleared: () => false,
        startCreating: () => inputRef.current?.focus(),
        subscribe: () => () => {},
      });
      return () => ref?.(null);
    }, [ref]);
    return <input ref={inputRef} aria-label="New item name" />;
  },
}));
vi.mock('@/components/ConflictsSection', () => ({ ConflictsSection: () => null }));
vi.mock('@/components/SkillsSidebarSection', () => ({ SkillsSidebarSection: () => null }));
vi.mock(import('@/hooks/use-skills'), async (load) => ({
  ...(await load()),
  useSkills: () => ({
    status: 'ready',
    data: [],
    generation: 0,
    machineError: null,
    machinePending: false,
    refresh: () => {},
  }),
}));
vi.mock('@/components/handoff/OpenInAgentEmptySpaceSubmenu', () => ({
  OpenInAgentEmptySpaceSubmenu: () => null,
}));
vi.mock('@/components/handoff/useHandoffDispatch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/handoff/useHandoffDispatch')>();
  return { ...actual, useHandoffDispatch: () => ({ dispatch: async () => ({ ok: true }) }) };
});
vi.mock('@/components/handoff/useInstalledAgents', () => ({
  useInstalledAgents: () => ({ states: {} }),
}));
vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ activeDocName: null, activeTarget: null }),
  isBlobRunnerNewTabId: () => false,
}));
vi.mock('@/lib/use-brain', () => ({
  useBrain: () => ({ contentDir: '/brains/notes', pathSeparator: '/' }),
}));

const { FileSidebar } = await import('./FileSidebar');
const { FileSidebarProvider } = await import('./FileSidebarProvider');

beforeEach(() => {
  localStorage.clear();
  applyToggleAtEveryWidth('left', 'collapsed');
});

afterEach(() => {
  cleanup();
  localStorage.clear();
});

test.each([
  { name: 'a new file link', start: () => emitCreateTopLevelFile() },
  { name: 'a new folder link', start: () => emitCreateTopLevelFile({ kind: 'folder' }) },
  { name: 'the New file menu item', start: () => emitLocalMenuAction('new-doc') },
  { name: 'the New folder menu item', start: () => emitLocalMenuAction('new-folder') },
])('$name opens a closed Files sidebar so the item can be named', async ({ start }) => {
  render(
    <I18nProvider i18n={i18n}>
      <TooltipProvider>
        <FileSidebarProvider>
          <FileSidebar />
        </FileSidebarProvider>
      </TooltipProvider>
    </I18nProvider>,
  );
  const sidebar = document.getElementById('app-file-sidebar');
  const input = await screen.findByLabelText('New item name');
  expect(sidebar).toHaveProperty('inert', true);

  await act(async () => start());

  expect(sidebar).toHaveProperty('inert', false);
  expect(document.activeElement).toBe(input);
});
