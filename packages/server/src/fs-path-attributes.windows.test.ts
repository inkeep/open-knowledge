import { describe, expect, test, vi } from 'vitest';
import { normalizeFsPath } from './fs-path-attributes.ts';

vi.mock('node:path', async (importOriginal) => {
  const path = await importOriginal<typeof import('node:path')>();
  return { ...path, ...path.win32 };
});

describe('normalizeFsPath with Node win32 path operations', () => {
  test('keeps the last two parts of a native path', () => {
    expect(normalizeFsPath('C:\\Users\\Ada Lovelace\\notes\\ideas\\page.md')).toBe(
      '...\\ideas\\page.md',
    );
  });

  test('keeps the last two parts of the forward-slash gitdir Git writes into a linked worktree', () => {
    expect(normalizeFsPath('C:/Users/Ada Lovelace/notes/main/.git/worktrees/topic')).toBe(
      '...\\worktrees\\topic',
    );
  });

  test('keeps the last two parts of a forward-slash brain path', () => {
    expect(normalizeFsPath('ideas/drafts/page.md')).toBe('...\\drafts\\page.md');
  });
});
