import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { findEnclosingBrainRoot } from './find-brain-root.ts';

describe('findEnclosingBrainRoot', () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'find-project-root-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  function writeConfig(dir: string): void {
    mkdirSync(join(dir, '.openknowledge'), { recursive: true });
    writeFileSync(join(dir, '.openknowledge', 'config.yml'), 'version: 1\n');
  }

  test('returns { rootPath: dir, distance: 0 } when dir itself has .openknowledge/config.yml', () => {
    writeConfig(root);
    const result = findEnclosingBrainRoot(root);
    expect(result).toEqual({ rootPath: root, distance: 0 });
  });

  test('returns ancestor with positive distance when an ancestor has .openknowledge/config.yml', () => {
    writeConfig(root);
    const nested = join(root, 'a', 'b', 'c');
    mkdirSync(nested, { recursive: true });
    const result = findEnclosingBrainRoot(nested);
    expect(result).toEqual({ rootPath: root, distance: 3 });
  });

  test("an ancestor that still holds an earlier version's .open-knowledge/config.yml is the enclosing brain", () => {
    mkdirSync(join(root, '.open-knowledge'), { recursive: true });
    writeFileSync(join(root, '.open-knowledge', 'config.yml'), '');
    const child = join(root, 'docs', 'guides');
    mkdirSync(child, { recursive: true });
    expect(findEnclosingBrainRoot(child)).toEqual({ rootPath: root, distance: 2 });
  });

  test('strict discovery refuses an unreadable brain marker', () => {
    mkdirSync(join(root, '.openknowledge'));
    symlinkSync('config.yml', join(root, '.openknowledge', 'config.yml'));
    expect(() => findEnclosingBrainRoot(root, { onUnreadable: 'throw' })).toThrow(
      'The brain root could not be checked. Restore access to the brain folder and try again.',
    );
    expect(findEnclosingBrainRoot(root)).toBeNull();
  });

  test('strict discovery refuses an incomplete ancestor search', () => {
    const nested = join(root, ...Array.from({ length: 31 }, (_, index) => `level-${index}`));
    mkdirSync(nested, { recursive: true });
    expect(() => findEnclosingBrainRoot(nested, { onUnreadable: 'throw' })).toThrow(
      'No OpenKnowledge brain was found within 30 folders, including the synced folder. Choose a folder closer to the filesystem root.',
    );
    expect(findEnclosingBrainRoot(nested)).toBeNull();
  });

  test('returns null when no ancestor up to filesystem root has .openknowledge/config.yml', () => {
    const nested = join(root, 'a', 'b');
    mkdirSync(nested, { recursive: true });
    const result = findEnclosingBrainRoot(nested);
    expect(result).toBeNull();
  });

  test('half-init folder (.openknowledge/.gitignore exists but no config.yml) returns null', () => {
    mkdirSync(join(root, '.openknowledge'), { recursive: true });
    writeFileSync(join(root, '.openknowledge', '.gitignore'), 'local/\n');
    const result = findEnclosingBrainRoot(root);
    expect(result).toBeNull();
  });

  test('folder with only .openknowledge/frontmatter.yml (nested folder rule) returns null', () => {
    mkdirSync(join(root, '.openknowledge'), { recursive: true });
    writeFileSync(join(root, '.openknowledge', 'frontmatter.yml'), 'tags: []\n');
    const result = findEnclosingBrainRoot(root);
    expect(result).toBeNull();
  });

  test('symlink directory: path.resolve does NOT follow the link, so helper returns null', () => {
    const realBrain = join(root, 'real-project');
    mkdirSync(realBrain, { recursive: true });
    writeConfig(realBrain);

    const linkLocation = join(root, 'link-to-nested');
    const linkTarget = join(realBrain, 'subdir');
    mkdirSync(linkTarget, { recursive: true });
    symlinkSync(linkTarget, linkLocation);

    const result = findEnclosingBrainRoot(linkLocation);
    expect(result).toBeNull();
  });

  test('deeply nested temp dir with no .openknowledge anywhere returns null without infinite-looping', () => {
    let cursor = root;
    for (let i = 0; i < 8; i++) {
      cursor = join(cursor, `level-${i}`);
    }
    mkdirSync(cursor, { recursive: true });
    const result = findEnclosingBrainRoot(cursor);
    expect(result).toBeNull();
  });
});
