import { cleanup, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { EditorPaneState } from '@/editor/editor-panes';
import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';

const pane: EditorPaneState = {
  id: 'pane-a',
  openTabs: ['docs/a'],
  pinnedTabIds: [],
  activeTabId: 'docs/a',
  previewTabId: null,
  newTabIds: [],
  activeNewTabId: null,
  activeTarget: { kind: 'doc', target: 'docs/a', documentPath: 'docs/a' },
  size: 100,
};
let tabSessionLoaded = false;

vi.doMock('@/editor/DocumentContext', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    useDocumentContext: () => ({
      focusPane: () => {},
      focusedPaneId: pane.id,
      moveTabToPane: () => {},
      openTarget: () => {},
      openTargetInPane: () => {},
      panes: [pane],
      reorderTabsInPane: () => {},
      resizePanes: () => {},
      splitTab: () => pane.id,
      tabSessionLoaded,
      visibleTabIdsByPane: new Map([[pane.id, pane.openTabs]]),
    }),
  };
});

vi.doMock('./EditorTabs', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    EditorTabs: ({ paneId }: { paneId: string; leading?: ReactNode; trailing?: ReactNode }) => (
      <div data-editor-pane-tabs={paneId} />
    ),
  };
});

const { EditorWorkspace } = await import('./EditorWorkspace');

function workspace() {
  return (
    <EditorWorkspace
      renderHeader={(tabs) => <header data-testid="main-editor-header">{tabs}</header>}
      renderPane={({ pane }) => <div data-testid={`pane-body-${pane.id}`} />}
    />
  );
}

afterEach(() => {
  cleanup();
  tabSessionLoaded = false;
  Reflect.deleteProperty(window, 'okDesktop');
});

describe('EditorWorkspace in a desktop main window', () => {
  test('does not paint a temporary desktop pane layout before session restore settles', () => {
    Object.defineProperty(window, 'okDesktop', {
      configurable: true,
      value: { windowKind: 'main', config: {} },
    });
    tabSessionLoaded = false;

    const view = render(workspace());

    expect(screen.getByTestId('main-editor-header').children).toHaveLength(0);
    expect(view.container.querySelector('[data-editor-workspace-pending]')).toBeTruthy();
    expect(view.container.querySelector('[data-editor-pane-id]')).toBeNull();

    tabSessionLoaded = true;
    view.rerender(workspace());

    expect(view.container.querySelector('[data-editor-workspace-pending]')).toBeNull();
    expect(view.container.querySelector('[data-editor-pane-id="pane-a"]')).toBeTruthy();
  });
});
