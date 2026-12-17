import type { HocuspocusProvider } from '@hocuspocus/provider';
import { cloudBrainBaseUrl } from '@inkeep/openknowledge-core/cloud-brain-url';
import type {
  CloudFolderState,
  CloudFolderStateEvent,
  CloudFolderStuckDoc,
} from '@inkeep/openknowledge-core/desktop-bridge';
import {
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import type { Editor } from '@tiptap/core';
import { type ReactNode, useEffect } from 'react';
import { ErrorBoundary } from 'react-error-boundary';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import * as Y from 'yjs';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { publishAskComposerHeight } from '@/editor/ask-composer-inset';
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
    TiptapEditor: () => {
      useEffect(() => {}, []);
      return <div data-testid="tiptap-editor" tabIndex={-1} />;
    },
  };
});
vi.doMock('@/editor/SourceEditor', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/editor/SourceEditor')>();
  return { ...actual, SourceEditor: () => <div data-testid="source-editor" tabIndex={-1} /> };
});
vi.doMock('./SlidePreview', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./SlidePreview')>();
  return { ...actual, SlidePreview: () => <div data-testid="slide-preview" /> };
});
const refusedDocs = new Set<string>();
vi.doMock('./DocumentBoundary', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./DocumentBoundary')>();
  return {
    ...actual,
    DocumentBoundary: ({
      documentPath,
      children,
    }: {
      documentPath: string;
      children: ReactNode;
    }) => {
      if (refusedDocs.has(documentPath)) throw new Error(`Access refused for "${documentPath}"`);
      return <>{children}</>;
    },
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
vi.doMock('./DiffViewBoundary', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./DiffViewBoundary')>();
  return {
    ...actual,
    DiffViewBoundary: ({ conflict }: { conflict: { file: string } }) => (
      <div data-testid="diff-view">{conflict.file}</div>
    ),
  };
});
vi.doMock('./EditorSkeleton', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./EditorSkeleton')>();
  return { ...actual, EditorSkeleton: () => <div data-testid="skeleton" /> };
});
vi.doMock('./PageHeader', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./PageHeader')>();
  return { ...actual, PageHeader: () => <div data-testid="page-header" tabIndex={-1} /> };
});
vi.doMock('./ManagedArtifactProperties', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./ManagedArtifactProperties')>();
  return {
    ...actual,
    ManagedArtifactProperties: () => <div data-testid="skill-properties" />,
  };
});
vi.doMock('./PropertyPanel', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./PropertyPanel')>();
  return { ...actual, PropertyPanel: () => <div data-testid="property-panel" tabIndex={-1} /> };
});

const CLOUD_SERVER = 'https://ok.example.com';
const BRAIN_ID = '33333333-3333-4333-8333-333333333333';
const BRAIN_URL = cloudBrainBaseUrl(CLOUD_SERVER, BRAIN_ID);

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}
const DOC = 'docs/notes.md';

const { enterBrain, switchBrainScope } = await import('@/lib/brain-scope');
const { EditorActivityPool } = await import('./EditorActivityPool');
const { publishStudioPaths } = await import('@/lib/studio-doc-views');
const { ConflictsProvider } = await import('@/hooks/use-conflicts');
const { _resetCloudFolderState } = await import('@/lib/cloud-folder-state');
const { __resetRenameSnapshotStore, __resetCacheForTests, mountTiptapEditor, peekTiptap } =
  await import('@/editor/editor-cache');
const { clearPendingSourceNavigationsForTest, peekPendingSourceNavigation } = await import(
  '@/editor/source-editor-navigation'
);

function stuckConflict(): CloudFolderStuckDoc {
  return {
    incidentId: 'incident-cloud-1',
    documentPath: DOC,
    relPath: DOC,
    reason: 'conflict',
    owner: 'user',
    shape: 'both-modified',
    detail: null,
    attempts: 0,
    since: 1_700_000_000_000,
    nextRetryAt: null,
  };
}

function folderState(stuck: readonly CloudFolderStuckDoc[]): CloudFolderState {
  return {
    projectUrl: BRAIN_URL,
    folder: '/Users/ada/Cloud notes',
    phase: stuck.length > 0 ? 'needs-attention' : 'up-to-date',
    pauseReason: null,
    progress: null,
    pending: 0,
    stuck,
    reachable: true,
    unseen: 0,
    activity: [],
    lastError: null,
    lastSyncedAt: null,
    updatedAt: 1_700_000_000_000,
  };
}

let emitFolderState: (event: CloudFolderStateEvent) => void = () => {};

function installCloudWindow(seed: CloudFolderState | null): void {
  const bridgeListeners = new Set<(event: CloudFolderStateEvent) => void>();
  emitFolderState = (event) => {
    for (const listener of bridgeListeners) listener(event);
  };
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: {
      platform: 'darwin',
      config: {},
      cloud: {
        getFolderState: async () => seed,
        onFolderState: (listener: (event: CloudFolderStateEvent) => void) => {
          bridgeListeners.add(listener);
          return () => bridgeListeners.delete(listener);
        },
      },
    },
  });
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: issued(parseCloudServer(CLOUD_SERVER)), accountId: 'usr_ada' },
      workspaceId: 'workspace',
      brainId: issued(parseCloudBrainId(BRAIN_ID)),
    },
    name: 'Cloud notes',
  });
}

function makeEntry(documentPath: string): FakePoolEntry {
  const document = new Y.Doc();
  const synced = new Set<() => void>();
  document.getText('source').insert(0, '# Notes\n\nbody\n');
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

function resetPool(): void {
  _resetCloudFolderState();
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
  refusedDocs.clear();
  poolEntries.length = 0;
  poolEntries.push(makeEntry(DOC));
}

function releasePool(): void {
  cleanup();
  __resetCacheForTests();
  _resetCloudFolderState();
  __resetRenameSnapshotStore();
  for (const entry of poolEntries) entry.provider.document.destroy();
  poolEntries.length = 0;
  switchBrainScope({ brainPath: null });
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: undefined,
  });
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
}

describe('ActivityEntry — a cloud window swaps from folder state', () => {
  beforeEach(resetPool);
  afterEach(releasePool);

  test('a stuck conflict swaps the editor for the diff view without any conflicts fetch', async () => {
    installCloudWindow(folderState([stuckConflict()]));

    render(
      <ConflictsProvider>
        <EditorActivityPool activePath={DOC} isSourceMode={false} onRecycle={() => {}} />
      </ConflictsProvider>,
    );

    const diff = await screen.findByTestId('diff-view');
    expect(diff.textContent).toBe('docs/notes.md');
    expect(screen.queryByTestId('tiptap-editor')).toBeNull();
  });

  test('a non-conflict stuck entry never swaps the editor', async () => {
    installCloudWindow(
      folderState([{ ...stuckConflict(), reason: 'internal', owner: 'system', shape: null }]),
    );

    render(
      <ConflictsProvider>
        <EditorActivityPool activePath={DOC} isSourceMode={false} onRecycle={() => {}} />
      </ConflictsProvider>,
    );

    await screen.findByTestId('tiptap-editor');
    expect(screen.queryByTestId('diff-view')).toBeNull();
  });

  test('the editor comes back when the host clears the stuck entry', async () => {
    installCloudWindow(folderState([stuckConflict()]));

    render(
      <ConflictsProvider>
        <EditorActivityPool activePath={DOC} isSourceMode={false} onRecycle={() => {}} />
      </ConflictsProvider>,
    );
    await screen.findByTestId('diff-view');

    emitFolderState({ projectUrl: BRAIN_URL, state: folderState([]) });

    await waitFor(() => {
      expect(screen.queryByTestId('diff-view')).toBeNull();
    });
    await screen.findByTestId('tiptap-editor');
  });

  test('a conflict on a page the cloud refuses opens its resolve view, even after the refusal landed first', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    refusedDocs.add(DOC);
    installCloudWindow(folderState([stuckConflict()]));

    render(
      <ConflictsProvider>
        <EditorActivityPool activePath={DOC} isSourceMode={false} onRecycle={() => {}} />
      </ConflictsProvider>,
    );

    const diff = await screen.findByTestId('diff-view');
    expect(diff.textContent).toBe('docs/notes.md');
    expect(screen.queryByTestId('document-error')).toBeNull();
  });

  test('enabling a cloud deck preserves the mounted source editor and its keyboard focus', async () => {
    installCloudWindow(folderState([]));
    const entry = poolEntries.find((candidate) => candidate.documentPath === DOC);
    if (!entry) throw new Error('Cloud deck fixture is missing');
    const destroyProvider = vi.fn();
    const provider = Object.assign(entry.provider, { destroy: destroyProvider });
    const destroyEditor = vi.fn();
    mountTiptapEditor({
      documentPath: DOC,
      container: document.createElement('div'),
      factory: () => ({
        editor: { destroy: destroyEditor, state: {} } as unknown as Editor,
        provider: provider as unknown as HocuspocusProvider,
        ydoc: provider.document,
        ytext: provider.document.getText('source'),
      }),
    });
    render(
      <ConflictsProvider>
        <EditorActivityPool activePath={DOC} isSourceMode={true} onRecycle={() => {}} />
      </ConflictsProvider>,
    );
    const editor = await screen.findByTestId('source-editor');
    editor.focus();
    expect(document.activeElement).toBe(editor);
    const source = entry.provider.document.getText('source');
    act(() => {
      source.delete(0, source.length);
      source.insert(0, '---\nslides: true\n---\n# Slides\n');
    });
    await screen.findByTestId('slide-deck-editor');
    expect(screen.getByTestId('source-editor')).toBe(editor);
    expect(document.activeElement).toBe(editor);
    expect(screen.queryByTestId('tiptap-editor')).toBeNull();
    expect(destroyEditor).toHaveBeenCalledOnce();
    expect(peekTiptap(DOC)).toBeUndefined();
    expect(destroyProvider).not.toHaveBeenCalled();
    expect(provider.document.isDestroyed).toBe(false);
  });

  test.each([
    ['the visual editor', 'tiptap-editor'],
    ['the page title', 'page-header'],
    ['the property panel', 'property-panel'],
    ['a control outside the editor', null],
  ])(
    'a visible document that becomes a cloud deck while %s holds focus hands focus to the source editor only from the visual surface',
    async (_name, focusedTestId) => {
      installCloudWindow(folderState([]));
      const entry = poolEntries.find((candidate) => candidate.documentPath === DOC);
      if (!entry) throw new Error('Cloud deck fixture is missing');
      const outside = document.createElement('input');
      document.body.append(outside);
      try {
        render(
          <ConflictsProvider>
            <EditorActivityPool activePath={DOC} isSourceMode={false} onRecycle={() => {}} />
          </ConflictsProvider>,
        );
        await screen.findByTestId('tiptap-editor');
        (focusedTestId ? screen.getByTestId(focusedTestId) : outside).focus();
        const source = entry.provider.document.getText('source');
        act(() => {
          source.delete(0, source.length);
          source.insert(0, '---\nslides: true\n---\n# Slides\n');
        });
        await screen.findByTestId('slide-deck-editor');
        expect(screen.queryByTestId('tiptap-editor')).toBeNull();
        expect(peekPendingSourceNavigation(DOC)).toEqual(focusedTestId ? { kind: 'focus' } : null);
      } finally {
        outside.remove();
      }
    },
  );

  test('a cloud deck in a window narrower than the side-by-side breakpoint keeps its source editor clear of the preview', async () => {
    const { innerWidth, innerHeight } = window;
    onTestFinished(() => page.viewport(innerWidth, innerHeight));
    await page.viewport(720, 520);
    const entry = poolEntries.find((candidate) => candidate.documentPath === DOC);
    if (!entry) throw new Error('Cloud deck fixture is missing');
    const source = entry.provider.document.getText('source');
    source.delete(0, source.length);
    source.insert(0, '---\nslides: true\n---\n# Slides\n');
    installCloudWindow(folderState([]));
    render(
      <div style={{ height: 344 }}>
        <ConflictsProvider>
          <EditorActivityPool activePath={DOC} isSourceMode={false} onRecycle={() => {}} />
        </ConflictsProvider>
      </div>,
    );
    const deck = await screen.findByTestId('slide-deck-editor');
    const editor = await screen.findByTestId('source-editor');
    editor.style.height = '500px';
    const preview = await screen.findByTestId('slide-preview');

    let visibleBottom = editor.getBoundingClientRect().bottom;
    for (let node = editor.parentElement; node && node !== deck; node = node.parentElement) {
      if (getComputedStyle(node).overflowY !== 'visible') {
        visibleBottom = Math.min(visibleBottom, node.getBoundingClientRect().bottom);
      }
    }
    expect(visibleBottom).toBeLessThanOrEqual(preview.getBoundingClientRect().top);
  });

  test('a cloud deck keeps its preview clear of the floating ask composer', async () => {
    onTestFinished(() => publishAskComposerHeight(null));
    publishAskComposerHeight(90);
    const entry = poolEntries.find((candidate) => candidate.documentPath === DOC);
    if (!entry) throw new Error('Cloud deck fixture is missing');
    const source = entry.provider.document.getText('source');
    source.delete(0, source.length);
    source.insert(0, '---\nslides: true\n---\n# Slides\n');
    installCloudWindow(folderState([]));
    render(
      <div data-testid="editor-host" style={{ height: 500 }}>
        <ConflictsProvider>
          <EditorActivityPool activePath={DOC} isSourceMode={false} onRecycle={() => {}} />
        </ConflictsProvider>
      </div>,
    );
    await screen.findByTestId('slide-deck-editor');
    const preview = await screen.findByTestId('slide-preview');
    const hostBottom = screen.getByTestId('editor-host').getBoundingClientRect().bottom;

    expect(preview.getBoundingClientRect().bottom).toBeLessThanOrEqual(hostBottom - 90);
  });

  test('a refused cloud slide deck opens its conflict view outside the refusing document boundary', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const entry = poolEntries.find((candidate) => candidate.documentPath === DOC);
    if (!entry) throw new Error('Cloud deck fixture is missing');
    const source = entry.provider.document.getText('source');
    source.delete(0, source.length);
    source.insert(0, '---\nslides: true\n---\n# Slides\n');
    installCloudWindow(folderState([]));
    const control = render(
      <ConflictsProvider>
        <EditorActivityPool activePath={DOC} isSourceMode={false} onRecycle={() => {}} />
      </ConflictsProvider>,
    );
    expect(await screen.findByTestId('slide-deck-editor')).toBeTruthy();
    expect(await screen.findByTestId('slide-preview')).toBeTruthy();
    control.unmount();
    refusedDocs.add(DOC);
    installCloudWindow(folderState([stuckConflict()]));

    render(
      <ConflictsProvider>
        <EditorActivityPool activePath={DOC} isSourceMode={false} onRecycle={() => {}} />
      </ConflictsProvider>,
    );

    expect((await screen.findByTestId('diff-view')).textContent).toBe('docs/notes.md');
    expect(screen.queryByTestId('document-error')).toBeNull();
    expect(screen.queryByTestId('slide-deck-editor')).toBeNull();
  });
});

const DEVICE_BRAIN_ID = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
const DEVICE_WINDOWS = [
  ['a folder brain', 'http://127.0.0.1:5173', '/Users/ada/notes'],
  ['a SQLite brain', 'http://127.0.0.1:52001', '/Users/ada/.openknowledge/projects/notes'],
] as const;

function installDeviceWindow(server: string, folder: string): void {
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: { platform: 'darwin', config: {} },
  });
  enterListedBrain({
    brain: { host: 'device', brainId: issued(parseDeviceBrainId(DEVICE_BRAIN_ID)) },
    server,
    name: 'notes',
    folder,
  });
}

function writeDeck(): void {
  const entry = poolEntries.find((candidate) => candidate.documentPath === DOC);
  if (!entry) throw new Error('Deck fixture is missing');
  const source = entry.provider.document.getText('source');
  source.delete(0, source.length);
  source.insert(0, '---\nslides: true\n---\n# Slides\n');
}

function renderPool() {
  return render(
    <ConflictsProvider>
      <EditorActivityPool activePath={DOC} isSourceMode={false} onRecycle={() => {}} />
    </ConflictsProvider>,
  );
}

describe('ActivityEntry — a deck in a device brain window', () => {
  beforeEach(resetPool);
  afterEach(releasePool);

  test.each(DEVICE_WINDOWS)(
    'a deck in a Desktop window showing %s opens in the source editor beside the slide preview',
    async (_name, server, folder) => {
      writeDeck();
      installDeviceWindow(server, folder);

      renderPool();

      expect(await screen.findByTestId('slide-deck-editor')).toBeTruthy();
      expect(screen.getByTestId('source-editor')).toBeTruthy();
      expect(await screen.findByTestId('slide-preview')).toBeTruthy();
      expect(screen.queryByTestId('tiptap-editor')).toBeNull();
    },
  );

  test('a refused local brain deck shows its document error and no slide preview', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    writeDeck();
    refusedDocs.add(DOC);
    const [, server, folder] = DEVICE_WINDOWS[0];
    installDeviceWindow(server, folder);

    renderPool();

    expect(await screen.findByTestId('document-error')).toBeTruthy();
    expect(screen.queryByTestId('slide-preview')).toBeNull();
  });

  test('a deck in the web app keeps the visual editor and shows no slide preview', async () => {
    writeDeck();

    renderPool();

    expect(await screen.findByTestId('tiptap-editor')).toBeTruthy();
    expect(screen.queryByTestId('slide-deck-editor')).toBeNull();
    expect(screen.queryByTestId('slide-preview')).toBeNull();
  });
});

describe("ActivityEntry — a skill's SKILL.md follows its tab's view", () => {
  const SKILL_DOC = '.claude/skills/release-notes/SKILL.md';

  beforeEach(() => {
    vi.stubGlobal('fetch', () => Promise.resolve(Response.json({ conflicts: [] })));
    poolEntries.length = 0;
    poolEntries.push(makeEntry(SKILL_DOC));
  });

  afterEach(() => {
    cleanup();
    __resetCacheForTests();
    publishStudioPaths(new Set());
    for (const entry of poolEntries) entry.provider.document.destroy();
    poolEntries.length = 0;
    vi.unstubAllGlobals();
  });

  test('switching view swaps the skill properties for the page header on the same editor', async () => {
    publishStudioPaths(new Set([SKILL_DOC]));
    render(
      <ConflictsProvider>
        <EditorActivityPool activePath={SKILL_DOC} isSourceMode={false} onRecycle={() => {}} />
      </ConflictsProvider>,
    );
    expect(await screen.findByTestId('skill-properties')).toBeTruthy();
    expect(screen.queryByTestId('page-header')).toBeNull();
    const editor = await screen.findByTestId('tiptap-editor');

    act(() => publishStudioPaths(new Set()));

    expect(await screen.findByTestId('page-header')).toBeTruthy();
    expect(screen.getByTestId('property-panel')).toBeTruthy();
    expect(screen.queryByTestId('skill-properties')).toBeNull();
    expect(screen.getByTestId('tiptap-editor')).toBe(editor);

    act(() => publishStudioPaths(new Set([SKILL_DOC])));

    expect(await screen.findByTestId('skill-properties')).toBeTruthy();
    expect(screen.queryByTestId('page-header')).toBeNull();
    expect(screen.getByTestId('tiptap-editor')).toBe(editor);
  });
});

expectPageListDoublesToConform('usePageList');
