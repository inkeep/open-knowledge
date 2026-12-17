import { EditorView } from '@codemirror/view';
import {
  CLOUD_WEB_SHELL_META_CONTENT,
  LAUNCHER_SHELL_META_NAME,
} from '@inkeep/openknowledge-core/launcher-shell';
import {
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import { act, cleanup, screen } from '@testing-library/react';
import { type ReactNode, useState } from 'react';
import { ErrorBoundary } from 'react-error-boundary';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { Awareness } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { FileSidebarProvider } from '@/components/FileSidebarProvider';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { TooltipProvider } from '@/components/ui/tooltip';
import { publishSelectionStats } from '@/editor/selection-stats';
import {
  type EditorModeValue,
  persistMode,
  readInitialMode,
  readPersistedMode,
  useEditorMode,
} from '@/editor/use-editor-mode';
import { DEFAULT_DOCK_TREE } from '@/lib/dock-tree';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import type { EditorWorkspaceActivityBindings } from './EditorWorkspace';

const DECK = 'talks/q4-review';
const DECK_SOURCE = '---\nslides: true\n---\n# Q4 review\n\nFirst slide\n';
const END_OF_SLIDES_LINE = DECK_SOURCE.indexOf('slides: true') + 'slides: true'.length;
const KEY_INTERVAL_MS = 400;
const SETTLE_LIMIT_MS = 3000;
const EDITOR_MOUNT_LIMIT_MS = 15_000;

interface PoolEntryFixture {
  documentPath: string;
  provider: {
    document: Y.Doc;
    awareness: Awareness;
    configuration: { name: string };
    on(event: string, listener: () => void): void;
    off(event: string, listener: () => void): void;
  };
  poolEventId: string;
  lastAccessedAt: number;
}

const created: PoolEntryFixture[] = [];
const poolEntries: PoolEntryFixture[] = [];
let shown: PoolEntryFixture | null = null;

function openPoolEntry(
  documentPath: string,
  source: string,
  poolEventId: string,
): PoolEntryFixture {
  const document = new Y.Doc();
  document.getText('source').insert(0, source);
  const entry: PoolEntryFixture = {
    documentPath,
    provider: {
      document,
      awareness: new Awareness(document),
      configuration: { name: documentPath },
      on: () => {},
      off: () => {},
    },
    poolEventId,
    lastAccessedAt: created.length + 1,
  };
  created.push(entry);
  return entry;
}

function shownEntry(): PoolEntryFixture {
  if (shown === null) throw new Error('No page is shown');
  return shown;
}

function documentContext() {
  const documentPath = shown?.documentPath ?? null;
  return {
    activePath: documentPath,
    activeProvider: shown?.provider ?? null,
    activeTarget:
      documentPath === null ? null : { kind: 'doc' as const, target: documentPath, documentPath },
    activeNewTabId: null,
    focusedPaneId: 'pane-test',
    recycleDocument: () => {},
    openTarget: () => {},
    poolEntries,
    serverRestartRecovery: { kind: 'idle' },
  };
}

vi.doMock('@/lib/brain-capabilities', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/brain-capabilities')>();
  return { ...actual, useServerServesAgentThreads: () => true };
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
    useDocumentContext: () => documentContext(),
    useOptionalDocumentContext: () => documentContext(),
    useDocumentTransition: () => ({ openDocumentTransition: null }),
    isBlobRunnerNewTabId: () => false,
  };
});
vi.doMock('@/hooks/use-document-stats', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/hooks/use-document-stats')>();
  return { ...actual, useDocumentStats: () => ({ words: 900, chars: 5000, tokens: 1200 }) };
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
  return { ...actual, useSyncStatus: () => 'synced' };
});
vi.doMock('@/lib/use-settings-route', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/use-settings-route')>();
  return { ...actual, useSettingsRoute: () => ({ open: false, close: () => {} }) };
});
vi.doMock('./EditorWorkspace', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./EditorWorkspace')>();
  return {
    ...actual,
    EditorWorkspace: ({
      renderPane,
      renderActivityPool,
    }: {
      renderPane: (context: {
        pane: { id: string };
        isFocused: boolean;
        activityPath: string | null;
        activityMount: ReactNode;
      }) => ReactNode;
      renderActivityPool?: (bindings: EditorWorkspaceActivityBindings) => ReactNode;
    }) => {
      const [host, setHost] = useState<HTMLDivElement | null>(null);
      const documentPath = shown?.documentPath ?? null;
      return (
        <div className="relative h-[600px]">
          {renderPane({
            pane: { id: 'pane-test' },
            isFocused: true,
            activityPath: documentPath,
            activityMount: <div ref={setHost} className="h-full" />,
          })}
          {host !== null && documentPath !== null
            ? renderActivityPool?.({
                activityHosts: new Map([[documentPath, host]]),
                parkingHost: host,
                visiblePaths: new Set([documentPath]),
                actionHosts: new Map([[documentPath, { element: host }]]),
              })
            : null}
        </div>
      );
    },
  };
});
vi.doMock('./editor-area-overlay', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./editor-area-overlay')>();
  return { ...actual, shouldPaintOverlay: () => false };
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
vi.doMock('./PageListContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./PageListContext')>();
  return { ...actual, usePageList: () => pageListDouble() };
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
      <ErrorBoundary
        fallbackRender={({ error }) => <div data-testid="document-error">{String(error)}</div>}
      >
        {children}
      </ErrorBoundary>
    ),
  };
});
vi.doMock('./PageHeader', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./PageHeader')>();
  return { ...actual, PageHeader: () => <div data-testid="page-header" /> };
});
vi.doMock('./PropertyPanel', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./PropertyPanel')>();
  return { ...actual, PropertyPanel: () => <div data-testid="property-panel" /> };
});
vi.doMock('./share/DocumentShare', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./share/DocumentShare')>();
  return {
    ...actual,
    DocumentShare: ({ children }: Parameters<typeof actual.DocumentShare>[0]) =>
      children?.({ inline: null }),
  };
});

const { EditorArea } = await import('./EditorArea');
const { enterBrain, switchBrainScope } = await import('@/lib/brain-scope');
const { brainCapabilities, setBrowserBrainEntryAccess } = await import('@/lib/brain-capabilities');
const { __resetRenameSnapshotStore, __resetCacheForTests } = await import('@/editor/editor-cache');
const { publishOpenPaths } = await import('@/lib/deck-source-latches');

type Capability = 'preview' | 'source-only';

const CAPABILITIES: ReadonlyArray<{ capability: Capability; host: string }> = [
  { capability: 'preview', host: 'a Desktop brain' },
  { capability: 'source-only', host: 'a Cloud web brain' },
];

const WINDOW_MODES: ReadonlyArray<{ windowMode: EditorModeValue; windowLabel: string }> = [
  { windowMode: 'wysiwyg', windowLabel: 'Visual' },
  { windowMode: 'source', windowLabel: 'Markdown source' },
];

const EDITS = [
  {
    edit: 'retyping slides: true as slides: false',
    keys: ['{Backspace}', '{Backspace}', '{Backspace}', '{Backspace}', 'f', 'a', 'l', 's', 'e'],
    expected: '---\nslides: false\n---\n# Q4 review\n\nFirst slide\n',
  },
  {
    edit: 'deleting the slides: line, typing on',
    keys: [
      '{Shift>}{Home}{/Shift}',
      '{Backspace}',
      '{Backspace}',
      '{ArrowDown}',
      '{ArrowDown}',
      '{End}',
      ' ',
      't',
      'a',
      'i',
      'l',
    ],
    expected: '---\n---\n# Q4 review tail\n\nFirst slide\n',
  },
] as const;

const SPEEDS = [
  { speed: 'slow', speedLabel: `one key every ${KEY_INTERVAL_MS} ms` },
  { speed: 'fast', speedLabel: 'one keyboard burst' },
] as const;

const RETYPE = EDITS[0];

let cloudWebMark: HTMLMetaElement | null = null;

function enterDesktopBrain(): void {
  const brainId = parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301');
  if (brainId === undefined) throw new Error('Device brain fixture id was refused');
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: {
      platform: 'darwin',
      windowKind: 'main',
      config: {},
      editor: { notifyViewMenuStateChanged: () => {} },
    },
  });
  enterListedBrain({
    brain: { host: 'device', brainId },
    server: 'http://127.0.0.1:5173',
    name: 'notes',
    folder: '/Users/ada/notes',
  });
}

function enterCloudWebBrain(): void {
  const server = parseCloudServer('https://ok.example.com');
  const brainId = parseCloudBrainId('33333333-3333-4333-8333-333333333333');
  if (server === undefined || brainId === undefined) {
    throw new Error('Cloud brain fixture was refused');
  }
  const mark = document.createElement('meta');
  mark.name = LAUNCHER_SHELL_META_NAME;
  mark.content = CLOUD_WEB_SHELL_META_CONTENT;
  document.head.prepend(mark);
  cloudWebMark = mark;
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server, accountId: 'usr_ada' },
      workspaceId: 'workspace',
      brainId,
    },
    name: 'Cloud notes',
  });
  setBrowserBrainEntryAccess({ canEdit: true, canComment: true });
}

function enterWindow(capability: Capability): void {
  if (capability === 'preview') enterDesktopBrain();
  else enterCloudWebBrain();
  expect(brainCapabilities().slideDecks).toBe(capability);
}

function Window() {
  const [editorMode, setEditorMode] = useEditorMode();
  return (
    <TooltipProvider>
      <FileSidebarProvider>
        <div className="flex h-[720px] w-[1200px] flex-col" data-testid="window">
          <EditorArea
            editorMode={editorMode}
            onModeChange={setEditorMode}
            activeTab="outline"
            onActiveTabChange={() => {}}
            dockTree={DEFAULT_DOCK_TREE}
            onDockTreeChange={() => {}}
          />
        </div>
      </FileSidebarProvider>
    </TooltipProvider>
  );
}

function isShown(element: Element): boolean {
  return element.isConnected && element.checkVisibility({ visibilityProperty: true });
}

function shownVisualEditor(): Element | null {
  return [...document.querySelectorAll('.ProseMirror')].find(isShown) ?? null;
}

function shownEditorsOf(documentPath: string): { visual: boolean; source: boolean } {
  const host = document.querySelector(`[data-ok-activity-host="${documentPath}"]`);
  const shownIn = (selector: string) =>
    host !== null && [...host.querySelectorAll(selector)].some(isShown);
  return { visual: shownIn('.ProseMirror'), source: shownIn('.cm-content') };
}

function deckText(): string {
  return shownEntry().provider.document.getText('source').toString();
}

function documentPanelSourceModes(): Array<string | null> {
  return screen
    .getAllByTestId('document-panel-mount')
    .map((panel) => panel.getAttribute('data-source-mode'));
}

function modeToggle(): HTMLElement {
  return screen.getByRole('button', { name: 'Markdown editor' });
}

async function nextFrame(): Promise<void> {
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
}

async function settles(predicate: () => boolean, state: string): Promise<void> {
  const deadline = performance.now() + SETTLE_LIMIT_MS;
  while (!predicate()) {
    if (performance.now() >= deadline) {
      throw new Error(`${state} did not hold within ${SETTLE_LIMIT_MS} ms`);
    }
    await nextFrame();
  }
}

async function typedOut(expected: string): Promise<void> {
  await settles(
    () => deckText() === expected,
    `the deck text reading ${JSON.stringify(expected)}, not a deck`,
  );
}

function show(entry: PoolEntryFixture | null, openPaths: readonly string[]): void {
  shown = entry;
  publishOpenPaths(new Set(openPaths));
}

async function shownSourceEditorOf(documentPath: string): Promise<HTMLElement> {
  const host = () => document.querySelector(`[data-ok-activity-host="${documentPath}"]`);
  await expect
    .poll(() => host()?.querySelector('.cm-content') ?? null, { timeout: EDITOR_MOUNT_LIMIT_MS })
    .not.toBeNull();
  const sourceEditor = host()?.querySelector<HTMLElement>('.cm-content') ?? null;
  if (sourceEditor === null) throw new Error(`The source editor of ${documentPath} never mounted`);
  await expect.poll(() => isShown(sourceEditor)).toBe(true);
  return sourceEditor;
}

async function placeCaretAtEndOfSlidesLine(sourceEditor: HTMLElement): Promise<void> {
  await userEvent.click(sourceEditor);
  await userEvent.keyboard('{ControlOrMeta>}{Home}{/ControlOrMeta}{ArrowDown}{End}');
  const view = EditorView.findFromDOM(sourceEditor);
  if (view === null) throw new Error('The deck source editor has no CodeMirror view');
  const caret = view.state.selection.main.head;
  const line = view.state.doc.lineAt(caret);
  expect(
    caret,
    `caret at offset ${caret}, line ${line.number} column ${caret - line.from}, reading ${JSON.stringify(line.text)}`,
  ).toBe(END_OF_SLIDES_LINE);
  expect(sourceEditor.contains(document.activeElement)).toBe(true);
}

async function openDeckWithCaretOnSlidesLine(windowMode: EditorModeValue) {
  persistMode(windowMode);
  const deck = openPoolEntry(DECK, DECK_SOURCE, `pool-${DECK}`);
  poolEntries.push(deck);
  show(deck, [DECK]);
  const view = renderWithI18n(<Window />);
  const sourceEditor = await shownSourceEditorOf(DECK);
  await placeCaretAtEndOfSlidesLine(sourceEditor);
  expect(deckText()).toBe(DECK_SOURCE);
  return { sourceEditor, view };
}

function deckChrome() {
  return {
    deckEditor: document.querySelector('[data-testid="slide-deck-editor"]') !== null,
    previewGrid: document.querySelector('[data-slide-deck-editor]') !== null,
    slidePreview: document.querySelector('[data-testid="slide-preview"]') !== null,
  };
}

function watchForSwap(sourceEditor: HTMLElement) {
  const seen = { sourceEditorHidden: false, visualEditorShown: false };
  const look = () => {
    if (!isShown(sourceEditor)) seen.sourceEditorHidden = true;
    if (shownVisualEditor() !== null) seen.visualEditorShown = true;
  };
  const observer = new MutationObserver(look);
  observer.observe(document.body, {
    subtree: true,
    childList: true,
    attributes: true,
    attributeFilter: ['style', 'class', 'hidden'],
  });
  return {
    seen,
    stop() {
      look();
      observer.disconnect();
    },
  };
}

async function type(keys: readonly string[], speed: 'slow' | 'fast'): Promise<void> {
  if (speed === 'fast') {
    await userEvent.keyboard(keys.join(''));
    return;
  }
  for (const key of keys) {
    await userEvent.keyboard(key);
    await new Promise<void>((resolve) => setTimeout(resolve, KEY_INTERVAL_MS));
  }
}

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
});

afterEach(() => {
  cleanup();
  __resetCacheForTests();
  __resetRenameSnapshotStore();
  publishSelectionStats(DECK, 'source', null);
  publishSelectionStats(DECK, 'wysiwyg', null);
  for (const entry of created) entry.provider.document.destroy();
  created.length = 0;
  poolEntries.length = 0;
  shown = null;
  cloudWebMark?.remove();
  cloudWebMark = null;
  setBrowserBrainEntryAccess(null);
  switchBrainScope({ brainPath: null });
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: undefined,
  });
  Reflect.deleteProperty(window, '__OK_EDITOR_MODE__');
  localStorage.clear();
  vi.unstubAllGlobals();
});

const TYPING_CASES = CAPABILITIES.flatMap(({ capability, host }) =>
  WINDOW_MODES.flatMap(({ windowMode, windowLabel }) =>
    EDITS.flatMap(({ edit, keys, expected }) =>
      SPEEDS.map(({ speed, speedLabel }) => ({
        capability,
        host,
        windowMode,
        windowLabel,
        edit,
        keys,
        expected,
        speed,
        speedLabel,
      })),
    ),
  ),
);

describe('a deck page that stops being a deck while open stays in its Markdown source editor', () => {
  test.each(TYPING_CASES)(
    'in $host with the window mode $windowLabel, $edit at $speed speed ($speedLabel) keeps the source editor shown and focused and lands every key in the source',
    async ({ capability, windowMode, keys, expected, speed }) => {
      enterWindow(capability);
      const { sourceEditor } = await openDeckWithCaretOnSlidesLine(windowMode);
      const hasPreview = capability === 'preview';
      await expect
        .poll(() => deckChrome(), {
          timeout: EDITOR_MOUNT_LIMIT_MS,
          message: 'deck chrome before typing',
        })
        .toEqual({
          deckEditor: true,
          previewGrid: hasPreview,
          slidePreview: hasPreview,
        });
      const swap = watchForSwap(sourceEditor);

      await type(keys, speed);
      await typedOut(expected);
      swap.stop();

      expect.soft(deckChrome(), 'deck chrome after the page stopped being a deck').toEqual({
        deckEditor: false,
        previewGrid: false,
        slidePreview: false,
      });
      expect.soft(deckText()).toBe(expected);
      expect.soft(swap.seen.sourceEditorHidden, 'source editor hidden while typing').toBe(false);
      expect.soft(swap.seen.visualEditorShown, 'visual editor shown while typing').toBe(false);
      expect.soft(isShown(sourceEditor), 'source editor shown after typing').toBe(true);
      expect.soft(shownVisualEditor(), 'visual editor after typing').toBeNull();
      expect
        .soft(sourceEditor.contains(document.activeElement), 'focus in source editor')
        .toBe(true);
    },
  );
});

describe('the page that stopped being a deck keeps every surface on its source editor', () => {
  test.each(CAPABILITIES)(
    'in $host, the toolbar keeps Markdown source selected for the page and offers Visual',
    async ({ capability }) => {
      enterWindow(capability);
      await openDeckWithCaretOnSlidesLine('wysiwyg');
      expect(modeToggle()).toHaveAttribute('aria-pressed', 'true');

      await type(RETYPE.keys, 'fast');
      await typedOut(RETYPE.expected);

      expect.soft(modeToggle()).toHaveAttribute('aria-pressed', 'true');
      expect.soft(modeToggle().getAttribute('aria-disabled')).not.toBe('true');
    },
  );

  test.each(CAPABILITIES)(
    'in $host, the document panel and the footer selection count follow the source editor',
    async ({ capability }) => {
      enterWindow(capability);
      await openDeckWithCaretOnSlidesLine('wysiwyg');
      expect(documentPanelSourceModes()).toEqual(['true']);

      await type(RETYPE.keys, 'fast');
      await typedOut(RETYPE.expected);
      act(() => publishSelectionStats(DECK, 'source', { words: 4, chars: 22, tokens: 6 }));

      expect.soft(documentPanelSourceModes()).toEqual(['true']);
      expect.soft(screen.queryByTestId('editor-footer-selected-label')).not.toBeNull();
    },
  );

  test('in a Desktop brain, the bottom composer follows the source editor', async () => {
    enterWindow('preview');
    await openDeckWithCaretOnSlidesLine('wysiwyg');
    expect(screen.getByTestId('bottom-composer').getAttribute('data-surface')).toBe('source');

    await type(RETYPE.keys, 'fast');
    await typedOut(RETYPE.expected);

    expect(screen.getByTestId('bottom-composer').getAttribute('data-surface')).toBe('source');
  });

  test.each(
    CAPABILITIES.flatMap((capability) =>
      WINDOW_MODES.map((windowMode) => ({ ...capability, ...windowMode })),
    ),
  )(
    'in $host with the window mode $windowLabel, typing the deck marker off leaves the window-wide editor mode unchanged',
    async ({ capability, windowMode }) => {
      enterWindow(capability);
      await openDeckWithCaretOnSlidesLine(windowMode);

      await type(RETYPE.keys, 'fast');
      await typedOut(RETYPE.expected);

      expect(readPersistedMode()).toBe(windowMode);
      expect(readInitialMode()).toBe(windowMode);
    },
  );

  test.each(CAPABILITIES)(
    'in $host with the window mode Visual, choosing Visual on the page shows its visual editor and keeps the window mode Visual',
    async ({ capability }) => {
      enterWindow(capability);
      const { sourceEditor } = await openDeckWithCaretOnSlidesLine('wysiwyg');
      await type(RETYPE.keys, 'fast');
      await typedOut(RETYPE.expected);
      expect(modeToggle()).toHaveAttribute('aria-pressed', 'true');
      expect(shownVisualEditor()).toBeNull();

      await userEvent.click(modeToggle());

      await expect
        .poll(() => shownVisualEditor(), { timeout: EDITOR_MOUNT_LIMIT_MS })
        .not.toBeNull();
      expect(isShown(sourceEditor)).toBe(false);
      expect(modeToggle()).toHaveAttribute('aria-pressed', 'false');
      expect(readPersistedMode()).toBe('wysiwyg');
    },
  );

  test.each(CAPABILITIES)(
    'in $host with the window mode Markdown source, choosing Visual on the page shows its visual editor',
    async ({ capability }) => {
      enterWindow(capability);
      const { sourceEditor } = await openDeckWithCaretOnSlidesLine('source');
      await type(RETYPE.keys, 'slow');
      await typedOut(RETYPE.expected);
      expect(deckText()).toBe(RETYPE.expected);
      expect(modeToggle()).toHaveAttribute('aria-pressed', 'true');
      expect(modeToggle().getAttribute('aria-disabled')).not.toBe('true');
      expect(shownVisualEditor()).toBeNull();

      await userEvent.click(modeToggle());

      await expect
        .poll(() => shownVisualEditor(), { timeout: EDITOR_MOUNT_LIMIT_MS })
        .not.toBeNull();
      expect(isShown(sourceEditor)).toBe(false);
      expect(modeToggle()).toHaveAttribute('aria-pressed', 'false');
    },
  );

  test.each(CAPABILITIES)(
    'in $host with the window mode Visual, closing the page and opening it again shows it in the visual editor',
    async ({ capability }) => {
      enterWindow(capability);
      const { view } = await openDeckWithCaretOnSlidesLine('wysiwyg');
      await type(RETYPE.keys, 'fast');
      await typedOut(RETYPE.expected);

      poolEntries.length = 0;
      show(null, []);
      view.rerender(<Window />);
      await expect
        .poll(() => document.querySelector(`[data-ok-activity-host="${DECK}"]`))
        .toBeNull();

      const reopened = openPoolEntry(DECK, RETYPE.expected, `pool-${DECK}-reopened`);
      poolEntries.push(reopened);
      show(reopened, [DECK]);
      view.rerender(<Window />);

      await expect
        .poll(() => shownEditorsOf(DECK), { timeout: EDITOR_MOUNT_LIMIT_MS })
        .toEqual({ visual: true, source: false });
      expect(modeToggle()).toHaveAttribute('aria-pressed', 'false');
      expect(documentPanelSourceModes()).toEqual(['false']);
    },
  );
});
