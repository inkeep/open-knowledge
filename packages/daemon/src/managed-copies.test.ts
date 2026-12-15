import { expect, test } from 'vitest';
import { ManagedCopyPaths } from './managed-copies.ts';
import type { SymlinkCustodyRecord } from './symlink-custody.ts';

const record = (relPath: string, diskForm: SymlinkCustodyRecord['diskForm']) => ({
  relPath,
  target: 'docs',
  diskTarget: 'fingerprint',
  diskForm,
  diskType: 'dir' as const,
  fileId: null,
  seq: 1,
});

test('a managed copy covers its own path and everything under it, and nothing beside it', () => {
  const paths = new ManagedCopyPaths();
  paths.replace([record('.claude/skills', 'managed-copy'), record('notes', 'symlink')]);

  expect(paths.covers('.claude/skills')).toBe(true);
  expect(paths.covers('.claude/skills/pdf/SKILL.md')).toBe(true);
  expect(paths.covers('.claude/skills-old/SKILL.md')).toBe(false);
  expect(paths.covers('.claude')).toBe(false);
  expect(paths.covers('notes/a.md')).toBe(false);
});

test('a path stops being covered once its record turns into a link or is forgotten', () => {
  const paths = new ManagedCopyPaths();
  paths.note(record('top.md', 'managed-copy'));
  paths.note(record('notes', 'managed-copy'));
  expect(paths.covers('top.md')).toBe(true);

  paths.note(record('top.md', 'symlink'));
  paths.forget('notes');

  expect(paths.covers('top.md')).toBe(false);
  expect(paths.covers('notes/a.md')).toBe(false);
});
