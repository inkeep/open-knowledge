import type { HocuspocusProvider } from '@hocuspocus/provider';
import { bindFrontmatterDoc } from '@inkeep/openknowledge-core';
import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { act, cleanup, render, screen } from '@testing-library/react';
import { type ReactNode, use } from 'react';
import { ErrorBoundary } from 'react-error-boundary';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';

interface FakePoolEntry {
  documentPath: string;
  provider: {
    document: Y.Doc;
    configuration: { name: string };
    on(event: 'synced', listener: () => void): void;
    off(event: 'synced', listener: () => void): void;
  };
  poolEventId: string;
  lastAccessedAt: number;
}

const poolEntries: FakePoolEntry[] = [];
const visualMounts = new Map<string, PromiseWithResolvers<void>>();

function visualMount(documentPath: string): PromiseWithResolvers<void> {
  const pending = visualMounts.get(documentPath);
  if (pending) return pending;
  const created = Promise.withResolvers<void>();
  visualMounts.set(documentPath, created);
  return created;
}

vi.doMock('@/editor/DocumentContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/editor/DocumentContext')>();
  return {
    ...actual,
    useDocumentContext: () => ({ poolEntries, serverRestartRecovery: { kind: 'idle' } }),
    useOptionalDocumentContext: () => ({ poolEntries, serverRestartRecovery: { kind: 'idle' } }),
  };
});
vi.doMock('./PageListContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./PageListContext')>();
  return { ...actual, usePageList: () => pageListDouble() };
});
vi.doMock('@/editor/TiptapEditor', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/editor/TiptapEditor')>();
  return {
    ...actual,
    TiptapEditor: ({ provider }: { provider: { configuration: { name: string } } }) => {
      use(visualMount(provider.configuration.name).promise);
      return (
        <div
          data-testid="tiptap-editor"
          className="tiptap ProseMirror"
          contentEditable
          suppressContentEditableWarning
        />
      );
    },
  };
});
vi.doMock('@/editor/SourceEditor', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/editor/SourceEditor')>();
  return {
    ...actual,
    SourceEditor: () => (
      <div
        data-testid="source-editor"
        className="cm-content"
        contentEditable
        suppressContentEditableWarning
      />
    ),
  };
});
vi.doMock('./SlidePreview', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./SlidePreview')>();
  return { ...actual, SlidePreview: () => <div data-testid="slide-preview" /> };
});
vi.doMock('./DocumentBoundary', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./DocumentBoundary')>();
  return {
    ...actual,
    DocumentBoundary: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  };
});
vi.doMock('./DocumentErrorBoundary', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./DocumentErrorBoundary')>();
  return {
    ...actual,
    DocumentErrorBoundary: ({ children }: { children: ReactNode }) => (
      <ErrorBoundary fallback={<div data-testid="document-error" />}>{children}</ErrorBoundary>
    ),
  };
});
vi.doMock('./EditorSkeleton', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./EditorSkeleton')>();
  return { ...actual, EditorSkeleton: () => <div data-testid="skeleton" /> };
});
vi.doMock('./PageHeader', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./PageHeader')>();
  return { ...actual, PageHeader: () => <div data-testid="page-header" /> };
});
vi.doMock('./PropertyPanel', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./PropertyPanel')>();
  return { ...actual, PropertyPanel: () => <div data-testid="property-panel" /> };
});

const { switchBrainScope } = await import('@/lib/brain-scope');
const { EditorActivityPool } = await import('./EditorActivityPool');
const { ConflictsProvider } = await import('@/hooks/use-conflicts');
const { __resetRenameSnapshotStore, __resetCacheForTests } = await import('@/editor/editor-cache');
const { clearPendingSourceNavigationsForTest } = await import('@/editor/source-editor-navigation');
const { publishOpenPaths } = await import('@/lib/deck-source-latches');
const { useDeckSource } = await import('@/lib/use-deck-source');

const DOC = 'talks/q4-review';
const SLIDES_FLAG = 'slides: true\n';
const DEVICE_BRAIN_ID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';

function makeDeckEntry(documentPath: string): FakePoolEntry {
  const document = new Y.Doc();
  const synced = new Set<() => void>();
  document.getText('source').insert(0, `---\n${SLIDES_FLAG}---\n# Q4 review\n\nFirst slide\n`);
  return {
    documentPath,
    provider: {
      document,
      configuration: { name: documentPath },
      on: (_event, listener) => {
        synced.add(listener);
      },
      off: (_event, listener) => {
        synced.delete(listener);
      },
    },
    poolEventId: `pool-${documentPath}`,
    lastAccessedAt: 1,
  };
}

function deckEntry(): FakePoolEntry {
  const entry = poolEntries.find((candidate) => candidate.documentPath === DOC);
  if (!entry) throw new Error('Deck fixture is missing');
  return entry;
}

function removeSlidesFlag(): void {
  const source = deckEntry().provider.document.getText('source');
  const at = source.toString().indexOf(SLIDES_FLAG);
  if (at < 0) throw new Error('Deck fixture has no slides flag');
  source.delete(at, SLIDES_FLAG.length);
}

function deckFrontmatterParses(): boolean {
  const binding = bindFrontmatterDoc(deckEntry().provider);
  const parses = binding.current().parseError === undefined;
  binding.dispose();
  return parses;
}

function installFolderBrainWindow(): void {
  const brainId = parseDeviceBrainId(DEVICE_BRAIN_ID);
  if (brainId === undefined) throw new Error('Device brain fixture id was refused');
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: { platform: 'darwin', config: {} },
  });
  enterListedBrain({
    brain: { host: 'device', brainId },
    server: 'http://127.0.0.1:5173',
    name: 'notes',
    folder: '/Users/ada/notes',
  });
}

function renderDeck(isSourceMode: boolean) {
  return render(
    <ConflictsProvider>
      <EditorActivityPool activePath={DOC} isSourceMode={isSourceMode} onRecycle={() => {}} />
    </ConflictsProvider>,
  );
}

const shownDeckSource: { current: ReturnType<typeof useDeckSource> | null } = { current: null };

function DeckSourceProbe() {
  shownDeckSource.current = useDeckSource(
    deckEntry().provider as unknown as HocuspocusProvider,
    DOC,
  );
  return null;
}

function finishVisualEditorMount(): void {
  visualMount(DOC).resolve();
}

function isShown(element: Element): boolean {
  return element.isConnected && element.checkVisibility({ visibilityProperty: true });
}

function shownVisualEditor(): Element | null {
  return screen.queryAllByTestId('tiptap-editor').find(isShown) ?? null;
}

describe('ActivityEntry — leaving deck mode in a Desktop folder brain window', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', () =>
      Promise.resolve(
        new Response('{"conflicts":[]}', {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      ),
    );
    __resetRenameSnapshotStore();
    clearPendingSourceNavigationsForTest();
    visualMounts.clear();
    poolEntries.length = 0;
    poolEntries.push(makeDeckEntry(DOC));
    installFolderBrainWindow();
    publishOpenPaths(new Set([DOC]));
  });

  afterEach(() => {
    cleanup();
    shownDeckSource.current = null;
    __resetCacheForTests();
    __resetRenameSnapshotStore();
    for (const entry of poolEntries) entry.provider.document.destroy();
    poolEntries.length = 0;
    visualMounts.clear();
    switchBrainScope({ brainPath: null });
    Object.defineProperty(window, 'okDesktop', {
      configurable: true,
      writable: true,
      value: undefined,
    });
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  test.each([
    ['Visual', false],
    ['Markdown source', true],
  ])(
    'removing slides: true while the deck source editor holds focus keeps the page in that source editor with its focus, with the window mode %s',
    async (_mode, isSourceMode) => {
      renderDeck(isSourceMode);
      await screen.findByTestId('slide-deck-editor');
      const deckSource = await screen.findByTestId('source-editor');
      deckSource.focus();
      expect(document.activeElement).toBe(deckSource);
      let sourceEditorBlurred = false;
      deckSource.addEventListener('blur', () => {
        sourceEditorBlurred = true;
      });

      await act(async () => removeSlidesFlag());
      await act(async () => finishVisualEditorMount());

      expect.soft(sourceEditorBlurred, 'source editor blurred').toBe(false);
      expect.soft(isShown(deckSource), 'source editor shown').toBe(true);
      expect.soft(shownVisualEditor(), 'visual editor shown').toBeNull();
      expect.soft(document.activeElement).toBe(deckSource);
    },
  );

  test.each([
    {
      edit: 'a new layout: cover line',
      fixture: '',
      anchor: SLIDES_FLAG.trimEnd(),
      replaceAnchor: false,
      keys: '\nlayout: cover',
    },
    {
      edit: 'theme: seriph retyped as theme: default',
      fixture: 'theme: seriph\n',
      anchor: 'theme: seriph',
      replaceAnchor: true,
      keys: 'theme: default',
    },
  ])(
    'typing $edit one key at a time keeps the deck source editor and its focus while the frontmatter does not parse',
    async ({ fixture, anchor, replaceAnchor, keys }) => {
      const source = deckEntry().provider.document.getText('source');
      source.insert(source.toString().indexOf(SLIDES_FLAG) + SLIDES_FLAG.length, fixture);
      finishVisualEditorMount();
      renderDeck(false);
      await screen.findByTestId('slide-deck-editor');
      const deckSource = await screen.findByTestId('source-editor');
      deckSource.focus();
      expect(document.activeElement).toBe(deckSource);

      const at = source.toString().indexOf(anchor) + (replaceAnchor ? 0 : anchor.length);
      let sawUnparseableFrontmatter = false;
      for (const [index, key] of [...keys].entries()) {
        await act(async () => {
          deckEntry().provider.document.transact(() => {
            if (index === 0 && replaceAnchor) source.delete(at, anchor.length);
            source.insert(at + index, key);
          });
        });
        if (!deckFrontmatterParses()) sawUnparseableFrontmatter = true;
        const typed = JSON.stringify(keys.slice(0, index + 1));
        expect(screen.queryByTestId('slide-deck-editor'), `after ${typed}`).not.toBeNull();
        expect(screen.queryByTestId('tiptap-editor'), `after ${typed}`).toBeNull();
        expect(document.activeElement, `after ${typed}`).toBe(deckSource);
      }
      expect(sawUnparseableFrontmatter).toBe(true);
    },
  );

  test('deleting and retyping the closing fence of a single-slide deck one key at a time keeps the deck source editor and its focus', async () => {
    const source = deckEntry().provider.document.getText('source');
    finishVisualEditorMount();
    renderDeck(false);
    await screen.findByTestId('slide-deck-editor');
    const deckSource = await screen.findByTestId('source-editor');
    deckSource.focus();
    expect(document.activeElement).toBe(deckSource);

    const fenceEnd = source.toString().indexOf(SLIDES_FLAG) + SLIDES_FLAG.length + '---'.length;
    const keys = [
      ...[1, 2, 3].map((typed) => ({ label: `Backspace ${typed}`, at: fenceEnd - typed })),
      ...[0, 1, 2].map((typed) => ({ label: `- ${typed + 1}`, at: fenceEnd - 3 + typed })),
    ];
    let sawFrontmatterReadAsAbsent = false;
    for (const [index, key] of keys.entries()) {
      await act(async () => {
        if (index < 3) source.delete(key.at, 1);
        else source.insert(key.at, '-');
      });
      const binding = bindFrontmatterDoc(deckEntry().provider);
      const snapshot = binding.current();
      binding.dispose();
      if (
        source.toString().startsWith('---\n') &&
        snapshot.parseError === undefined &&
        snapshot.keys.length === 0
      )
        sawFrontmatterReadAsAbsent = true;
      expect(screen.queryByTestId('slide-deck-editor'), `after ${key.label}`).not.toBeNull();
      expect(screen.queryByTestId('tiptap-editor'), `after ${key.label}`).toBeNull();
      expect(document.activeElement, `after ${key.label}`).toBe(deckSource);
    }
    expect(sawFrontmatterReadAsAbsent).toBe(true);
    expect(source.toString()).toBe(`---\n${SLIDES_FLAG}---\n# Q4 review\n\nFirst slide\n`);
  });

  test('removing slides: true while a control outside the editor holds focus keeps the page in the source editor and leaves focus on that control', async () => {
    const outside = document.createElement('input');
    document.body.append(outside);
    try {
      renderDeck(false);
      await screen.findByTestId('slide-deck-editor');
      await screen.findByTestId('source-editor');
      outside.focus();
      expect(document.activeElement).toBe(outside);

      const deckSource = screen.getByTestId('source-editor');

      await act(async () => removeSlidesFlag());
      await act(async () => finishVisualEditorMount());

      expect.soft(isShown(deckSource), 'source editor shown').toBe(true);
      expect.soft(shownVisualEditor(), 'visual editor shown').toBeNull();
      expect.soft(document.activeElement).toBe(outside);
    } finally {
      outside.remove();
    }
  });

  test('choosing Visual for the page while its source editor holds focus, as Toggle source view does, moves focus into the visual editor', async () => {
    render(
      <ConflictsProvider>
        <DeckSourceProbe />
        <EditorActivityPool activePath={DOC} isSourceMode={false} onRecycle={() => {}} />
      </ConflictsProvider>,
    );
    await screen.findByTestId('slide-deck-editor');
    const deckSource = await screen.findByTestId('source-editor');
    deckSource.focus();
    await act(async () => removeSlidesFlag());
    expect(shownDeckSource.current?.mode).toBe('latched');
    expect(document.activeElement).toBe(deckSource);

    finishVisualEditorMount();
    shownDeckSource.current?.chooseMode('wysiwyg', () => {});

    await expect.poll(() => shownVisualEditor()).not.toBeNull();
    await expect.poll(() => document.activeElement).toBe(shownVisualEditor());
  });
});
