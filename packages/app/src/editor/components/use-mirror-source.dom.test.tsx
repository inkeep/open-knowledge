import { act, cleanup, render, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type * as Y from 'yjs';

type SyncedListener = () => void;

class FakeProvider {
  static instances: FakeProvider[] = [];
  document: Y.Doc;
  name: string;
  private syncedListeners: SyncedListener[] = [];

  constructor(opts: { name: string; document: Y.Doc }) {
    this.document = opts.document;
    this.name = opts.name;
    FakeProvider.instances.push(this);
  }

  on(event: string, cb: SyncedListener) {
    if (event === 'synced') this.syncedListeners.push(cb);
  }

  emitSynced() {
    for (const cb of this.syncedListeners) cb();
  }

  destroy() {}
}

const session = {
  id: 'test-session',
  createProvider: (configuration: { name: string; document: Y.Doc }) =>
    new FakeProvider(configuration),
} as unknown as import('@/lib/collaboration-session').CollaborationSession;
vi.doMock('@/lib/collaboration-session-context', () => ({
  useCollaborationSession: () => session,
}));
vi.doMock('@/lib/managed-collaboration-provider', () => ({
  createCollaborationProvider: (configuration: { name: string; document: Y.Doc }) =>
    new FakeProvider(configuration),
  manageCollaborationProvider: () => ({ suspended: false, dispose: () => {} }),
}));
vi.doMock('@hocuspocus/provider', () => ({ HocuspocusProvider: FakeProvider }));

const { acquireLiveDocProvider, disposeLiveDocPool, LIVE_DOC_POOL_MAX } = await import(
  './live-doc-pool.ts'
);
const { useMirrorSource } = await import('./use-mirror-source.ts');
const { Mirror } = await import('./Mirror.tsx');

const SOURCE_MD = [
  '<MirrorSource id="intro">',
  '',
  'Hello from the source.',
  '',
  '</MirrorSource>',
].join('\n');

function lastProvider(): FakeProvider {
  const p = FakeProvider.instances.at(-1);
  if (!p) throw new Error('no provider constructed');
  return p;
}

function setSource(p: FakeProvider, text: string) {
  const ytext = p.document.getText('source');
  p.document.transact(() => {
    ytext.delete(0, ytext.length);
    ytext.insert(0, text);
  });
}

describe('useMirrorSource', () => {
  beforeEach(() => {
    FakeProvider.instances = [];
  });
  afterEach(() => {
    cleanup();
    disposeLiveDocPool();
  });

  test('a Mirror whose name was written as a number finds the source with that name', async () => {
    const { container } = render(<Mirror src="numbers" name={42} />);
    act(() => {
      const provider = lastProvider();
      setSource(provider, '<MirrorSource name="42">\n\nForty-two.\n\n</MirrorSource>');
      provider.emitSynced();
    });
    await waitFor(() => {
      expect(container.textContent).toContain('Forty-two.');
    });
  });

  test('a pool capacity refusal maps to at-capacity, never source-removed', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      for (let i = 0; i < LIVE_DOC_POOL_MAX; i++) {
        const acquired = acquireLiveDocProvider(`fill-${i}`, session);
        expect(acquired.ok).toBe(true);
      }

      const { result } = renderHook(() => useMirrorSource('one-more-doc', 'intro'));
      expect(result.current).toEqual({ kind: 'at-capacity' });
    } finally {
      warn.mockRestore();
    }
  });

  test('a reconnect replay of identical source preserves ready-status identity', () => {
    const { result } = renderHook(() => useMirrorSource('source-doc', 'intro'));
    const provider = lastProvider();
    act(() => {
      setSource(provider, SOURCE_MD);
      provider.emitSynced();
    });
    expect(result.current.kind).toBe('ready');
    const before = result.current;

    act(() => {
      provider.emitSynced();
    });
    expect(result.current).toBe(before);
  });
});
