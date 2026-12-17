// @vitest-environment jsdom

import { act, cleanup, render } from '@testing-library/react';
import { type ReactNode, StrictMode, useEffect } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { createActivityParks, useActivityPark } from '@/lib/activity-park';

interface FakePoolEntry {
  documentPath: string;
  provider: { document: Y.Doc; configuration: { name: string } };
  poolEventId: string;
  lastAccessedAt: number;
}

interface Body {
  documentPath: string;
}

interface ParkEvent {
  documentPath: string;
  kind: 'park' | 'reclaim';
}

const poolEntries: FakePoolEntry[] = [];
const shownBodies = new Map<string, Body>();
const parkEvents: ParkEvent[] = [];
const bodies = createActivityParks<string, Body>({ capacity: 4, dispose: () => {} });

function ParkedBody({ provider }: { provider: FakePoolEntry['provider'] }) {
  const documentPath = provider.configuration.name;
  const park = useActivityPark(bodies);
  useEffect(() => {
    const reclaimed = park?.reclaim(documentPath);
    if (reclaimed) parkEvents.push({ documentPath, kind: 'reclaim' });
    const body = reclaimed ?? { documentPath };
    shownBodies.set(documentPath, body);
    return () => {
      if (!park) return;
      park.park(documentPath, body);
      parkEvents.push({ documentPath, kind: 'park' });
    };
  }, [park, documentPath]);
  return <div data-testid="tiptap-editor" />;
}

vi.doMock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ poolEntries, serverRestartRecovery: { kind: 'idle' } }),
  useOptionalDocumentContext: () => ({ poolEntries, serverRestartRecovery: { kind: 'idle' } }),
}));
vi.doMock('./PageListContext', () => ({
  usePageList: () => pageListDouble(),
}));
vi.doMock('@/hooks/use-conflicts', () => ({
  useDocConflict: () => null,
  useConflicts: () => ({ conflicts: [], loading: false, error: null, refresh: () => {} }),
}));
vi.doMock('@/editor/TiptapEditor', () => ({ TiptapEditor: ParkedBody }));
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
  document.getText('source').insert(0, 'A short body.');
  return {
    documentPath,
    provider: { document, configuration: { name: documentPath } },
    poolEventId: `pool-${documentPath}`,
    lastAccessedAt,
  };
}

function Pool({ activePath }: { activePath: string }) {
  return (
    <StrictMode>
      <EditorActivityPool activePath={activePath} isSourceMode={false} onRecycle={() => {}} />
    </StrictMode>
  );
}

async function nextUserEvent(): Promise<void> {
  await act(async () => {});
}

function takeParkEvents(documentPath: string): ParkEvent['kind'][] {
  const kinds = parkEvents
    .filter((event) => event.documentPath === documentPath)
    .map((event) => event.kind);
  parkEvents.length = 0;
  return kinds;
}

describe('EditorActivityPool parks for each entry', () => {
  beforeEach(() => {
    poolEntries.push(makeEntry('doc-a', 2), makeEntry('doc-b', 1));
  });

  afterEach(() => {
    cleanup();
    for (const entry of poolEntries) entry.provider.document.destroy();
    poolEntries.length = 0;
    shownBodies.clear();
    parkEvents.length = 0;
  });

  test('an entry shown again gets back what it parked when it was hidden', async () => {
    const { rerender } = render(<Pool activePath="doc-a" />);
    const shownFirst = shownBodies.get('doc-a');
    expect(shownFirst).toBeDefined();
    await nextUserEvent();
    takeParkEvents('doc-a');

    rerender(<Pool activePath="doc-b" />);
    await nextUserEvent();
    expect(takeParkEvents('doc-a')).toEqual(['park']);
    rerender(<Pool activePath="doc-a" />);

    expect(takeParkEvents('doc-a')[0]).toBe('reclaim');
    expect(shownBodies.get('doc-a')).toBe(shownFirst);
  });
});

expectPageListDoublesToConform('usePageList');
