import type { HocuspocusProvider } from '@hocuspocus/provider';
import { renderHook } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import type { LiveDocPoolEntry } from './live-doc-pool.ts';
import { useMirrorSource } from './use-mirror-source.ts';

const pool = vi.hoisted(() => {
  const entries = new Map<string, LiveDocPoolEntry>();
  return {
    entries,
    session: { id: 'session' },
    acquire: (documentPath: string) => {
      const entry = entries.get(documentPath);
      if (entry === undefined) throw new Error(`no live doc for ${documentPath}`);
      return { ok: true as const, entry };
    },
  };
});

vi.mock(import('@/lib/collaboration-session-context'), async (importOriginal) => ({
  ...(await importOriginal()),
  useCollaborationSession: () => pool.session as never,
}));

vi.mock(import('./live-doc-pool.ts'), async (importOriginal) => ({
  ...(await importOriginal()),
  useLiveDocAcquirer: () => pool.acquire,
  releaseLiveDocProvider: () => undefined,
}));

function liveDoc(markdown: string, synced: boolean): LiveDocPoolEntry {
  const ySource = new Y.Doc().getText('source');
  ySource.insert(0, markdown);
  return {
    provider: {} as HocuspocusProvider,
    ySource,
    refcount: 1,
    synced,
    suspended: false,
    subscribe: () => () => undefined,
  };
}

const SHARED_BLOCK = '<MirrorSource name="shared">\n\nFirst block\n\n</MirrorSource>\n';

test('a Mirror keeps its block while the same source loads again', () => {
  pool.entries.set('notes/first.md', liveDoc(SHARED_BLOCK, true));
  const view = renderHook(({ attempt }) => useMirrorSource('notes/first.md', 'shared', attempt), {
    initialProps: { attempt: 0 },
  });
  expect(view.result.current).toMatchObject({ kind: 'ready', src: 'notes/first.md' });
  const shown = view.result.current;

  pool.entries.set('notes/first.md', liveDoc('', false));
  view.rerender({ attempt: 1 });

  expect(view.result.current).toBe(shown);
});

test('a Mirror shows its loading state, not the old block, while a newly chosen source loads', () => {
  pool.entries.set('notes/first.md', liveDoc(SHARED_BLOCK, true));
  pool.entries.set('notes/second.md', liveDoc('', false));
  const view = renderHook(({ src }) => useMirrorSource(src, 'shared'), {
    initialProps: { src: 'notes/first.md' },
  });
  expect(view.result.current).toMatchObject({ kind: 'ready', src: 'notes/first.md' });

  view.rerender({ src: 'notes/second.md' });

  expect(view.result.current).toEqual({ kind: 'loading' });
});
