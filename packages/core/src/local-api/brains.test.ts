import { expect, test } from 'vitest';
import { LocalBrainsSchema } from './brains.ts';

const brain = {
  id: '3f2504e0-4f89-41d3-9a0c-0305e82c3301',
  name: 'Notes',
  description: '',
  lastOpenedAt: null,
  createdAt: null,
  folder: '/Users/ada/Documents/Notes',
  availability: { kind: 'available' },
};

test('a row from a background process older than descriptions reads with an empty description', () => {
  const { description: _description, ...older } = brain;
  expect(LocalBrainsSchema.parse({ items: [older], nextCursor: null })).toEqual({
    items: [brain],
    nextCursor: null,
  });
});

test('this computer’s brains read by id, read an older row that also sends brainId as the same brain, and refuse a brain named only by brainId', () => {
  expect(LocalBrainsSchema.parse({ items: [brain], nextCursor: null })).toEqual({
    items: [brain],
    nextCursor: null,
  });
  expect(
    LocalBrainsSchema.parse({ items: [{ ...brain, brainId: brain.id }], nextCursor: null }),
  ).toEqual({ items: [brain], nextCursor: null });
  const { id, ...unnamed } = brain;
  expect(
    LocalBrainsSchema.safeParse({ items: [{ ...unnamed, brainId: id }], nextCursor: null }).success,
  ).toBe(false);
});
