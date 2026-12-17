import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { brainSettingsFile } from '@inkeep/openknowledge-core/server';
import { afterEach, describe, expect, test } from 'vitest';
import { createContentFilter } from './content-filter.ts';
import {
  createEphemeralBrainDir,
  EPHEMERAL_BRAIN_DIR_PREFIX,
  prepareSingleFileOpen,
  SingleFileBrainOverrideError,
  SingleFileNotAFileError,
  SingleFileNotFoundError,
  SingleFileNotMarkdownError,
  seedEphemeralBrainDir,
  singleFileSessionFolder,
} from './single-file-open.ts';

const cleanups: string[] = [];
function tmp(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  cleanups.push(dir);
  return dir;
}
function makeBrain(root: string): void {
  mkdirSync(join(root, '.openknowledge'), { recursive: true });
  writeFileSync(join(root, '.openknowledge', 'config.yml'), '', 'utf-8');
}

afterEach(() => {
  for (const d of cleanups.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('prepareSingleFileOpen', () => {
  test('standalone markdown file → ephemeral mode scoped to the file', () => {
    const dir = tmp('sfo-loose-');
    writeFileSync(join(dir, 'notes.md'), '# Notes\n');
    const plan = prepareSingleFileOpen(join(dir, 'notes.md'));
    expect(plan.mode).toBe('ephemeral');
    if (plan.mode !== 'ephemeral') throw new Error('unreachable');
    expect(plan.contentDir).toBe(dir);
    expect(plan.singleDocRelPath).toBe('notes.md');
    expect(plan.path).toBe('notes.md');
    expect(plan.canonicalFilePath).toBe(join(dir, 'notes.md'));
  });

  test('case-insensitive spelling keeps the on-disk file admitted to the single-file server', ({
    skip,
  }) => {
    const dir = tmp('sfo-case-');
    const storedPath = join(dir, 'CaseFile.md');
    const handedPath = join(dir, 'casefile.md');
    writeFileSync(storedPath, '# Case file\n');
    if (!existsSync(handedPath)) {
      skip('the test volume distinguishes filename case');
      return;
    }

    const plan = prepareSingleFileOpen(handedPath);
    if (plan.mode !== 'ephemeral') throw new Error('expected ephemeral mode');
    const filter = createContentFilter({
      projectDir: dir,
      contentDir: dir,
      singleDocRelPath: plan.singleDocRelPath,
    });

    expect(plan.canonicalFilePath).toBe(realpathSync.native(handedPath));
    expect(plan.singleDocRelPath).toBe('CaseFile.md');
    expect(filter.isExcluded('CaseFile.md')).toBe(false);
  });

  test('file inside a brain → brain mode focused on the doc path', () => {
    const root = tmp('sfo-proj-');
    makeBrain(root);
    mkdirSync(join(root, 'sub'), { recursive: true });
    writeFileSync(join(root, 'sub', 'spec.md'), '# Spec\n');
    const plan = prepareSingleFileOpen(join(root, 'sub', 'spec.md'));
    expect(plan.mode).toBe('project');
    if (plan.mode !== 'project') throw new Error('unreachable');
    expect(plan.projectRoot).toBe(root);
    expect(plan.documentPath).toBe('sub/spec.md');
    expect(plan.path).toBe('sub/spec.md');
  });

  test('symlink whose realpath is inside a brain → brain mode (realpath before detection)', () => {
    const root = tmp('sfo-real-proj-');
    makeBrain(root);
    mkdirSync(join(root, 'sub'), { recursive: true });
    writeFileSync(join(root, 'sub', 'notes.md'), '# Notes\n');

    const loose = tmp('sfo-loose-link-');
    symlinkSync(join(root, 'sub', 'notes.md'), join(loose, 'notes.md'));

    const plan = prepareSingleFileOpen(join(loose, 'notes.md'));
    expect(plan.mode).toBe('project');
    if (plan.mode !== 'project') throw new Error('unreachable');
    expect(plan.projectRoot).toBe(root);
    expect(plan.documentPath).toBe('sub/notes.md');
    expect(plan.canonicalFilePath).toBe(join(root, 'sub', 'notes.md'));
  });

  test('symlink whose realpath is standalone → ephemeral scoped to the real parent', () => {
    const real = tmp('sfo-real-loose-');
    writeFileSync(join(real, 'notes.md'), '# Notes\n');
    const loose = tmp('sfo-loose-link2-');
    symlinkSync(join(real, 'notes.md'), join(loose, 'link.md'));

    const plan = prepareSingleFileOpen(join(loose, 'link.md'));
    if (plan.mode !== 'ephemeral') throw new Error('expected ephemeral mode');
    expect(plan.contentDir).toBe(real);
    expect(plan.singleDocRelPath).toBe('notes.md');
  });

  test('missing file → SingleFileNotFoundError', () => {
    const dir = tmp('sfo-missing-');
    expect(() => prepareSingleFileOpen(join(dir, 'nope.md'))).toThrow(SingleFileNotFoundError);
  });

  test('non-markdown file → SingleFileNotMarkdownError', () => {
    const dir = tmp('sfo-txt-');
    writeFileSync(join(dir, 'notes.txt'), 'plain');
    expect(() => prepareSingleFileOpen(join(dir, 'notes.txt'))).toThrow(SingleFileNotMarkdownError);
  });

  test('directory with a markdown-looking name → SingleFileNotAFileError', () => {
    const dir = tmp('sfo-dir-');
    mkdirSync(join(dir, 'weird.md'));
    expect(() => prepareSingleFileOpen(join(dir, 'weird.md'))).toThrow(SingleFileNotAFileError);
    expect(() => prepareSingleFileOpen(join(dir, 'weird.md'))).toThrow(
      '`openknowledge <file>` opens a single markdown file.',
    );
  });
});

describe('prepareSingleFileOpen with an explicit brain root', () => {
  test('honors the named root and skips the ancestor walk', () => {
    const outer = tmp('sfo-outer-');
    makeBrain(outer);
    const inner = join(outer, 'nested');
    mkdirSync(inner, { recursive: true });
    makeBrain(inner);
    writeFileSync(join(inner, 'notes.md'), '# Notes\n');

    const walked = prepareSingleFileOpen(join(inner, 'notes.md'));
    if (walked.mode !== 'project') throw new Error('expected project mode');
    expect(walked.projectRoot).toBe(inner);

    const overridden = prepareSingleFileOpen(join(inner, 'notes.md'), { projectRoot: outer });
    if (overridden.mode !== 'project') throw new Error('expected project mode');
    expect(overridden.projectRoot).toBe(outer);
    expect(overridden.documentPath).toBe('nested/notes.md');
    expect(overridden.path).toBe('nested/notes.md');
  });

  test('an override that is not a brain root fails loudly', () => {
    const root = tmp('sfo-ovr-notproj-');
    makeBrain(root);
    writeFileSync(join(root, 'notes.md'), '# Notes\n');
    const bare = tmp('sfo-ovr-bare-');
    expect(() => prepareSingleFileOpen(join(root, 'notes.md'), { projectRoot: bare })).toThrow(
      SingleFileBrainOverrideError,
    );
  });

  test('an override that does not contain the file fails loudly', () => {
    const root = tmp('sfo-ovr-elsewhere-');
    makeBrain(root);
    const other = tmp('sfo-ovr-other-');
    makeBrain(other);
    writeFileSync(join(other, 'notes.md'), '# Notes\n');
    expect(() => prepareSingleFileOpen(join(other, 'notes.md'), { projectRoot: root })).toThrow(
      /not inside that brain/,
    );
  });

  test('realpath still runs before the override is applied', () => {
    const root = tmp('sfo-ovr-symlink-');
    makeBrain(root);
    writeFileSync(join(root, 'real.md'), '# Real\n');
    const linkDir = tmp('sfo-ovr-link-');
    symlinkSync(join(root, 'real.md'), join(linkDir, 'alias.md'));
    const plan = prepareSingleFileOpen(join(linkDir, 'alias.md'), { projectRoot: root });
    if (plan.mode !== 'project') throw new Error('expected project mode');
    expect(plan.canonicalFilePath).toBe(join(root, 'real.md'));
    expect(plan.documentPath).toBe('real.md');
  });

  test('a root typed in another letter case still holds a file inside it', ({ skip }) => {
    const parent = tmp('sfo-ovr-case-');
    const storedRoot = join(parent, 'Brain');
    const handedRoot = join(parent, 'brain');
    mkdirSync(storedRoot);
    makeBrain(storedRoot);
    writeFileSync(join(storedRoot, 'Notes.md'), '# Notes\n');
    if (!existsSync(handedRoot)) {
      skip('the test volume distinguishes filename case');
      return;
    }

    const plan = prepareSingleFileOpen(join(handedRoot, 'notes.md'), { projectRoot: handedRoot });
    if (plan.mode !== 'project') throw new Error('expected project mode');
    expect(plan.projectRoot).toBe(storedRoot);
    expect(plan.documentPath).toBe('Notes.md');
    expect(plan.canonicalFilePath).toBe(join(storedRoot, 'Notes.md'));
  });
});

describe('createEphemeralBrainDir', () => {
  test('synthesizes a throwaway projectDir with a valid .openknowledge/config.yml + .gitignore', () => {
    const contentDir = tmp('sfo-content-');
    const brainDir = createEphemeralBrainDir(contentDir);
    cleanups.push(brainDir);

    expect(existsSync(join(brainDir, '.openknowledge', 'config.yml'))).toBe(true);
    expect(existsSync(join(brainDir, '.openknowledge', '.gitignore'))).toBe(true);
    expect(singleFileSessionFolder(brainDir)).toBe(contentDir);
    expect(basename(brainDir).startsWith(EPHEMERAL_BRAIN_DIR_PREFIX)).toBe(true);
    expect(brainDir).not.toBe(contentDir);
  });
});

describe('seedEphemeralBrainDir', () => {
  test('seeds .openknowledge/config.yml + .gitignore into an existing dir and returns it', () => {
    const contentDir = tmp('sfo-content-');
    const bareDir = tmp('sfo-bare-');
    const returned = seedEphemeralBrainDir(bareDir, contentDir);
    expect(returned).toBe(bareDir);
    expect(existsSync(join(bareDir, '.openknowledge', 'config.yml'))).toBe(true);
    expect(existsSync(join(bareDir, '.openknowledge', '.gitignore'))).toBe(true);
    expect(singleFileSessionFolder(bareDir)).toBe(contentDir);
    expect(readFileSync(join(bareDir, '.openknowledge', 'config.yml'), 'utf-8')).toContain(
      '`openknowledge <file>`',
    );
  });

  test('seeds a valid session config that reports broken links at off', async () => {
    const sessionDir = tmp('sfo-session-');
    seedEphemeralBrainDir(sessionDir, tmp('sfo-content-'));
    expect(await brainSettingsFile(sessionDir).load(['validation.links'])).toEqual({
      kind: 'stored',
      values: { 'validation.links': 'off' },
    });
  });
});
