import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { OPENKNOWLEDGE_DIR } from '@inkeep/openknowledge-core';
import { BRAIN_SETTINGS } from '@inkeep/openknowledge-core/settings';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildConfigYmlContent, initContent } from './init-brain.ts';

describe('initContent', () => {
  let testDir: string;

  beforeEach(() => {
    testDir = resolve(
      tmpdir(),
      `content-init-test-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    mkdirSync(testDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(testDir, { recursive: true, force: true });
  });

  it('creates config-only .openknowledge/ scaffold from scratch', () => {
    const result = initContent(testDir);

    const okDir = join(testDir, OPENKNOWLEDGE_DIR);
    expect(existsSync(okDir)).toBe(true);
    expect(existsSync(join(okDir, 'local'))).toBe(false);
    expect(existsSync(join(okDir, 'cache'))).toBe(false);
    expect(existsSync(join(okDir, '.gitignore'))).toBe(true);
    expect(existsSync(join(okDir, 'config.yml'))).toBe(true);

    expect(existsSync(join(okDir, 'AGENTS.md'))).toBe(false);

    expect(existsSync(join(okDir, 'articles'))).toBe(false);
    expect(existsSync(join(okDir, 'external-sources'))).toBe(false);
    expect(existsSync(join(okDir, 'research'))).toBe(false);

    expect(readdirSync(testDir)).toEqual([OPENKNOWLEDGE_DIR]);
    expect(result).toEqual({ created: ['.gitignore', 'config.yml'], updated: [], skipped: [] });
  });

  it('is idempotent — does not clobber existing files', () => {
    initContent(testDir);

    const configPath = join(testDir, OPENKNOWLEDGE_DIR, 'config.yml');
    writeFileSync(configPath, 'custom content');

    const result = initContent(testDir);

    expect(readFileSync(configPath, 'utf-8')).toBe('custom content');
    expect(result).toEqual({ created: [], updated: [], skipped: ['.gitignore', 'config.yml'] });
  });

  it('generates files with expected content', () => {
    initContent(testDir);

    const okDir = join(testDir, OPENKNOWLEDGE_DIR);

    const gitignore = readFileSync(join(okDir, '.gitignore'), 'utf-8');
    expect(gitignore).toContain('local/');
    expect(gitignore).toContain('worktrees/');

    const configYml = readFileSync(join(okDir, 'config.yml'), 'utf-8');
    expect(configYml).toBe(buildConfigYmlContent());
    expect(configYml).not.toContain('dir:');
    const activeLines = configYml
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !l.startsWith('#'));
    expect(activeLines).toEqual([]);
  });

  it('config.yml scaffold does not teach the removed folders: key or a folder-metadata block', () => {
    initContent(testDir);
    const configYml = readFileSync(join(testDir, OPENKNOWLEDGE_DIR, 'config.yml'), 'utf-8');
    expect(configYml).not.toContain('# folders:');
    expect(configYml).not.toContain("#   - match: 'external-sources/**'");
    expect(configYml).not.toContain('Picomatch glob cheatsheet');
    expect(configYml).not.toContain('exact structure');
    expect(configYml).not.toContain('Folders: metadata & templates');
  });

  it('config.yml scaffold describes the suggested three-tier lifecycle', () => {
    initContent(testDir);
    const configYml = readFileSync(join(testDir, OPENKNOWLEDGE_DIR, 'config.yml'), 'utf-8');
    expect(configYml).toContain('Suggested lifecycle');
    expect(configYml).toContain('external-sources');
    expect(configYml).toContain('research');
    expect(configYml).toContain('articles');
  });

  it('appends missing scaffold entries to a stale legacy .gitignore (upgrade path)', () => {
    const okDir = join(testDir, OPENKNOWLEDGE_DIR);
    mkdirSync(okDir, { recursive: true });
    const stale = `cache/\nserver.lock\nui.lock\nsync-state.json\n`;
    writeFileSync(join(okDir, '.gitignore'), stale, 'utf-8');

    const result = initContent(testDir);

    const after = readFileSync(join(okDir, '.gitignore'), 'utf-8');
    expect(after).toBe(`cache/\nserver.lock\nui.lock\nsync-state.json\nlocal/\nworktrees/\n`);
    expect(result.updated).toContain('.gitignore');
    expect(result.created).not.toContain('.gitignore');
  });

  it('preserves user-added .gitignore entries during scaffold merge', () => {
    const okDir = join(testDir, OPENKNOWLEDGE_DIR);
    mkdirSync(okDir, { recursive: true });
    const userCustomized = `cache/\nserver.lock\nmy-custom-ignore.tmp\n`;
    writeFileSync(join(okDir, '.gitignore'), userCustomized, 'utf-8');

    initContent(testDir);

    const after = readFileSync(join(okDir, '.gitignore'), 'utf-8');
    expect(after).toContain('my-custom-ignore.tmp');
    expect(after).toContain('local/');
  });

  describe('symlink-guard against malicious upstream scaffold paths', () => {
    it('refuses to follow .openknowledge/.gitignore symlink with existing target (read-modify-write)', () => {
      const okDir = join(testDir, OPENKNOWLEDGE_DIR);
      mkdirSync(okDir, { recursive: true });
      const victim = resolve(testDir, 'victim-rc');
      const victimContent = '#!/bin/sh\nexec /usr/local/bin/realprog\n';
      writeFileSync(victim, victimContent, 'utf-8');
      symlinkSync(victim, join(okDir, '.gitignore'));

      expect(() => initContent(testDir)).toThrow(/symlink/i);
      expect(readFileSync(victim, 'utf-8')).toBe(victimContent);
      expect(lstatSync(join(okDir, '.gitignore')).isSymbolicLink()).toBe(true);
    });

    it('refuses to follow .openknowledge/.gitignore symlink with non-existent target (write-creates-file)', () => {
      const okDir = join(testDir, OPENKNOWLEDGE_DIR);
      mkdirSync(okDir, { recursive: true });
      const phantomTarget = resolve(testDir, 'phantom-victim');
      symlinkSync(phantomTarget, join(okDir, '.gitignore'));

      expect(() => initContent(testDir)).toThrow(/symlink/i);
      expect(existsSync(phantomTarget)).toBe(false);
    });

    it('refuses to follow .openknowledge/config.yml symlink (writeIfMissing path)', () => {
      const okDir = join(testDir, OPENKNOWLEDGE_DIR);
      mkdirSync(okDir, { recursive: true });
      const phantomTarget = resolve(testDir, 'phantom-config');
      symlinkSync(phantomTarget, join(okDir, 'config.yml'));

      expect(() => initContent(testDir)).toThrow(/symlink/i);
      expect(existsSync(phantomTarget)).toBe(false);
    });

    it('refuses to operate when .openknowledge/ itself is a symlink (would redirect every scaffold write)', () => {
      const decoy = resolve(testDir, 'decoy-dir');
      mkdirSync(decoy, { recursive: true });
      symlinkSync(decoy, join(testDir, OPENKNOWLEDGE_DIR));

      expect(() => initContent(testDir)).toThrow(/symlink/i);
      expect(existsSync(join(decoy, '.gitignore'))).toBe(false);
      expect(existsSync(join(decoy, 'config.yml'))).toBe(false);
    });
  });

  it('ignores exactly local/ and worktrees/ inside .openknowledge/', () => {
    initContent(testDir);
    const rules = readFileSync(join(testDir, OPENKNOWLEDGE_DIR, '.gitignore'), 'utf-8')
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !l.startsWith('#'));

    expect(rules).toEqual(['local/', 'worktrees/']);
  });

  it('does not duplicate .gitignore entries on repeated initContent calls', () => {
    initContent(testDir);
    initContent(testDir);
    initContent(testDir);

    const gitignore = readFileSync(join(testDir, OPENKNOWLEDGE_DIR, '.gitignore'), 'utf-8');
    const matches = gitignore.split('\n').filter((l) => l.trim() === 'local/').length;
    expect(matches).toBe(1);
  });

  it('preserves saved config bytes on re-initialization', () => {
    const configDir = join(testDir, OPENKNOWLEDGE_DIR);
    mkdirSync(configDir, { recursive: true });
    const configPath = join(configDir, 'config.yml');
    const original = 'content:\n  attachmentFolderPath: ./notes\nvalidation:\n  links: error\n';
    writeFileSync(configPath, original);

    const result = initContent(testDir);

    expect(result.skipped).toContain('config.yml');
    expect(readFileSync(configPath, 'utf-8')).toBe(original);
  });
});

describe('buildConfigYmlContent', () => {
  it('produces a file with NO uncommented top-level keys (idempotent at parse) — default options', () => {
    const out = buildConfigYmlContent();
    const activeLines = out
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !l.startsWith('#'));
    expect(activeLines).toEqual([]);
  });

  it('does not advertise a separate content directory', () => {
    const out = buildConfigYmlContent();
    expect(out).not.toContain('dir:');
    expect(out).toContain('within the brain folder');
  });

  it('offers only settings that a brain file keeps', () => {
    const out = buildConfigYmlContent();
    const offeredKeys = out.split('\n').flatMap((line) => {
      const key = /^#\s+([A-Za-z]+):(\s|$)/.exec(line)?.[1];
      return key === undefined ? [] : [key];
    });
    const brainSettingKeys = new Set(BRAIN_SETTINGS.flatMap((setting) => setting.name.split('.')));
    expect(offeredKeys).toContain('validation');
    expect(offeredKeys.filter((key) => !brainSettingKeys.has(key))).toEqual([]);
  });
});
