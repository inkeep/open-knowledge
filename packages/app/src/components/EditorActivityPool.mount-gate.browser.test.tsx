import { cleanup, fireEvent } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { __resetRenameSnapshotStore, storeRenameSnapshot } from '@/editor/editor-cache';
import { getCollector } from '@/lib/perf/collector';
import { toast } from '@/lib/toast';
import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';

window.__okPerfOverrides = { LARGE_DOC_CHAR_THRESHOLD: 4 };

interface FakePoolEntry {
  documentPath: string;
  provider: { document: Y.Doc; configuration: { name: string } };
  poolEventId: string;
  lastAccessedAt: number;
}

const poolEntries: FakePoolEntry[] = [];
const suspendedDocs = new Set<string>();

vi.doMock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ poolEntries, serverRestartRecovery: { kind: 'idle' } }),
  useOptionalDocumentContext: () => ({ poolEntries, serverRestartRecovery: { kind: 'idle' } }),
}));
vi.doMock('./PageListContext', () => ({
  usePageList: () => pageListDouble(),
}));
vi.doMock('@/hooks/use-conflicts', () => ({
  useDocConflict: () => null,
  useConflicts: () => ({
    conflicts: [],
    loading: false,
    error: null,
    refresh: () => {},
  }),
}));
vi.doMock('@/editor/TiptapEditor', () => ({
  TiptapEditor: ({ provider }: { provider: FakePoolEntry['provider'] }) => {
    if (suspendedDocs.has(provider.configuration.name)) throw new Promise(() => {});
    return <div data-testid="tiptap-editor" />;
  },
}));
vi.doMock('@/editor/SourceEditor', () => ({
  SourceEditor: () => <div data-testid="source-editor" />,
}));
vi.doMock('./DocumentBoundary', () => ({
  DocumentBoundary: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.doMock('./DocumentErrorBoundary', () => ({
  DocumentErrorBoundary: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.doMock('./DiffViewBoundary', () => ({ DiffViewBoundary: () => <div /> }));
vi.doMock('./EditorSkeleton', () => ({ EditorSkeleton: () => <div data-testid="skeleton" /> }));
vi.doMock('./PageHeader', () => ({ PageHeader: () => <div /> }));
vi.doMock('./PropertyPanel', () => ({ PropertyPanel: () => <div /> }));

const { EditorActivityPool } = await import('./EditorActivityPool');

function makeEntry(documentPath: string, lastAccessedAt: number): FakePoolEntry {
  const document = new Y.Doc();
  document.getText('source').insert(0, 'a body long enough to pass the threshold');
  return {
    documentPath,
    provider: { document, configuration: { name: documentPath } },
    poolEventId: `pool-${documentPath}`,
    lastAccessedAt,
  };
}

function deferMountMark(documentPath: string): Record<string, unknown> | undefined {
  const marks = getCollector()
    ?.marks.toArray()
    .filter(
      (m) => m.name === 'ok/activity/defer-mount' && m.properties?.documentPath === documentPath,
    );
  return marks?.[marks.length - 1]?.properties;
}

function Pool({ isSourceMode, activePath }: { isSourceMode: boolean; activePath: string }) {
  return (
    <EditorActivityPool activePath={activePath} isSourceMode={isSourceMode} onRecycle={() => {}} />
  );
}

describe('ActivityEntry — mount gate reads the effective mode', () => {
  beforeEach(() => {
    poolEntries.length = 0;
    poolEntries.push(makeEntry('doc-active', 2), makeEntry('doc-hidden', 1));
    getCollector()?.reset();
    suspendedDocs.clear();
    __resetRenameSnapshotStore();
  });

  afterEach(() => {
    cleanup();
    for (const entry of poolEntries) entry.provider.document.destroy();
    poolEntries.length = 0;
    suspendedDocs.clear();
    __resetRenameSnapshotStore();
  });

  test('a global flip to source does not mount the source editor in a hidden entry', () => {
    const { rerender } = render(<Pool isSourceMode={false} activePath="doc-active" />);
    expect(deferMountMark('doc-hidden')?.renderSource).toBe(false);

    rerender(<Pool isSourceMode activePath="doc-active" />);

    expect(deferMountMark('doc-active')?.renderSource).toBe(true);
    expect(deferMountMark('doc-hidden')?.renderSource).toBe(false);
    expect(deferMountMark('doc-hidden')?.isSourceMode).toBe(false);
  });

  test('a global flip to visual does not mount the visual editor in a hidden source entry', () => {
    const { rerender } = render(<Pool isSourceMode activePath="doc-active" />);
    expect(deferMountMark('doc-hidden')?.renderVisual).toBe(false);

    rerender(<Pool isSourceMode={false} activePath="doc-active" />);

    expect(deferMountMark('doc-active')?.renderVisual).toBe(true);
    expect(deferMountMark('doc-hidden')?.renderVisual).toBe(false);
  });

  test('re-activating the hidden entry adopts the current global mode', () => {
    const { rerender } = render(<Pool isSourceMode={false} activePath="doc-active" />);
    rerender(<Pool isSourceMode activePath="doc-active" />);
    expect(deferMountMark('doc-hidden')?.renderSource).toBe(false);

    rerender(<Pool isSourceMode activePath="doc-hidden" />);
    expect(deferMountMark('doc-hidden')?.renderSource).toBe(true);
  });

  test('only the focused visible warm handoff owns body input', () => {
    for (const entry of poolEntries) {
      suspendedDocs.add(entry.documentPath);
      storeRenameSnapshot(entry.documentPath, {
        html: `<p>${entry.documentPath}</p>`,
        scrollTop: 0,
        selection: null,
      });
    }
    const warning = vi.spyOn(toast, 'show');
    try {
      const { rerender } = render(
        <EditorActivityPool
          activePath="doc-active"
          focusedPath="doc-active"
          visiblePaths={new Set(['doc-active', 'doc-hidden'])}
          isSourceMode={false}
          onRecycle={() => {}}
        />,
      );
      expect(document.querySelectorAll('.tiptap-editor[aria-busy="true"]')).toHaveLength(2);
      fireEvent.keyDown(document.body, { key: 'x' });
      expect(warning.mock.calls.filter(([notice]) => notice.tone === 'warning')).toHaveLength(1);
      rerender(
        <EditorActivityPool
          activePath="doc-active"
          focusedPath="doc-hidden"
          visiblePaths={new Set(['doc-active', 'doc-hidden'])}
          isSourceMode={false}
          onRecycle={() => {}}
        />,
      );
      fireEvent.keyDown(document.body, { key: 'y' });
      expect(warning.mock.calls.filter(([notice]) => notice.tone === 'warning')).toHaveLength(2);
    } finally {
      warning.mockRestore();
      toast.clearAll();
    }
  });

  test('renders document toolbar chrome in every visible split-pane host', () => {
    poolEntries.push(makeEntry('doc-third', 0));
    const activityHosts = new Map(
      poolEntries.map(({ documentPath }) => [documentPath, document.createElement('div')]),
    );

    render(
      <EditorActivityPool
        activePath="doc-active"
        visiblePaths={new Set(['doc-active', 'doc-hidden', 'doc-third'])}
        activityHosts={activityHosts}
        isSourceMode={false}
        onRecycle={() => {}}
        renderToolbar={(documentPath) => <div data-testid={`toolbar-${documentPath}`} />}
      />,
    );

    for (const [documentPath, host] of activityHosts) {
      expect(host.querySelector(`[data-testid="toolbar-${documentPath}"]`)).not.toBeNull();
    }
  });
});

expectPageListDoublesToConform('usePageList');
