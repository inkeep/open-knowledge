import { randomUUID } from 'node:crypto';
import { SlidePreviewError } from '@inkeep/openknowledge-core/slides-preview';
import { expect, test, vi } from 'vitest';
import { PreviewManager, type PreviewRuntime, PreviewRuntimeStartError } from './manager.ts';

const source = (docId = randomUUID()) => ({
  projectId: 'project',
  docId,
  epoch: 'epoch',
  seq: 0,
  name: 'deck',
  content: '---\nslides: true\n---\n# Deck\n',
  assets: [],
});

test('a deck waiting on failed startup cleanup is retryable runtime, not capacity', async () => {
  const cleanup = { isAlive: () => true, stop: vi.fn().mockResolvedValue(undefined) };
  const manager = new PreviewManager('preview.localhost', Date.now, 30_000, 2, async () => {
    throw new PreviewRuntimeStartError(cleanup, new Error('startup failed'));
  });
  const deck = source();
  try {
    await manager.publish(deck);
    await expect(manager.open(deck.projectId, deck.docId, 'alice')).rejects.toThrow('cleanup');
    await expect(manager.publish({ ...deck, seq: 1 })).rejects.toMatchObject({
      diagnostic: { code: 'runtime' },
      retryable: true,
    });
  } finally {
    await manager.stop();
  }
});
const runtime = (): PreviewRuntime => ({
  id: randomUUID(),
  port: 1,
  upstreamToken: 'fixture',
  preset: 'default',
  isAlive: () => true,
  update: async () => {},
  stop: async () => {},
});

test('a retained startup owner preserves the original admission diagnostic and retry disposition', async () => {
  const cleanup = { isAlive: () => false, stop: vi.fn(async () => {}) };
  const manager = new PreviewManager('preview.localhost', Date.now, 30000, 2, async () => {
    throw new PreviewRuntimeStartError(
      cleanup,
      new SlidePreviewError({ code: 'asset', line: 7 }, false),
    );
  });
  const deck = source();
  try {
    await manager.publish(deck);
    await expect(manager.open(deck.projectId, deck.docId, 'alice')).rejects.toMatchObject({
      diagnostic: { code: 'asset', line: 7 },
      retryable: false,
    });
  } finally {
    await manager.stop();
  }
  expect(cleanup.stop).toHaveBeenCalledTimes(1);
});

test('retains failed startup ownership and quota until cleanup succeeds, without poisoning other decks', async () => {
  let now = 0;
  const cleanup = vi
    .fn()
    .mockRejectedValueOnce(new Error('held child'))
    .mockResolvedValue(undefined);
  const start = vi
    .fn()
    .mockRejectedValueOnce(
      new PreviewRuntimeStartError({ isAlive: () => true, stop: cleanup }, new Error('startup')),
    )
    .mockImplementation(async () => runtime());
  const manager = new PreviewManager('preview.localhost', () => now, 30_000, 1, start);
  const first = source();
  const next = source();
  try {
    await manager.publish(first);
    await expect(manager.open(first.projectId, first.docId, 'alice')).rejects.toBeInstanceOf(
      PreviewRuntimeStartError,
    );
    await manager.sweep();
    await expect.poll(() => cleanup.mock.calls.length).toBe(1);
    await expect(manager.publish(next)).rejects.toThrow('capacity');
    await manager.sweep();
    expect(cleanup).toHaveBeenCalledTimes(1);
    now = 1000;
    await manager.sweep();
    await expect
      .poll(async () => {
        try {
          await manager.publish(next);
          return true;
        } catch {
          return false;
        }
      })
      .toBe(true);
    const lease = await manager.open(next.projectId, next.docId, 'alice');
    expect(manager.admit(lease.hostname)).toBeDefined();
    expect(cleanup).toHaveBeenCalledTimes(2);
  } finally {
    await manager.stop();
  }
});

test('an update preserves its diagnostic and invalidates access even when cleanup fails', async () => {
  const active = runtime();
  active.update = async () => {
    throw new SlidePreviewError({ code: 'asset', line: 7 }, false);
  };
  active.stop = vi.fn().mockRejectedValueOnce(new Error('cleanup')).mockResolvedValue(undefined);
  const manager = new PreviewManager('preview.localhost', Date.now, 30_000, 2, async () => active);
  const deck = source();
  try {
    await manager.publish(deck);
    const lease = await manager.open(deck.projectId, deck.docId, 'alice');
    await manager.publish({ ...deck, seq: 1, content: deck.content.replace('Deck', 'Changed') });
    expect(manager.state(lease.id, deck.projectId, 'alice')).toMatchObject({
      status: 'failed',
      diagnostic: { code: 'asset', line: 7 },
    });
    expect(manager.admit(lease.hostname)).toBeUndefined();
    await manager.sweep();
    await expect.poll(() => manager.state(lease.id, deck.projectId, 'alice')).toBeUndefined();
  } finally {
    await manager.stop();
  }
});

test('retiring cleanup is single-flight and never blocks another deck or a sweep', async () => {
  let settle: (() => void) | undefined;
  const slowStop = vi.fn(() => {
    const { promise, resolve } = Promise.withResolvers<void>();
    settle = resolve;
    return promise;
  });
  const start = vi
    .fn()
    .mockImplementationOnce(async () => ({ ...runtime(), stop: slowStop }))
    .mockImplementation(async () => runtime());
  const manager = new PreviewManager('preview.localhost', () => 0, 30_000, 2, start);
  const first = source(),
    next = source();
  await manager.publish(first);
  const lease = await manager.open(first.projectId, first.docId, 'alice');
  const releasing = manager.release(lease.id, first.projectId, 'alice');
  try {
    await expect.poll(() => slowStop.mock.calls.length).toBe(1);
    await manager.sweep();
    await manager.sweep();
    await manager.publish(next);
    const other = await manager.open(next.projectId, next.docId, 'alice');
    expect(manager.admit(other.hostname)).toBeDefined();
    expect(manager.admit(lease.hostname)).toBeUndefined();
    expect(slowStop).toHaveBeenCalledTimes(1);
  } finally {
    settle?.();
    await releasing;
    await manager.stop();
  }
});

test('publishing waits for a healthy retiring slot instead of spuriously refusing the next deck', async () => {
  const { promise: stopped, resolve: finish } = Promise.withResolvers<void>();
  const start = vi
    .fn()
    .mockImplementationOnce(async () => ({ ...runtime(), stop: () => stopped }))
    .mockImplementation(async () => runtime());
  const manager = new PreviewManager('preview.localhost', Date.now, 30000, 1, start);
  const first = source(),
    next = source();
  await manager.publish(first);
  const lease = await manager.open(first.projectId, first.docId, 'alice');
  const retired = manager.release(lease.id, first.projectId, 'alice');
  const published = manager.publish(next).then(
    () => true,
    (error: unknown) => error,
  );
  try {
    finish();
    await retired;
    expect(await published).toBe(true);
    const other = await manager.open(next.projectId, next.docId, 'alice');
    expect(manager.admit(other.hostname)).toBeDefined();
  } finally {
    finish();
    await manager.stop();
  }
});

test('republishing the same deck waits for healthy removal even with spare capacity', async () => {
  const { promise: stopped, resolve: finish } = Promise.withResolvers<void>();
  const start = vi
    .fn()
    .mockImplementationOnce(async () => ({ ...runtime(), stop: () => stopped }))
    .mockImplementation(async () => runtime());
  const manager = new PreviewManager('preview.localhost', Date.now, 30000, 2, start);
  const deck = source();
  await manager.publish(deck);
  const lease = await manager.open(deck.projectId, deck.docId, 'alice');
  const retired = manager.release(lease.id, deck.projectId, 'alice');
  const published = manager.publish(deck).then(
    () => true,
    (error: unknown) => error,
  );
  try {
    finish();
    await retired;
    expect(await published).toBe(true);
    const replacement = await manager.open(deck.projectId, deck.docId, 'alice');
    expect(manager.admit(replacement.hostname)).toBeDefined();
    expect(start).toHaveBeenCalledTimes(2);
  } finally {
    finish();
    await manager.stop();
  }
});

test('a corrected rejected deck with no compiler can start and shutdown drains every owner', async () => {
  const stop = vi.fn().mockRejectedValueOnce(new Error('first owner')).mockResolvedValue(undefined);
  const otherStop = vi.fn(async () => {});
  const start = vi
    .fn()
    .mockImplementationOnce(async () => ({ ...runtime(), stop }))
    .mockImplementation(async () => ({ ...runtime(), stop: otherStop }));
  const manager = new PreviewManager('preview.localhost', Date.now, 30_000, 2, start);
  const first = source(),
    second = source();
  await manager.publish(first);
  manager.reject(first.projectId, first.docId, { code: 'syntax' });
  await manager.publish({ ...first, seq: 1 });
  await manager.open(first.projectId, first.docId, 'alice');
  await manager.publish(second);
  await manager.open(second.projectId, second.docId, 'alice');
  await expect(manager.stop()).rejects.toBeInstanceOf(AggregateError);
  expect(otherStop).toHaveBeenCalledTimes(1);
  await manager.stop();
  expect(stop).toHaveBeenCalledTimes(2);
});
