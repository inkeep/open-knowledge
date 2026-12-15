import { expect, test, vi } from 'vitest';

vi.mock('@hocuspocus/server', () => {
  throw new Error('the shell imported @hocuspocus/server');
});
vi.mock('@tiptap/core', () => {
  throw new Error('the shell imported @tiptap/core');
});
vi.mock('@tiptap/y-tiptap', () => {
  throw new Error('the shell imported @tiptap/y-tiptap');
});

test('the shell loads without Hocuspocus or tiptap', async () => {
  const shell = await import('./brain-shell.ts');
  expect(shell.runBrainCommand).toBeTypeOf('function');
});

test('the import guard rejects the save module that depends on tiptap', async () => {
  await expect(import('./commit-staged.ts')).rejects.toMatchObject({
    cause: { message: expect.stringMatching(/^the shell imported @tiptap\/(?:core|y-tiptap)$/) },
  });
});
