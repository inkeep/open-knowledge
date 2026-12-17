import * as actualLinguiMacro from '@lingui/react/macro';
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { type ReactNode, useState } from 'react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { resetBrainApiReportsForTests } from '@/lib/brain-api-support';
import { renderLinguiTemplate } from '@/test-utils/lingui-mock';
import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';

vi.doMock('@lingui/react/macro', () => ({
  ...actualLinguiMacro,
  Trans: ({ children }: { children?: ReactNode }) => <>{children}</>,
  Plural: ({ value, one, other }: { value: number; one: string; other: string }) => (
    <>{(value === 1 ? one : other).replace('#', String(value))}</>
  ),
  useLingui: () => ({ t: renderLinguiTemplate }),
}));

vi.doMock('@/components/NewItemDialog', () => ({ NewItemDialog: () => null }));
vi.doMock('@/components/CreateBrainDialog', () => ({ CreateBrainDialog: () => null }));
vi.doMock('@/components/ReportBugDialog', () => ({ ReportBugDialog: () => null }));
vi.doMock('@/components/BugReportHistoryDialog', () => ({ default: () => null }));
vi.doMock('@/components/FeedbackFormDialog', () => ({ FeedbackFormDialog: () => null }));

const pageList = pageListDouble({ pages: new Set(['arch-notes']) });
vi.doMock('@/components/PageListContext', () => ({ usePageList: () => pageList }));

const documentContext = {
  activePath: 'docs/active',
  activeTarget: { kind: 'doc', documentPath: 'docs/active' },
};
vi.doMock('@/editor/DocumentContext', () => ({
  useOpenBlobRunner: () => null,
  useDocumentContext: () => documentContext,
}));

const brain = { rootPath: '/workspace' };
vi.doMock('@/lib/use-brain', () => ({ useBrain: () => brain }));

const installedAgents = {
  states: {
    codex: { installed: false },
    'claude-code': { installed: false },
    cursor: { installed: false },
  },
  refresh: () => {},
};
vi.doMock('./handoff/useInstalledAgents', () => ({ useInstalledAgents: () => installedAgents }));

const handoffDispatch = { dispatch: () => Promise.resolve() };
vi.doMock('./handoff/useHandoffDispatch', () => ({
  buildHandoffInput: () => null,
  useHandoffDispatch: () => handoffDispatch,
}));

vi.doMock('@/components/command-palette-tag-search', () => ({
  TAG_QUERY_PREFIX: 'tag:',
  parseTagPaletteQuery: () => ({ kind: 'normal' }),
  filterTagList: () => [],
  fetchTagsList: vi.fn(() => Promise.resolve([])),
  fetchDocsForTag: vi.fn(() => Promise.resolve([])),
}));

beforeEach(() => {
  window.localStorage.clear();
  window.location.hash = '';
  resetBrainApiReportsForTests();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: undefined,
  });
});

async function renderPaletteOverFocusedRow() {
  globalThis.fetch = vi.fn(() =>
    Promise.resolve(Response.json({ results: [], items: [], truncated: false })),
  ) as never;
  const { CommandPalette } = await import('./CommandPalette');
  function Workspace() {
    const [open, setOpen] = useState(false);
    return (
      <>
        <div role="tree" aria-label="Files">
          <button
            type="button"
            role="treeitem"
            aria-selected="true"
            onKeyDown={(event) => {
              if (event.key === 'k' && event.metaKey) setOpen(true);
            }}
          >
            visible.ts
          </button>
        </div>
        <CommandPalette bridge={null} open={open} onOpenChange={setOpen} />
      </>
    );
  }
  render(<Workspace />);
  const row = screen.getByRole('treeitem', { name: 'visible.ts' });
  row.focus();
  fireEvent.keyDown(row, { key: 'k', metaKey: true });
  const input = await screen.findByPlaceholderText('Search files, folders, or commands');
  await waitFor(() => expect(document.activeElement).toBe(input));
  return { row, input };
}

const paletteClosed = () =>
  expect(screen.queryByPlaceholderText('Search files, folders, or commands')).toBeNull();

test('closing the palette with Escape returns focus to the element focused before it opened', async () => {
  const { row } = await renderPaletteOverFocusedRow();

  await userEvent.keyboard('{Escape}');

  await waitFor(paletteClosed);
  await waitFor(() => expect(document.activeElement).toBe(row));
});

expectPageListDoublesToConform('usePageList');
