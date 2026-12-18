import type { HocuspocusProvider } from '@hocuspocus/provider';
import { act, cleanup, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { CollaborationLifecycle } from '@/lib/collaboration-lifecycle';
import { CollaborationSession } from '@/lib/collaboration-session';
import { CollaborationSessionContext } from '@/lib/collaboration-session-context';
import {
  __liveDocPoolSize,
  acquireLiveDocProvider,
  disposeLiveDocPool,
  LIVE_DOC_OBSERVE_DEBOUNCE_MS,
  LIVE_DOC_POOL_MAX,
  LIVE_DOC_SYNC_WATCHDOG_MS,
  LiveDocAccessContext,
  releaseLiveDocProvider,
  useLiveDocText,
} from './live-doc-pool';

let session: CollaborationSession;

function SessionProvider({ children }: { children: ReactNode }) {
  return <CollaborationSessionContext value={session}>{children}</CollaborationSessionContext>;
}

function lastProvider(): HocuspocusProvider {
  const p = vi.mocked(session.createProvider).mock.results.at(-1)?.value;
  if (!p) throw new Error('no provider constructed');
  return p;
}

function setSource(p: HocuspocusProvider, text: string) {
  const ytext = p.document.getText('source');
  p.document.transact(() => {
    ytext.delete(0, ytext.length);
    ytext.insert(0, text);
  });
}

describe('useLiveDocText', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    session = new CollaborationSession('ws://127.0.0.1:4321/collab', new CollaborationLifecycle());
    vi.spyOn(session.websocket, 'connect').mockResolvedValue(undefined);
    vi.spyOn(session, 'createProvider');
  });
  afterEach(() => {
    cleanup();
    disposeLiveDocPool();
    session.dispose();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  test('refuses to open a provider where live-document access is off', () => {
    const { result } = renderHook(() => useLiveDocText('tests/board.excalidraw'), {
      wrapper: ({ children }) => (
        <SessionProvider>
          <LiveDocAccessContext value={false}>{children}</LiveDocAccessContext>
        </SessionProvider>
      ),
    });
    expect(result.current).toEqual({ kind: 'loading' });
    expect(session.createProvider).not.toHaveBeenCalled();
    expect(__liveDocPoolSize()).toBe(0);
  });

  test('maps sync-with-content to ready, and debounces live updates', () => {
    const { result } = renderHook(() => useLiveDocText('tests/board.excalidraw'), {
      wrapper: SessionProvider,
    });
    expect(result.current).toEqual({ kind: 'loading' });

    const provider = lastProvider();
    act(() => {
      setSource(provider, '{"elements":[]}');
      provider.synced = true;
    });
    expect(result.current).toEqual({ kind: 'ready', text: '{"elements":[]}' });

    act(() => {
      setSource(provider, '{"elements":[{"id":"a"}]}');
    });
    expect(result.current).toEqual({ kind: 'ready', text: '{"elements":[]}' });
    act(() => {
      vi.advanceTimersByTime(LIVE_DOC_OBSERVE_DEBOUNCE_MS + 1);
    });
    expect(result.current).toEqual({ kind: 'ready', text: '{"elements":[{"id":"a"}]}' });
  });

  test('a reconnect replay of identical text preserves status identity', () => {
    const { result } = renderHook(() => useLiveDocText('tests/board.excalidraw'), {
      wrapper: SessionProvider,
    });
    const provider = lastProvider();
    act(() => {
      setSource(provider, '{"elements":[]}');
      provider.synced = true;
    });
    const before = result.current;

    act(() => {
      provider.synced = false;
      provider.synced = true;
    });
    expect(result.current).toBe(before);
  });

  test('maps confirmed-synced-and-empty to empty, not an error', () => {
    const { result } = renderHook(() => useLiveDocText('tests/blank.excalidraw'), {
      wrapper: SessionProvider,
    });
    act(() => {
      lastProvider().synced = true;
    });
    expect(result.current).toEqual({ kind: 'empty' });
  });

  test('the watchdog maps never-synced to unreachable AND releases the provider', () => {
    const { result } = renderHook(() => useLiveDocText('tests/gone.excalidraw'), {
      wrapper: SessionProvider,
    });
    expect(__liveDocPoolSize()).toBe(1);
    const destroyed = vi.fn();
    lastProvider().on('destroy', destroyed);

    act(() => {
      vi.advanceTimersByTime(LIVE_DOC_SYNC_WATCHDOG_MS + 1);
    });
    expect(result.current).toEqual({ kind: 'unreachable' });
    expect(__liveDocPoolSize()).toBe(0);
    expect(destroyed).toHaveBeenCalledTimes(1);
  });

  test('unmount after a watchdog release does not double-decrement a fresh entry', () => {
    const first = renderHook(() => useLiveDocText('tests/gone.excalidraw'), {
      wrapper: SessionProvider,
    });
    act(() => {
      vi.advanceTimersByTime(LIVE_DOC_SYNC_WATCHDOG_MS + 1);
    });
    renderHook(() => useLiveDocText('tests/gone.excalidraw'), { wrapper: SessionProvider });
    expect(__liveDocPoolSize()).toBe(1);

    first.unmount();
    expect(__liveDocPoolSize()).toBe(1);
  });

  test('a bumped retryToken re-enters the acquire cycle', () => {
    const { result, rerender } = renderHook(
      ({ token }: { token: number }) => useLiveDocText('tests/gone.excalidraw', token),
      { wrapper: SessionProvider, initialProps: { token: 0 } },
    );
    act(() => {
      vi.advanceTimersByTime(LIVE_DOC_SYNC_WATCHDOG_MS + 1);
    });
    expect(result.current).toEqual({ kind: 'unreachable' });
    const providersBefore = vi.mocked(session.createProvider).mock.calls.length;

    rerender({ token: 1 });
    expect(result.current).toEqual({ kind: 'loading' });
    expect(session.createProvider).toHaveBeenCalledTimes(providersBefore + 1);
    act(() => {
      const provider = lastProvider();
      setSource(provider, '{"elements":[]}');
      provider.synced = true;
    });
    expect(result.current).toEqual({ kind: 'ready', text: '{"elements":[]}' });
  });

  test('a null docName maps to unreachable', () => {
    const { result } = renderHook(() => useLiveDocText(null), { wrapper: SessionProvider });
    expect(result.current).toEqual({ kind: 'unreachable' });
    expect(session.createProvider).not.toHaveBeenCalled();
  });

  test('two consumers of one doc share a provider and release refcounted', () => {
    const a = renderHook(() => useLiveDocText('tests/shared.excalidraw'), {
      wrapper: SessionProvider,
    });
    const b = renderHook(() => useLiveDocText('tests/shared.excalidraw'), {
      wrapper: SessionProvider,
    });
    expect(session.createProvider).toHaveBeenCalledTimes(1);
    expect(__liveDocPoolSize()).toBe(1);
    a.unmount();
    expect(__liveDocPoolSize()).toBe(1);
    b.unmount();
    expect(__liveDocPoolSize()).toBe(0);
  });

  test('the hard cap refuses the overflow acquire as at-capacity, not unreachable', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      for (let i = 0; i < LIVE_DOC_POOL_MAX; i++) {
        const acquired = acquireLiveDocProvider(`tests/fill-${i}.excalidraw`, session);
        expect(acquired.ok).toBe(true);
      }
      expect(__liveDocPoolSize()).toBe(LIVE_DOC_POOL_MAX);

      const overflow = acquireLiveDocProvider('tests/one-more.excalidraw', session);
      expect(overflow).toEqual({ ok: false, reason: 'at-capacity' });
      expect(__liveDocPoolSize()).toBe(LIVE_DOC_POOL_MAX);

      const shared = acquireLiveDocProvider('tests/fill-0.excalidraw', session);
      if (!shared.ok) throw new Error('expected the existing entry to be shared');
      expect(shared.entry.refcount).toBe(2);
      releaseLiveDocProvider('tests/fill-0.excalidraw', session);
      expect(shared.entry.refcount).toBe(1);

      const { result } = renderHook(() => useLiveDocText('tests/overflow.excalidraw'), {
        wrapper: SessionProvider,
      });
      expect(result.current).toEqual({ kind: 'at-capacity' });
    } finally {
      warn.mockRestore();
    }
  });
});
