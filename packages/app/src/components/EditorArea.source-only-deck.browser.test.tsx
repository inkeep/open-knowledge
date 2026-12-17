import type { HocuspocusProvider } from '@hocuspocus/provider';
import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { cleanup, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import { FileSidebarProvider } from '@/components/FileSidebarProvider';
import { TooltipProvider } from '@/components/ui/tooltip';
import { getSelectionStats, publishSelectionStats } from '@/editor/selection-stats';
import { DEFAULT_DOCK_TREE } from '@/lib/dock-tree';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const DECK = 'decks/orbit';
const DECK_SOURCE = '---\nslides: true\n---\n\n# Orbit\n\nThe orbit of the moon.\n';
const NOTE = 'notes/orbit';
const NOTE_SOURCE = '# Orbit\n\nThe orbit of the moon.\n';
const TEXT_DOC = 'scripts/orbit.ts';
const TEXT_SOURCE = 'export const orbit = 1;\n';

function providerFor(documentPath: string, source: string) {
  const document = new Y.Doc();
  document.getText('source').insert(0, source);
  return {
    document,
    configuration: { name: documentPath },
    on: () => {},
    off: () => {},
  } as unknown as HocuspocusProvider;
}

function docCtxFor(documentPath: string, source: string) {
  return {
    activePath: documentPath,
    activeProvider: providerFor(documentPath, source),
    activeTarget: { kind: 'doc' as const, target: documentPath, documentPath },
    activeNewTabId: null,
    focusedPaneId: 'pane-test',
    recycleDocument: () => {},
    openTarget: () => {},
  };
}

let docCtx: ReturnType<typeof docCtxFor> = docCtxFor(NOTE, NOTE_SOURCE);

vi.doMock('@/lib/brain-capabilities', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/brain-capabilities')>();
  return {
    ...actual,
    useServerServesAgentThreads: () => true,
  };
});
vi.doMock('@/components/PropertyContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/PropertyContext')>();
  return {
    ...actual,
    PropertyProvider: ({ children }: { children: ReactNode }) => children,
    useProperties: () => ({ requestAddProperty: () => {} }),
  };
});
vi.doMock('@/editor/DocumentContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/editor/DocumentContext')>();
  return {
    ...actual,
    useDocumentContext: () => docCtx,
    useOptionalDocumentContext: () => null,
    useDocumentTransition: () => ({ openDocumentTransition: null }),
    isBlobRunnerNewTabId: () => false,
  };
});
vi.doMock('@/hooks/use-conflicts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/hooks/use-conflicts')>();
  return {
    ...actual,
    useDocConflict: () => null,
    useConflicts: () => ({ conflicts: [], loading: false, error: null, refresh: () => {} }),
  };
});
vi.doMock('@/presence/use-sync-status', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/presence/use-sync-status')>();
  return {
    ...actual,
    useSyncStatus: () => 'synced',
  };
});
vi.doMock('@/lib/use-settings-route', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/use-settings-route')>();
  return {
    ...actual,
    useSettingsRoute: () => ({ open: false, close: () => {} }),
  };
});
vi.doMock('./EditorWorkspace', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./EditorWorkspace')>();
  return {
    ...actual,
    EditorWorkspace: ({
      renderPane,
    }: {
      renderPane: (context: {
        pane: { id: string };
        isFocused: boolean;
        activityPath: string | null;
        activityMount: ReactNode;
      }) => ReactNode;
    }) => (
      <div className="relative h-[600px]">
        {renderPane({
          pane: { id: 'pane-test' },
          isFocused: true,
          activityPath: null,
          activityMount: null,
        })}
      </div>
    ),
  };
});
vi.doMock('./editor-area-overlay', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./editor-area-overlay')>();
  return {
    ...actual,
    shouldPaintOverlay: () => false,
  };
});
vi.doMock('@/components/DocPanel', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/DocPanel')>();
  return {
    ...actual,
    DocPanel: ({ documentPath, isSourceMode }: { documentPath: string; isSourceMode: boolean }) => (
      <div
        data-testid="document-panel-mount"
        data-doc={documentPath}
        data-source-mode={String(isSourceMode)}
      />
    ),
  };
});
vi.doMock('./BottomComposer', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./BottomComposer')>();
  return {
    ...actual,
    BottomComposer: ({ documentPath, surface }: { documentPath: string; surface?: string }) => (
      <div data-testid="bottom-composer" data-doc={documentPath} data-surface={surface ?? ''} />
    ),
  };
});

const { EditorArea } = await import('./EditorArea');

const BRAIN_ID = parseDeviceBrainId('7b2e4c10-5d3a-4f6b-9c8e-1a2b3c4d5e6f');
if (BRAIN_ID === undefined) throw new Error('the fixture brain id was refused');

function renderEditorArea(
  documentPath: string,
  source: string,
  editorMode: 'source' | 'wysiwyg' = 'wysiwyg',
) {
  docCtx = docCtxFor(documentPath, source);
  renderWithI18n(
    <TooltipProvider>
      <FileSidebarProvider>
        <div className="flex h-[720px] w-[1200px] flex-col">
          <EditorArea
            editorMode={editorMode}
            onModeChange={() => {}}
            activeTab="outline"
            onActiveTabChange={() => {}}
            dockTree={DEFAULT_DOCK_TREE}
            onDockTreeChange={() => {}}
          />
        </div>
      </FileSidebarProvider>
    </TooltipProvider>,
  );
}

async function pressFind() {
  await userEvent.keyboard('{ControlOrMeta>}f{/ControlOrMeta}');
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
}

function findInput() {
  return screen.queryByRole('textbox', { name: 'Find', exact: true });
}

function docPanelSourceModes() {
  return screen
    .getAllByTestId('document-panel-mount')
    .map((panel) => [panel.getAttribute('data-doc'), panel.getAttribute('data-source-mode')]);
}

beforeEach(() => {
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    value: {
      windowKind: 'main',
      config: {},
      editor: { notifyViewMenuStateChanged: () => {} },
    },
  });
  enterListedBrain({
    brain: { host: 'device', brainId: BRAIN_ID },
    server: 'http://127.0.0.1:4100',
    name: 'decks',
    folder: '/tmp/decks',
  });
});

afterEach(() => {
  cleanup();
  publishSelectionStats(DECK, 'source', null);
  publishSelectionStats(DECK, 'wysiwyg', null);
  publishSelectionStats(NOTE, 'wysiwyg', null);
  Reflect.deleteProperty(window, 'okDesktop');
  document.body.focus();
});

describe('a Slidev deck shown as source in a Desktop brain, with the stored mode Visual', () => {
  test('a plain markdown document opens the visual find bar from outside the editor', async () => {
    renderEditorArea(NOTE, NOTE_SOURCE);
    expect(findInput()).toBeNull();
    await pressFind();
    await expect.element(page.getByRole('textbox', { name: 'Find', exact: true })).toBeVisible();
  });

  test('the deck does not open the visual find bar, which has no editor to search', async () => {
    renderEditorArea(DECK, DECK_SOURCE);
    await pressFind();
    expect(findInput()).toBeNull();
  });

  test('an editable text document does not open the visual find bar, which has no editor to search', async () => {
    renderEditorArea(TEXT_DOC, TEXT_SOURCE);
    await pressFind();
    expect(findInput()).toBeNull();
  });

  test('in a browser local brain the deck keeps its visual editor and the visual find bar', async () => {
    Reflect.deleteProperty(window, 'okDesktop');
    renderEditorArea(DECK, DECK_SOURCE);
    expect(findInput()).toBeNull();
    await pressFind();
    await expect.element(page.getByRole('textbox', { name: 'Find', exact: true })).toBeVisible();
  });

  test('a plain markdown document counts its visual selection in the footer', async () => {
    renderEditorArea(NOTE, NOTE_SOURCE);
    publishSelectionStats(NOTE, 'wysiwyg', { words: 4, chars: 22, tokens: 6 });
    await expect.element(page.getByTestId('editor-footer-selected-label')).toBeVisible();
    expect(screen.getByRole('region', { name: 'Selection statistics' }).textContent).toContain('4');
  });

  test('shows the selected passage until it is cleared while the first document count is pending', async ({
    onTestFinished,
  }) => {
    const { SourceEditor } = await import('@/editor/SourceEditor');
    const { evictCmEditor } = await import('@/editor/editor-cache');
    const name = 'notes/pending-selection';
    const source = 'Morning\n\nEvening walk';
    const submitted = Promise.withResolvers<() => void>();
    const postMessage = Worker.prototype.postMessage;
    const intercept = vi.spyOn(Worker.prototype, 'postMessage').mockImplementation(function (
      this: Worker,
      message,
      options,
    ) {
      if (message === source) submitted.resolve(() => postMessage.call(this, message));
      else Reflect.apply(postMessage, this, [message, options]);
    });
    onTestFinished(() => intercept.mockRestore());
    renderEditorArea(name, source, 'source');
    const provider = docCtx.activeProvider;
    onTestFinished(() => {
      cleanup();
      evictCmEditor(name);
      publishSelectionStats(name, 'source', null);
      provider.document.destroy();
    });
    renderWithI18n(
      <SourceEditor
        documentPath={name}
        provider={provider}
        ytext={provider.document.getText('source')}
        isSourceModeActive
        isSlideDeck={false}
      />,
    );
    const release = await submitted.promise;
    const status = page.getByRole('region', { name: 'Editor status bar' });
    await expect.element(status).toHaveTextContent('');
    const editor = page.getByRole('textbox', { name: 'Markdown source' });
    await editor.click();
    await expect.element(editor).toHaveFocus();
    await userEvent.keyboard('{ControlOrMeta>}{Home}{/ControlOrMeta}{Shift>}{End}{/Shift}');
    await expect
      .poll(() => getSelectionStats(name, 'source'))
      .toEqual({ words: 1, chars: 7, tokens: 2 });
    const selected = screen.queryByRole('region', { name: 'Selection statistics' });
    expect(selected, 'the ready selection must be visible before the held count').not.toBeNull();
    expect(selected?.textContent).toMatch(/Selected\s*1 word\s*7 chars\s*~2 tokens/);
    await userEvent.keyboard('{ArrowRight}');
    await expect.element(status).toHaveTextContent('');
    expect(screen.queryByRole('region', { name: 'Document statistics' })).toBeNull();
    release();
    await expect
      .element(page.getByRole('region', { name: 'Document statistics' }))
      .toMatchTextContent(/^3 words\s*20 chars\s*~5 tokens$/);
  });

  test('the deck counts the selection its source editor publishes in the footer', async () => {
    renderEditorArea(DECK, DECK_SOURCE);
    await expect.element(page.getByRole('region', { name: 'Document statistics' })).toBeVisible();
    publishSelectionStats(DECK, 'source', { words: 4, chars: 22, tokens: 6 });
    await expect.element(page.getByTestId('editor-footer-selected-label')).toBeVisible();
    expect(screen.getByRole('region', { name: 'Selection statistics' }).textContent).toContain('4');
  });

  test('the composer follows the visual surface of a plain document', () => {
    renderEditorArea(NOTE, NOTE_SOURCE);
    expect(screen.getByTestId('bottom-composer').getAttribute('data-doc')).toBe(NOTE);
    expect(screen.getByTestId('bottom-composer').getAttribute('data-surface')).toBe('wysiwyg');
  });

  test('the composer follows the source surface the deck shows', () => {
    renderEditorArea(DECK, DECK_SOURCE);
    expect(screen.getByTestId('bottom-composer').getAttribute('data-doc')).toBe(DECK);
    expect(screen.getByTestId('bottom-composer').getAttribute('data-surface')).toBe('source');
  });

  test('the document panel navigates a plain document in its visual editor', () => {
    renderEditorArea(NOTE, NOTE_SOURCE);
    expect(docPanelSourceModes()).toContainEqual([NOTE, 'false']);
    expect(docPanelSourceModes()).not.toContainEqual([NOTE, 'true']);
  });

  test('the document panel navigates the deck in its source editor', () => {
    renderEditorArea(DECK, DECK_SOURCE);
    expect(docPanelSourceModes()).toContainEqual([DECK, 'true']);
    expect(docPanelSourceModes()).not.toContainEqual([DECK, 'false']);
  });
});
