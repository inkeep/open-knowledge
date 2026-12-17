import { afterEach, describe, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { CollaborationLifecycle } from '../lib/collaboration-lifecycle';
import { createClientPersistence, UNKNOWN_BRANCH_SENTINEL } from './client-persistence';
import { ProviderPool } from './provider-pool.test-helper';
import { localBrainScope } from './stored-names.test-helper';

let pool: ProviderPool | undefined;

afterEach(() => {
  pool?.dispose();
  vi.useRealTimers();
});

describe('provider pool suspension', () => {
  test('keeps a clean document and its undo manager across suspension', async () => {
    vi.useFakeTimers();
    const lifecycle = new CollaborationLifecycle({ graceMs: 100 });
    lifecycle.setEnabled(true);
    pool = new ProviderPool(3, 'ws://localhost:1/collab', { lifecycle });
    const entry = pool.open('clean');
    if (!entry) throw new Error('expected entry');
    const doc = entry.provider.document;
    const undo = new Y.UndoManager(doc.getText('source'));
    lifecycle.setHidden(true);
    await vi.advanceTimersByTimeAsync(100);
    expect(entry.syncState).toBe('suspended');
    expect(pool.open('clean')?.provider.document).toBe(doc);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(pool.entries.get('clean')).toBe(entry);
    lifecycle.setHidden(false);
    expect(entry.syncState).toBe('connecting');
    expect(entry.provider.document).toBe(doc);
    doc.getText('source').insert(0, 'still editable');
    undo.undo();
    expect(doc.getText('source').toString()).toBe('');
    undo.destroy();
  });

  test('does not suspend unpersisted edits even if handshake state says synced', async () => {
    vi.useFakeTimers();
    const lifecycle = new CollaborationLifecycle({ graceMs: 100 });
    lifecycle.setEnabled(true);
    pool = new ProviderPool(3, 'ws://localhost:1/collab', { lifecycle });
    const entry = pool.open('dirty');
    if (!entry) throw new Error('expected entry');
    entry.provider.document.getText('source').insert(0, 'keep me');
    entry.provider.emit('synced', { state: true });
    lifecycle.setHidden(true);
    await vi.advanceTimersByTimeAsync(100);
    expect(lifecycle.isSuspended).toBe(false);
    expect(entry.syncState).not.toBe('suspended');
    expect(entry.provider.document.getText('source').toString()).toBe('keep me');
  });

  test('commits pending edits to IndexedDB before suspending', async () => {
    const lifecycle = new CollaborationLifecycle({ graceMs: 5 });
    lifecycle.setEnabled(true);
    pool = new ProviderPool(3, 'ws://localhost:1/collab', {
      lifecycle,
      peekStoredLineageEpoch: async () => null,
    });
    pool.setExpectedServerInstanceId('lifecycle-persistence');
    const entry = pool.open('persisted');
    if (!entry) throw new Error('expected entry');
    await vi.waitFor(() => expect(entry.persistence).not.toBeNull());
    entry.provider.document.getText('source').insert(0, 'durable edit');
    lifecycle.setHidden(true);
    await vi.waitFor(() => expect(entry.syncState).toBe('suspended'));
    expect(entry.provider.document.getText('source').toString()).toBe('durable edit');
    lifecycle.setHidden(false);
    expect(entry.provider.document.getText('source').toString()).toBe('durable edit');
    pool.dispose();
    const restored = new Y.Doc();
    const persistence = createClientPersistence({
      storageScope: localBrainScope(),
      branch: UNKNOWN_BRANCH_SENTINEL,
      serverInstanceId: 'lifecycle-persistence',
      documentPath: 'persisted',
      doc: restored,
    });
    try {
      await persistence.whenSynced;
      expect(restored.getText('source').toString()).toBe('durable edit');
    } finally {
      await persistence.destroy();
      restored.destroy();
    }
  });

  test('keeps visible windows connected regardless of elapsed time', async () => {
    vi.useFakeTimers();
    const lifecycle = new CollaborationLifecycle({ graceMs: 100 });
    lifecycle.setEnabled(true);
    pool = new ProviderPool(3, 'ws://localhost:1/collab', { lifecycle });
    const entry = pool.open('reading');
    if (!entry) throw new Error('expected entry');
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(lifecycle.isSuspended).toBe(false);
    expect(entry.syncState).not.toBe('suspended');
    expect(pool.entries.get('reading')).toBe(entry);
  });
});
