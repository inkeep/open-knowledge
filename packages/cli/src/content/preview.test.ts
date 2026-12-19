import { mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createIgnoreRepository } from '../../../../test-support/ignore-repository.test-helper.ts';
import { OPENKNOWLEDGE_DIR } from '../constants.ts';
import { formatPreviewBlock, previewContent } from './preview.ts';

describe('previewContent', () => {
  let testDir: string;

  beforeEach(() => {
    testDir = resolve(
      tmpdir(),
      `preview-test-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    mkdirSync(testDir, { recursive: true });
    createIgnoreRepository(testDir);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(testDir, { recursive: true, force: true });
  });

  it('counts seeded markdown files and returns samples', () => {
    writeFileSync(join(testDir, 'a.md'), '# A');
    writeFileSync(join(testDir, 'b.md'), '# B');
    mkdirSync(join(testDir, 'docs'));
    writeFileSync(join(testDir, 'docs', 'c.md'), '# C');

    const result = previewContent({ projectDir: testDir, contentDir: testDir });

    expect(result.totalCount).toBe(3);
    expect(result.sample.length).toBe(3);
    expect(result.warnings).toEqual([]);
  });

  it('respects .gitignore', () => {
    writeFileSync(join(testDir, '.gitignore'), 'ignored/\n');
    writeFileSync(join(testDir, 'visible.md'), '# Visible');
    mkdirSync(join(testDir, 'ignored'));
    writeFileSync(join(testDir, 'ignored', 'hidden.md'), '# Hidden');

    const result = previewContent({ projectDir: testDir, contentDir: testDir });

    expect(result.totalCount).toBe(1);
    expect(result.sample).toEqual(['visible.md']);
  });

  it('returns warning and zero count when contentDir does not exist', () => {
    const missing = join(testDir, 'nonexistent');

    const result = previewContent({ projectDir: testDir, contentDir: missing });

    expect(result.totalCount).toBe(0);
    expect(result.sample).toEqual([]);
    expect(result.warnings.length).toBe(1);
    expect(result.warnings[0]).toContain('cannot access content directory');
  });

  it('warns instead of listing files under an unreadable ignore policy', () => {
    mkdirSync(join(testDir, 'notes/.gitignore'), { recursive: true });
    writeFileSync(join(testDir, 'notes/draft.md'), '# Draft');
    const result = previewContent({ projectDir: testDir, contentDir: testDir });
    expect(result.sample).toEqual([]);
    expect(result.warnings).toEqual(['An ignore file is not a regular file']);
  });

  it('caps sample at sampleCap', () => {
    for (let i = 0; i < 20; i++) {
      writeFileSync(join(testDir, `file-${i}.md`), `# ${i}`);
    }

    const result = previewContent({
      projectDir: testDir,
      contentDir: testDir,
      sampleCap: 5,
    });

    expect(result.totalCount).toBe(20);
    expect(result.sample.length).toBe(5);
  });

  it('uses default sampleCap of 5', () => {
    for (let i = 0; i < 10; i++) {
      writeFileSync(join(testDir, `file-${i}.md`), `# ${i}`);
    }

    const result = previewContent({ projectDir: testDir, contentDir: testDir });

    expect(result.totalCount).toBe(10);
    expect(result.sample.length).toBe(5);
  });

  it('skips .openknowledge/ entirely (BUILTIN_SKIP_DIRS coverage)', () => {
    const okDir = join(testDir, OPENKNOWLEDGE_DIR);
    mkdirSync(okDir, { recursive: true });
    writeFileSync(join(okDir, 'AGENTS.md'), '# Agents');
    mkdirSync(join(okDir, 'cache'));
    writeFileSync(join(okDir, 'cache', 'cached.md'), '# Cached');
    writeFileSync(join(testDir, 'real.md'), '# Real');

    const result = previewContent({ projectDir: testDir, contentDir: testDir });

    expect(result.totalCount).toBe(1);
    expect(result.sample).toEqual(['real.md']);
  });

  it('returns zero count for empty directory (no .md files)', () => {
    mkdirSync(join(testDir, 'empty-sub'));

    const result = previewContent({ projectDir: testDir, contentDir: testDir });

    expect(result.totalCount).toBe(0);
    expect(result.sample).toEqual([]);
    expect(result.warnings).toEqual([]);
  });

  it('ignores files outside the asset allowlist and the supported-doc extensions', () => {
    writeFileSync(join(testDir, 'readme.md'), '# Readme');
    writeFileSync(join(testDir, 'script.ts'), 'export {}');
    writeFileSync(join(testDir, 'arbitrary.xyz'), 'data');

    const result = previewContent({ projectDir: testDir, contentDir: testDir });

    expect(result.totalCount).toBe(1);
    expect(result.sample).toEqual(['readme.md']);
  });

  it('counts symlinked files and traverses symlinked directories', () => {
    writeFileSync(join(testDir, 'real.md'), '# Real');
    mkdirSync(join(testDir, 'real-dir'));
    writeFileSync(join(testDir, 'real-dir', 'nested.md'), '# Nested');

    symlinkSync(join(testDir, 'real.md'), join(testDir, 'link.md'));
    symlinkSync(join(testDir, 'real-dir'), join(testDir, 'link-dir'));

    const result = previewContent({ projectDir: testDir, contentDir: testDir });

    expect(result.totalCount).toBe(4);
    expect(result.warnings).toEqual([]);
  });

  it('does not follow an ignored symlink through a directory-only exception', () => {
    writeFileSync(join(testDir, '.gitignore'), 'notes\n!notes/\n');
    writeFileSync(join(testDir, 'visible.md'), '# Visible');
    mkdirSync(join(testDir, 'source'));
    writeFileSync(join(testDir, 'source', '.gitignore'), 'hidden.md\n');
    writeFileSync(join(testDir, 'source', 'hidden.md'), '# Hidden');
    symlinkSync(join(testDir, 'source'), join(testDir, 'notes'), 'dir');

    const result = previewContent({ projectDir: testDir, contentDir: testDir });

    expect(result.sample).toEqual(['visible.md']);
  });

  it('warns on a self-referential symlink cycle instead of throwing', () => {
    writeFileSync(join(testDir, 'real.md'), '# Real');
    symlinkSync(join(testDir, 'selfie'), join(testDir, 'selfie'));

    const result = previewContent({ projectDir: testDir, contentDir: testDir });

    expect(result.totalCount).toBe(1);
    expect(result.warnings.length).toBe(1);
    expect(result.warnings[0]).toContain('broken or cyclic symlink');
  });

  it('warns on broken symlinks instead of throwing', () => {
    writeFileSync(join(testDir, 'real.md'), '# Real');
    symlinkSync(join(testDir, 'nonexistent.md'), join(testDir, 'broken-link.md'));

    const result = previewContent({ projectDir: testDir, contentDir: testDir });

    expect(result.totalCount).toBe(1);
    expect(result.warnings.length).toBe(1);
    expect(result.warnings[0]).toContain('broken or cyclic symlink');
  });
});

describe('formatPreviewBlock names the running channel CLI', () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each([
    [
      'stable',
      'openknowledge',
      'openknowledge brains create_local --op.source existing --op.folder .',
    ],
    [
      'beta',
      'openknowledge-beta',
      'openknowledge-beta brains create_local --op.source existing --op.folder .',
    ],
    [
      'cloud',
      'openknowledge-cloud',
      'openknowledge-cloud brains create_local --op.source existing --op.folder .',
    ],
  ])('%s: the set-up and re-check hints name %s', (channel, command, setUp) => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', channel);
    const cwd = resolve(
      tmpdir(),
      `preview-hint-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    const output = formatPreviewBlock(
      { totalCount: 0, sample: [], contentDir: cwd, warnings: [] },
      cwd,
    );
    expect(output).toBe(
      [
        'Content:',
        '  Found 0 markdown files in ./',
        '',
        `  Run \`${setUp}\` to scaffold config.`,
        '',
        `  Re-check anytime: ${command} preview`,
      ].join('\n'),
    );
  });
});

describe('formatPreviewBlock scope hints for a configured brain', () => {
  let cwd: string;

  beforeEach(() => {
    cwd = resolve(tmpdir(), `preview-scope-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    mkdirSync(join(cwd, OPENKNOWLEDGE_DIR), { recursive: true });
    writeFileSync(join(cwd, OPENKNOWLEDGE_DIR, 'config.yml'), '');
  });

  afterEach(() => {
    rmSync(cwd, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  it('points scope changes at .gitignore', () => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'stable');
    const output = formatPreviewBlock(
      { totalCount: 0, sample: [], contentDir: cwd, warnings: [] },
      cwd,
    );
    expect(output).toBe(
      [
        'Content:',
        '  Found 0 markdown files in ./',
        '',
        '  To leave files out, list them in .gitignore (Git also ignores them unless already tracked).',
        '',
        '  Re-check anytime: openknowledge preview',
      ].join('\n'),
    );
  });
  it('keeps the set-up hint away from a settings file that is there but cannot be read', () => {
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
    rmSync(join(cwd, OPENKNOWLEDGE_DIR, 'config.yml'));
    mkdirSync(join(cwd, OPENKNOWLEDGE_DIR, 'config.yml'));
    const output = formatPreviewBlock(
      { totalCount: 0, sample: [], contentDir: cwd, warnings: [] },
      cwd,
    );
    expect(output).toBe(
      [
        'Content:',
        '  Found 0 markdown files in ./',
        '',
        '  To leave files out, list them in .gitignore (Git also ignores them unless already tracked).',
        '',
        '  Re-check anytime: openknowledge-cloud preview',
      ].join('\n'),
    );
  });
});
