import { type HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import { COLLABORATION_REJECTION } from '@inkeep/openknowledge-core/cloud-request-headers';
import { act, cleanup, render, renderHook, screen, waitFor } from '@testing-library/react';
import type { Editor } from '@tiptap/core';
import { type ReactNode, StrictMode, Suspense, useEffect } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { DocumentBoundary } from '@/components/DocumentBoundary';
import { DocumentErrorBoundary } from '@/components/DocumentErrorBoundary';
import { useCollaborationSession } from '@/lib/collaboration-session-context';
import { __resetCacheForTests, parkTiptapEditor, peekTiptap } from './editor-cache';
import {
  __resetMountPromiseCache,
  mountPromiseHasResolved,
  mountTiptapEditorPromise,
} from './mount-promise';
import type { ProviderPool } from './provider-pool';
import { __resetSyncPromiseCache, registerLocalCopy } from './sync-promise';

let currentCollabUrl: string | null = 'ws://localhost:1/collab';

vi.doMock('@/lib/use-collab-url', () => ({
  useCollabUrl: () => ({
    collabUrl: currentCollabUrl,
    attempts: 0,
    terminal: false,
    lastError: null,
    retry: () => {},
  }),
}));

const { DocumentProvider, useDocumentContext, useDocumentTransition } = await import(
  './DocumentContext'
);

const originalFetch = globalThis.fetch;

const EFFECT_RUN_CAP = 25;

let effectRuns = 0;
let consumerCommits = 0;

function NavigationEffectShape({ documentPath }: { documentPath: string }) {
  const { openTargetTransition } = useDocumentTransition();
  useEffect(() => {
    effectRuns += 1;
    if (effectRuns > EFFECT_RUN_CAP) return;
    openTargetTransition({ kind: 'doc', target: documentPath, documentPath });
  }, [openTargetTransition, documentPath]);
  return null;
}

function SnapshotConsumer() {
  const { poolEntries } = useDocumentContext();
  useEffect(() => {
    consumerCommits += 1;
  });
  return <span data-testid="pool-size">{poolEntries.length}</span>;
}

function ProviderHarness({ children }: { children: ReactNode }) {
  return <DocumentProvider>{children}</DocumentProvider>;
}

function getPool(): { open(documentPath: string): unknown } {
  const pool = (window as unknown as { __providerPool?: { open(documentPath: string): unknown } })
    .__providerPool;
  if (!pool) throw new Error('__providerPool not exposed');
  return pool;
}

async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe('DocumentContext pool-snapshot stability', () => {
  afterEach(() => {
    cleanup();
    __resetCacheForTests();
    __resetMountPromiseCache();
    vi.restoreAllMocks();
    currentCollabUrl = 'ws://localhost:1/collab';
    effectRuns = 0;
    consumerCommits = 0;
    globalThis.fetch = originalFetch;
    window.localStorage.clear();
    window.location.hash = '';
  });

  test('changing projects disposes the old owner and publishes a fresh session', async () => {
    globalThis.fetch = vi.fn(() => Promise.reject(new Error('unexpected fetch'))) as never;
    function SessionConsumer() {
      const { collaborationSession } = useDocumentContext();
      return <span data-testid="session-id">{collaborationSession?.id}</span>;
    }
    const destroy = vi.spyOn(HocuspocusProviderWebsocket.prototype, 'destroy');
    try {
      const view = render(
        <DocumentProvider>
          <SessionConsumer />
        </DocumentProvider>,
      );
      await settle();
      const original = screen.getByTestId('session-id').textContent;
      currentCollabUrl = 'ws://localhost:2/collab';
      view.rerender(
        <DocumentProvider>
          <SessionConsumer />
        </DocumentProvider>,
      );
      await settle();
      expect(screen.getByTestId('session-id').textContent).not.toBe(original);
      expect(destroy).toHaveBeenCalledTimes(1);
      view.unmount();
      expect(destroy).toHaveBeenCalledTimes(2);
    } finally {
      destroy.mockRestore();
    }
  });

  test('a collab URL that drops to null and returns gives remounted children a live session', async () => {
    globalThis.fetch = vi.fn(() => Promise.reject(new Error('unexpected fetch'))) as never;
    const failures: unknown[] = [];
    const sessions: string[] = [];
    function SessionUser() {
      const { collaborationSession } = useDocumentContext();
      useEffect(() => {
        if (collaborationSession === null) return;
        sessions.push(collaborationSession.id);
        try {
          collaborationSession.createProvider({ name: 'probe' }).destroy();
        } catch (error) {
          failures.push(error);
        }
      }, [collaborationSession]);
      return null;
    }
    function Host() {
      return currentCollabUrl === null ? null : <SessionUser />;
    }
    const view = render(
      <DocumentProvider>
        <Host />
      </DocumentProvider>,
    );
    await settle();
    currentCollabUrl = null;
    view.rerender(
      <DocumentProvider>
        <Host />
      </DocumentProvider>,
    );
    await settle();
    currentCollabUrl = 'ws://localhost:1/collab';
    view.rerender(
      <DocumentProvider>
        <Host />
      </DocumentProvider>,
    );
    await settle();
    expect(failures).toEqual([]);
    expect(new Set(sessions).size).toBe(2);
  });

  test('the leaf session hook reads the session DocumentProvider publishes, and refuses to run outside it', async () => {
    globalThis.fetch = vi.fn(() => Promise.reject(new Error('unexpected fetch'))) as never;
    const reads: Array<{ context: string | undefined; leaf: string | undefined }> = [];
    function Reader() {
      const { collaborationSession } = useDocumentContext();
      const leaf = useCollaborationSession();
      reads.push({ context: collaborationSession?.id, leaf: leaf?.id });
      return null;
    }
    render(
      <DocumentProvider>
        <Reader />
      </DocumentProvider>,
    );
    await settle();
    const last = reads.at(-1);
    expect(last?.context).toBeDefined();
    expect(last?.leaf).toBe(last?.context);
    expect(() => renderHook(() => useCollaborationSession())).toThrow(
      'useCollaborationSession must be used within <DocumentProvider />',
    );
  });

  test('StrictMode cleans each project session on replay and root unmount', async () => {
    globalThis.fetch = vi.fn(() => Promise.reject(new Error('unexpected fetch'))) as never;
    const destroy = vi.spyOn(HocuspocusProviderWebsocket.prototype, 'destroy');
    try {
      const view = render(
        <StrictMode>
          <DocumentProvider>
            <SnapshotConsumer />
          </DocumentProvider>
        </StrictMode>,
      );
      await settle();
      expect(destroy).toHaveBeenCalledTimes(1);
      view.unmount();
      expect(destroy).toHaveBeenCalledTimes(2);
    } finally {
      destroy.mockRestore();
    }
  });

  test('a navigation effect that re-opens its own target settles instead of looping', async () => {
    globalThis.fetch = vi.fn(() => Promise.reject(new Error('unexpected fetch'))) as never;

    render(<NavigationEffectShape documentPath="Loop.md" />, { wrapper: ProviderHarness });
    await waitFor(() => expect(getPool().open('Loop.md')).not.toBeNull());
    await settle();
    await settle();
    const runsAtQuiescence = effectRuns;

    expect(runsAtQuiescence).toBeLessThan(EFFECT_RUN_CAP / 2);

    await settle();
    await settle();
    expect(effectRuns).toBe(runsAtQuiescence);
  });

  test('re-opening an already-pooled doc does not re-render snapshot consumers', async () => {
    globalThis.fetch = vi.fn(() => Promise.reject(new Error('unexpected fetch'))) as never;

    render(<SnapshotConsumer />, { wrapper: ProviderHarness });
    await settle();

    const pool = getPool();
    const sizeBefore = Number(screen.getByTestId('pool-size').textContent);
    const commitsBeforeAdmission = consumerCommits;

    await act(async () => {
      pool.open('Warm.md');
    });
    await settle();

    expect(Number(screen.getByTestId('pool-size').textContent)).toBe(sizeBefore + 1);
    expect(consumerCommits).toBeGreaterThan(commitsBeforeAdmission);

    const commitsAfterAdmission = consumerCommits;
    await act(async () => {
      pool.open('Warm.md');
      pool.open('Warm.md');
    });
    await settle();

    expect(consumerCommits).toBe(commitsAfterAdmission);
  });

  test.each(['unmount', 'project replacement'] as const)(
    '%s invalidates parked editors and mount promises before reopening the same document',
    async (retirement) => {
      globalThis.fetch = vi.fn(async () => new Response(null, { status: 404 }));
      vi.spyOn(HocuspocusProviderWebsocket.prototype, 'connect').mockResolvedValue(undefined);
      let view = render(
        <DocumentProvider>
          <SnapshotConsumer />
        </DocumentProvider>,
      );
      await settle();
      const documentPath = `owner-retirement-${crypto.randomUUID()}.md`;

      async function cacheEditor() {
        const pool = window.__providerPool;
        if (!pool) throw new Error('project pool missing');
        let provider: HocuspocusProvider;
        await act(async () => {
          const entry = pool.open(documentPath);
          if (entry?.kind !== 'active') throw new Error('active provider missing');
          provider = entry.provider;
        });
        const dom = document.createElement('div');
        const destroy = vi.fn();
        const editor = {
          editorView: { dom, scrollDOM: dom },
          commands: { focus() {} },
          mount(target: HTMLElement) {
            target.appendChild(dom);
          },
          destroy,
          isDestroyed: false,
        } as unknown as Editor;
        const mount = mountTiptapEditorPromise({
          documentPath,
          mountId: crypto.randomUUID(),
          construct: () => ({
            editor,
            ydoc: provider.document,
            ytext: provider.document.getText('source'),
            provider,
          }),
        });
        const cached = await mount;
        parkTiptapEditor(cached);
        return { cached, mount, destroy };
      }

      const original = await cacheEditor();
      expect(peekTiptap(documentPath)).toBe(original.cached);
      expect(mountPromiseHasResolved(documentPath)).toBe(true);
      expect(original.destroy).not.toHaveBeenCalled();

      if (retirement === 'unmount') {
        view.unmount();
      } else {
        currentCollabUrl = 'ws://localhost:2/collab';
        view.rerender(
          <DocumentProvider>
            <SnapshotConsumer />
          </DocumentProvider>,
        );
      }

      expect(peekTiptap(documentPath)).toBeUndefined();
      expect(mountPromiseHasResolved(documentPath)).toBe(false);
      expect(original.destroy).toHaveBeenCalledOnce();
      if (retirement === 'unmount') {
        view = render(
          <DocumentProvider>
            <SnapshotConsumer />
          </DocumentProvider>,
        );
      }
      await settle();
      const replacement = await cacheEditor();
      expect(replacement.mount).not.toBe(original.mount);
      expect(replacement.cached.provider).not.toBe(original.cached.provider);
      expect(peekTiptap(documentPath)?.provider).toBe(replacement.cached.provider);
      view.unmount();
      expect(replacement.destroy).toHaveBeenCalledOnce();
    },
  );
});

test('a late page-size denial reaches the mounted document through the pool snapshot and recovers without discarding its copy', async () => {
  const captured: { pool: ProviderPool | null } = { pool: null };
  const originalPath = window.location.pathname;
  window.history.replaceState(null, '', '/projects/0195ca00-0000-7000-8000-000000000001/');
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  globalThis.fetch = vi.fn(() => Promise.reject(new Error('unexpected fetch'))) as never;
  function LocalDocument() {
    const { poolEntries, providerPool } = useDocumentContext();
    captured.pool = providerPool;
    const entry = poolEntries.find((item) => item.documentPath === 'late-page-size');
    if (!entry) return <span>Waiting for document</span>;
    return (
      <DocumentErrorBoundary
        activePath={entry.documentPath}
        collaborationError={entry.collaborationError}
        onRecycle={() => {}}
      >
        <Suspense fallback={<span>Opening saved copy</span>}>
          <DocumentBoundary
            documentPath={entry.documentPath}
            provider={entry.provider}
            collaborationError={entry.collaborationError}
          >
            <span data-testid="local-page-copy">
              {entry.provider.document.getText('source').toString()}
            </span>
          </DocumentBoundary>
        </Suspense>
      </DocumentErrorBoundary>
    );
  }
  try {
    render(
      <DocumentProvider>
        <LocalDocument />
      </DocumentProvider>,
    );
    await waitFor(() => expect(captured.pool).not.toBeNull());
    const pool = captured.pool;
    if (!pool) throw new Error('The document provider did not publish its pool.');
    let entry: ReturnType<ProviderPool['open']>;
    await act(async () => {
      entry = pool.open('late-page-size');
      if (!entry) throw new Error('The document pool refused the fixture document.');
      entry.provider.document.getText('source').insert(0, 'Saved copy plus an unsent edit');
      registerLocalCopy('late-page-size', entry.provider, Promise.resolve(true));
    });
    await waitFor(() =>
      expect(screen.getByTestId('local-page-copy').textContent).toBe(
        'Saved copy plus an unsent edit',
      ),
    );
    const before = pool.peek('late-page-size');
    if (!before) throw new Error('The opened document disappeared.');
    const provider = before.provider;
    const doc = provider.document;
    const unsynced = provider.unsyncedChanges;
    expect(unsynced).toBeGreaterThan(0);
    await act(async () =>
      provider.emit('authenticationFailed', {
        reason: COLLABORATION_REJECTION.documentOpenTooLarge,
      }),
    );
    await waitFor(() =>
      expect(screen.getByRole('heading', { name: 'File too large to open' })).toBeTruthy(),
    );
    expect(screen.getByRole('alert').textContent).toContain(
      'split it into linked pages without losing content',
    );
    expect(
      screen.getByRole('button', { name: 'Check again after the page is smaller' }),
    ).toBeTruthy();
    expect(pool.peek('late-page-size')?.provider).toBe(provider);
    expect(provider.document).toBe(doc);
    expect(doc.getText('source').toString()).toBe('Saved copy plus an unsent edit');
    expect(provider.unsyncedChanges).toBe(unsynced);
    await act(async () => provider.emit('synced', { state: false }));
    expect(screen.getByRole('heading', { name: 'File too large to open' })).toBeTruthy();
    await act(async () => {
      provider.synced = true;
    });
    await waitFor(() =>
      expect(screen.getByTestId('local-page-copy').textContent).toBe(
        'Saved copy plus an unsent edit',
      ),
    );
    expect(screen.queryByRole('heading', { name: 'File too large to open' })).toBeNull();
    expect(pool.peek('late-page-size')?.provider).toBe(provider);
    expect(provider.document).toBe(doc);
  } finally {
    cleanup();
    __resetSyncPromiseCache();
    __resetCacheForTests();
    __resetMountPromiseCache();
    window.localStorage.clear();
    vi.restoreAllMocks();
    globalThis.fetch = originalFetch;
    window.history.replaceState(null, '', originalPath);
  }
});
