import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { __resetPageListCacheForTests } from '@/editor/page-list-cache';
import { __resetSyncPromiseCache } from '@/editor/sync-promise';
import { renderWithI18n as render } from '../../tests/foundation/render-with-i18n.test-helper';

interface FakePoolEntry {
  documentPath: string;
  provider: {
    synced: true;
    document: Y.Doc;
    awareness: Awareness;
    configuration: { name: string };
    on(event: string, listener: () => void): void;
    off(event: string, listener: () => void): void;
  };
  poolEventId: string;
  lastAccessedAt: number;
}

interface BoardData {
  readonly elements?: readonly { readonly id: string }[];
}

interface BoardProps {
  readonly initialData?: BoardData | (() => BoardData | null) | null;
}

function elementIds(props: BoardProps): string {
  const data = typeof props.initialData === 'function' ? props.initialData() : props.initialData;
  return (data?.elements ?? []).map((element) => element.id).join(',');
}

const poolEntries: FakePoolEntry[] = [];
const retired: FakePoolEntry[] = [];

vi.doMock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({ poolEntries, serverRestartRecovery: { kind: 'idle' } }),
  useOptionalDocumentContext: () => ({ poolEntries, serverRestartRecovery: { kind: 'idle' } }),
}));
vi.doMock('./PageListContext', () => ({
  useOptionalPageList: () => null,
  usePageList: () => pageListDouble(),
}));
vi.mock('@excalidraw/excalidraw', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@excalidraw/excalidraw')>();
  return {
    ...actual,
    Excalidraw: (props: BoardProps) => (
      <div data-testid="excalidraw-canvas" data-elements={elementIds(props)} />
    ),
  };
});

await import('./ExcalidrawDocEditor');
const { EditorActivityPool } = await import('./EditorActivityPool');
const { ConflictsProvider } = await import('@/hooks/use-conflicts');
const { __resetRenameSnapshotStore, __resetCacheForTests } = await import('@/editor/editor-cache');

const BOARD = 'board.excalidraw';

function boardText(elementId: string): string {
  return JSON.stringify({
    type: 'excalidraw',
    version: 2,
    source: 'https://excalidraw.com',
    elements: [{ id: elementId, type: 'rectangle', x: 0, y: 0, width: 10, height: 10 }],
    appState: { viewBackgroundColor: '#ffffff' },
    files: {},
  });
}

const UNREADABLE_BOARD = '{"type":"excalidraw","elements":[{"id":"box","boundElements":[][]}]}';

function makeEntry(text: string, poolEventId: string): FakePoolEntry {
  const document = new Y.Doc();
  document.getText('source').insert(0, text);
  return {
    documentPath: BOARD,
    provider: {
      synced: true,
      document,
      awareness: new Awareness(document),
      configuration: { name: BOARD },
      on: () => {},
      off: () => {},
    },
    poolEventId,
    lastAccessedAt: 1,
  };
}

function pool(focusedPath = BOARD) {
  return (
    <ConflictsProvider>
      <EditorActivityPool
        activePath={BOARD}
        focusedPath={focusedPath}
        isSourceMode={false}
        onRecycle={() => {}}
      />
    </ConflictsProvider>
  );
}

function replaceEntry(next: FakePoolEntry): void {
  const previous = poolEntries.splice(0, poolEntries.length, next);
  for (const entry of previous) retired.push(entry);
}

function drawnElementIds(): string | null {
  return screen.queryByTestId('excalidraw-canvas')?.getAttribute('data-elements') ?? null;
}

beforeEach(() => {
  __resetPageListCacheForTests();
  __resetRenameSnapshotStore();
  poolEntries.length = 0;
});

afterEach(() => {
  cleanup();
  __resetCacheForTests();
  __resetSyncPromiseCache();
  __resetRenameSnapshotStore();
  __resetPageListCacheForTests();
  for (const entry of [...poolEntries, ...retired.splice(0)]) {
    entry.provider.awareness.destroy();
    entry.provider.document.destroy();
  }
  poolEntries.length = 0;
  vi.restoreAllMocks();
});

describe('an Excalidraw board whose pool entry is recycled under the same name', () => {
  test('shows the notice when the new provider holds text that does not parse', async () => {
    poolEntries.push(makeEntry(boardText('first'), 'pool-1'));
    const { rerender } = await act(async () => render(pool()));
    await waitFor(() => expect(drawnElementIds()).toBe('first'));

    replaceEntry(makeEntry(UNREADABLE_BOARD, 'pool-2'));
    await act(async () => rerender(pool()));

    await waitFor(() =>
      expect(screen.getByRole('heading', { name: "This board can't be read" })).toBeTruthy(),
    );
    expect(screen.queryByTestId('excalidraw-canvas')).toBeNull();
  });

  test("draws the new provider's board", async () => {
    poolEntries.push(makeEntry(boardText('first'), 'pool-1'));
    const { rerender } = await act(async () => render(pool()));
    await waitFor(() => expect(drawnElementIds()).toBe('first'));

    replaceEntry(makeEntry(boardText('second'), 'pool-2'));
    await act(async () => rerender(pool()));

    await waitFor(() => expect(drawnElementIds()).toBe('second'));
  });
});

describe('an unreadable board in the pool', () => {
  function focusElsewhere(): HTMLElement {
    const elsewhere = document.createElement('button');
    elsewhere.textContent = 'another pane';
    document.body.append(elsewhere);
    onTestFinished(() => elsewhere.remove());
    elsewhere.focus();
    return elsewhere;
  }

  test('leaves focus in the pane that owns it', async () => {
    const elsewhere = focusElsewhere();
    poolEntries.push(makeEntry(UNREADABLE_BOARD, 'pool-1'));

    await act(async () => render(pool('notes/other')));

    await waitFor(() =>
      expect(screen.getByRole('heading', { name: "This board can't be read" })).toBeTruthy(),
    );
    expect(document.activeElement).toBe(elsewhere);
  });

  test('takes focus when its pane owns the focused input', async () => {
    const elsewhere = focusElsewhere();
    poolEntries.push(makeEntry(UNREADABLE_BOARD, 'pool-1'));

    await act(async () => render(pool()));

    const heading = await screen.findByRole('heading', { name: "This board can't be read" });
    const notice = heading.closest('[role="region"]');
    await waitFor(() => expect(document.activeElement).not.toBe(elsewhere));
    expect(notice?.contains(document.activeElement)).toBe(true);
  });
});

expectPageListDoublesToConform('usePageList');
