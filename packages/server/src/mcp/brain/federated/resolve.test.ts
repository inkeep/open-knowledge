import { expect, test, vi } from 'vitest';
import { resolveFederated } from './resolve.ts';

test('a qualified selector takes the direct route without listing or consulting a conflicting pin', async () => {
  const target = { id: 'cloud:acme/notes', scope: 'acme', name: 'notes' };
  const brains = {
    list: vi.fn(async () => []),
    current: vi.fn(async () => ({ id: 'other', scope: 'projects', name: 'other' })),
    qualified: vi.fn(async () => ({ ok: true as const, project: target })),
    call: vi.fn(async () => ({ content: [] })),
  };
  expect(await resolveFederated(brains, 'acme/notes')).toEqual({ ok: true, project: target });
  expect(brains.qualified).toHaveBeenCalledWith('acme/notes');
  expect(brains.list).not.toHaveBeenCalled();
  expect(brains.current).not.toHaveBeenCalled();
});
