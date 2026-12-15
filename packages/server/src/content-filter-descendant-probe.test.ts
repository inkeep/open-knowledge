import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';

const probe = vi.hoisted(() => ({ throwFor: null as string | null, probed: [] as string[] }));

vi.mock('./fs/find-brain-root.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./fs/find-brain-root.ts')>();
  return {
    ...actual,
    isProjectRoot: (dir: string): boolean => {
      probe.probed.push(dir);
      if (probe.throwFor !== null && dir === probe.throwFor) {
        probe.throwFor = null;
        throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      }
      return actual.isProjectRoot(dir);
    },
  };
});

const { createContentFilter } = await import('./content-filter.ts');

describe('descendant-brain probe failures', () => {
  let brainDir: string | undefined;

  afterEach(() => {
    probe.throwFor = null;
    probe.probed.length = 0;
    if (brainDir !== undefined) rmSync(brainDir, { recursive: true, force: true });
    brainDir = undefined;
  });

  test('a throwing probe is not cached as a negative', () => {
    brainDir = mkdtempSync(join(tmpdir(), 'ok-descendant-probe-'));
    const nested = join(brainDir, 'nested');
    mkdirSync(join(nested, '.openknowledge'), { recursive: true });
    writeFileSync(
      join(nested, '.openknowledge', 'config.yml'),
      'appearance:\n  sidebar:\n    showHiddenFiles: false\n',
    );
    writeFileSync(join(nested, 'inside.md'), '# inside');

    const filter = createContentFilter({ projectDir: brainDir, contentDir: brainDir });

    probe.throwFor = nested;
    expect(filter.isDirExcluded('nested')).toBe(false);

    expect(filter.isDirExcluded('nested')).toBe(true);
    expect(filter.isExcluded('nested/inside.md')).toBe(true);
  });

  test('a path known to be a regular file is not probed as a project, only the folders above it', () => {
    brainDir = mkdtempSync(join(tmpdir(), 'ok-descendant-probe-'));
    mkdirSync(join(brainDir, 'notes'), { recursive: true });
    writeFileSync(join(brainDir, 'notes', 'own.md'), '# own');
    writeFileSync(join(brainDir, 'notes', 'other.md'), '# other');
    const filter = createContentFilter({ projectDir: brainDir, contentDir: brainDir });

    expect(filter.isExcluded('notes/own.md', { regularFile: true })).toBe(false);
    expect(probe.probed).toEqual([join(brainDir, 'notes')]);

    expect(filter.isExcluded('notes/other.md')).toBe(false);
    expect(probe.probed).toEqual([join(brainDir, 'notes'), join(brainDir, 'notes', 'other.md')]);
  });
});
