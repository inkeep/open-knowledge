import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { resolveBundledSkillDir } from './build-skill-zip.ts';

function desktopSkillDir(appsRoot: string, which: 'discovery' | 'write-skill'): string {
  return join(
    appsRoot,
    'OpenKnowledge.app',
    'Contents',
    'Resources',
    'cli',
    'dist',
    'assets',
    'skills',
    which,
  );
}

describe('resolveBundledSkillDir', () => {
  test('resolves the discovery bundle to an existing dir containing SKILL.md', () => {
    const dir = resolveBundledSkillDir('discovery', { checkDesktop: false });
    expect(dir.endsWith('discovery')).toBe(true);
    expect(existsSync(join(dir, 'SKILL.md'))).toBe(true);
  });

  test('resolves the write-skill bundle to an existing dir containing SKILL.md', () => {
    const dir = resolveBundledSkillDir('write-skill', { checkDesktop: false });
    expect(dir.endsWith('write-skill')).toBe(true);
    expect(existsSync(join(dir, 'SKILL.md'))).toBe(true);
  });

  test('discovery and write-skill resolve to siblings under one skills/ root (AC4)', () => {
    const d = resolveBundledSkillDir('discovery', { checkDesktop: false });
    const p = resolveBundledSkillDir('write-skill', { checkDesktop: false });
    expect(dirname(d)).toBe(dirname(p));
  });

  test('a co-installed OK Desktop wins on macOS when checkDesktop is on (AC4)', () => {
    const home = mkdtempSync(join(tmpdir(), 'ok-resolver-'));
    try {
      const simulated = desktopSkillDir(join(home, 'Applications'), 'discovery');
      mkdirSync(simulated, { recursive: true });
      const dir = resolveBundledSkillDir('discovery', {
        home,
        platform: 'darwin',
        checkDesktop: true,
      });
      expect(dir).toContain('OpenKnowledge.app');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('the Desktop probe resolves the write-skill bundle too', () => {
    const home = mkdtempSync(join(tmpdir(), 'ok-resolver-'));
    try {
      mkdirSync(desktopSkillDir(join(home, 'Applications'), 'write-skill'), { recursive: true });
      const dir = resolveBundledSkillDir('write-skill', {
        home,
        platform: 'darwin',
        checkDesktop: true,
      });
      expect(dir).toContain('OpenKnowledge.app');
      expect(dir.endsWith('write-skill')).toBe(true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('checkDesktop:false skips the Desktop probe', () => {
    const home = mkdtempSync(join(tmpdir(), 'ok-resolver-'));
    try {
      mkdirSync(desktopSkillDir(join(home, 'Applications'), 'write-skill'), { recursive: true });
      const dir = resolveBundledSkillDir('write-skill', {
        home,
        platform: 'darwin',
        checkDesktop: false,
      });
      expect(dir).not.toContain('OpenKnowledge.app');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('non-darwin platforms skip the Desktop probe even with checkDesktop on', () => {
    const home = mkdtempSync(join(tmpdir(), 'ok-resolver-'));
    try {
      mkdirSync(desktopSkillDir(join(home, 'Applications'), 'write-skill'), { recursive: true });
      const dir = resolveBundledSkillDir('write-skill', {
        home,
        platform: 'linux',
        checkDesktop: true,
      });
      expect(dir).not.toContain('OpenKnowledge.app');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('default (checkDesktop omitted) skips the Desktop probe on darwin', () => {
    const home = mkdtempSync(join(tmpdir(), 'ok-resolver-'));
    try {
      mkdirSync(desktopSkillDir(join(home, 'Applications'), 'write-skill'), { recursive: true });
      const dir = resolveBundledSkillDir('write-skill', {
        home,
        platform: 'darwin',
      });
      expect(dir).not.toContain('OpenKnowledge.app');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
