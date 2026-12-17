import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DESKTOP_PRODUCTS } from '@inkeep/openknowledge-core/constants/product';
import * as coreServer from '@inkeep/openknowledge-core/server';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { resolveBundledSkillDir } from '../build-skill-zip.ts';
import { getLogger } from '../logger.ts';
import {
  BRAIN_SKILL_ENTRY,
  BrainSkillSymlinkError,
  brainSkillStageDir,
  stageBrainSkill,
  stagedBundleMatches,
} from './brain-skill-staging.ts';

const log = getLogger('brain-skill-staging-test');
const product = DESKTOP_PRODUCTS.stable;

let dirs: string[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'project-skill-staging-test-'));
  dirs.push(d);
  return d;
}
afterEach(() => {
  vi.restoreAllMocks();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

function writeBundle(dir: string, files: Record<string, string>): string {
  for (const [rel, body] of Object.entries(files)) {
    const abs = join(dir, rel);
    mkdirSync(join(abs, '..'), { recursive: true });
    writeFileSync(abs, body);
  }
  return dir;
}

function listFiles(dir: string, base: string = dir): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir).sort()) {
    const abs = join(dir, entry);
    if (statSync(abs).isDirectory()) out.push(...listFiles(abs, base));
    else out.push(abs.slice(base.length + 1));
  }
  return out;
}

const SMALL_BUNDLE = {
  [BRAIN_SKILL_ENTRY]: '# skill\n',
  'references/a.md': 'alpha\n',
  'references/deep/b.md': 'beta\n',
};

describe('stageBrainSkill', () => {
  test('stages static OSS discovery next to the vendor copy', async () => {
    const localDir = tmp();
    const sourceDir = join(import.meta.dirname, '../../assets/skills/discovery');
    const vendor = await stageBrainSkill({ localDir, sourceDir, product, log });
    const before = readFileSync(join(vendor, BRAIN_SKILL_ENTRY), 'utf8');
    const oss = await stageBrainSkill({
      localDir,
      sourceDir,
      product: DESKTOP_PRODUCTS.oss,
      log,
    });
    expect(oss).toBe(join(localDir, 'agent-skill', 'openknowledge-oss'));
    expect(readFileSync(join(oss, BRAIN_SKILL_ENTRY), 'utf8')).toContain('openknowledge-oss MCP');
    expect(readFileSync(join(vendor, BRAIN_SKILL_ENTRY), 'utf8')).toBe(before);
  });
  test('stages the bundle under <localDir>/agent-skill/openknowledge', async () => {
    const localDir = tmp();
    const source = writeBundle(tmp(), SMALL_BUNDLE);
    const staged = await stageBrainSkill({ localDir, sourceDir: source, product, log });
    expect(staged).toBe(brainSkillStageDir(localDir));
    expect(staged).toBe(join(localDir, 'agent-skill', 'openknowledge'));
    expect(listFiles(staged)).toEqual(listFiles(source));
    for (const rel of listFiles(source)) {
      expect(readFileSync(join(staged, rel))).toEqual(readFileSync(join(source, rel)));
    }
    expect(
      readdirSync(join(localDir, 'agent-skill')).filter((n) => n.startsWith('.install-')),
    ).toEqual([]);
  });

  test('restores a modified or truncated staged copy on the next spawn', async () => {
    const localDir = tmp();
    const source = writeBundle(tmp(), SMALL_BUNDLE);
    const staged = await stageBrainSkill({ localDir, sourceDir: source, product, log });
    writeFileSync(join(staged, BRAIN_SKILL_ENTRY), 'tampered\n');
    rmSync(join(staged, 'references', 'deep'), { recursive: true, force: true });
    expect(stagedBundleMatches(source, staged, product)).toBe(false);

    await stageBrainSkill({ localDir, sourceDir: source, product, log });
    expect(readFileSync(join(staged, BRAIN_SKILL_ENTRY), 'utf8')).toBe('# skill\n');
    expect(readFileSync(join(staged, 'references', 'deep', 'b.md'), 'utf8')).toBe('beta\n');
    expect(stagedBundleMatches(source, staged, product)).toBe(true);
  });

  test.each(['references/a.md', 'references/deep'])(
    'removes retired bundle entries on the next spawn: %s',
    async (retiredPath) => {
      const localDir = tmp();
      const source = writeBundle(tmp(), SMALL_BUNDLE);
      const staged = await stageBrainSkill({ localDir, sourceDir: source, product, log });
      rmSync(join(source, retiredPath), { recursive: true });

      expect(stagedBundleMatches(source, staged, product)).toBe(false);
      await stageBrainSkill({ localDir, sourceDir: source, product, log });

      expect(existsSync(join(staged, retiredPath))).toBe(false);
      expect(listFiles(staged)).toEqual(listFiles(source));
      expect(stagedBundleMatches(source, staged, product)).toBe(true);
    },
  );

  test('leaves an identical staged copy untouched instead of replacing it', async () => {
    const localDir = tmp();
    const source = writeBundle(tmp(), SMALL_BUNDLE);
    const staged = await stageBrainSkill({ localDir, sourceDir: source, product, log });
    const before = statSync(join(staged, BRAIN_SKILL_ENTRY));
    await new Promise((r) => setTimeout(r, 20));
    await stageBrainSkill({ localDir, sourceDir: source, product, log });
    const after = statSync(join(staged, BRAIN_SKILL_ENTRY));
    expect(after.ino).toBe(before.ino);
    expect(after.mtimeMs).toBe(before.mtimeMs);
  });

  test('concurrent spawns converge on one complete copy', async () => {
    const localDir = tmp();
    const source = writeBundle(tmp(), SMALL_BUNDLE);
    const results = await Promise.all(
      Array.from({ length: 6 }, () =>
        stageBrainSkill({ localDir, sourceDir: source, product, log }),
      ),
    );
    expect(new Set(results).size).toBe(1);
    expect(stagedBundleMatches(source, results[0] as string, product)).toBe(true);
    expect(
      readdirSync(join(localDir, 'agent-skill')).filter((n) => n.startsWith('.install-')),
    ).toEqual([]);
  });

  test('refuses a symlinked destination or parent and writes nothing through it', async () => {
    const localDir = tmp();
    const source = writeBundle(tmp(), SMALL_BUNDLE);
    const elsewhere = tmp();
    mkdirSync(localDir, { recursive: true });
    symlinkSync(elsewhere, join(localDir, 'agent-skill'), 'dir');
    await expect(
      stageBrainSkill({ localDir, sourceDir: source, product, log }),
    ).rejects.toBeInstanceOf(BrainSkillSymlinkError);
    expect(readdirSync(elsewhere)).toEqual([]);

    const localDir2 = tmp();
    mkdirSync(join(localDir2, 'agent-skill'), { recursive: true });
    symlinkSync(elsewhere, brainSkillStageDir(localDir2), 'dir');
    await expect(
      stageBrainSkill({ localDir: localDir2, sourceDir: source, product, log }),
    ).rejects.toBeInstanceOf(BrainSkillSymlinkError);
    expect(readdirSync(elsewhere)).toEqual([]);
  });

  test('refuses a symlink installed while waiting for the commit lock', async () => {
    const localDir = tmp();
    const source = writeBundle(tmp(), SMALL_BUNDLE);
    const elsewhere = writeBundle(tmp(), SMALL_BUNDLE);
    const stagedDir = brainSkillStageDir(localDir);
    const lockPath = `${stagedDir}.install.lock`;
    mkdirSync(join(localDir, 'agent-skill'));
    writeFileSync(lockPath, 'held');
    const lock = vi.spyOn(coreServer, 'withFileLock');
    const staging = stageBrainSkill({ localDir, sourceDir: source, product, log });
    const rejected = expect(staging).rejects.toBeInstanceOf(BrainSkillSymlinkError);
    try {
      await vi.waitFor(() => expect(lock).toHaveBeenCalled());
      symlinkSync(elsewhere, stagedDir, 'dir');
    } finally {
      rmSync(lockPath, { force: true });
    }
    await rejected;
    expect(listFiles(elsewhere)).toEqual(Object.keys(SMALL_BUNDLE).sort());
    expect(readFileSync(join(elsewhere, BRAIN_SKILL_ENTRY), 'utf8')).toBe('# skill\n');
  });

  test('rejects a missing source without creating the staged folder', async () => {
    const localDir = tmp();
    await expect(
      stageBrainSkill({ localDir, sourceDir: join(tmp(), 'nope'), product, log }),
    ).rejects.toThrow();
    expect(existsSync(brainSkillStageDir(localDir))).toBe(false);
  });

  test('stages the shipped openknowledge skill with the running app command', async () => {
    const localDir = tmp();
    const source = resolveBundledSkillDir('discovery', { checkDesktop: false });
    const staged = await stageBrainSkill({ localDir, sourceDir: source, product, log });
    const text = readFileSync(join(staged, BRAIN_SKILL_ENTRY), 'utf8');
    expect(text).toMatch(/^name: openknowledge$/m);
    expect(text).toContain('openknowledge --brain <scope/name> exec');
    expect(text).not.toContain('openknowledge-cloud');
    expect(text).not.toContain('open-knowledge');
    expect(text).not.toContain('OpenKnowledge Cloud app');
    expect(listFiles(staged)).toEqual(listFiles(source));
  });

  test('restages the skill when another app opens the brain', async () => {
    const localDir = tmp();
    const source = writeBundle(tmp(), {
      [BRAIN_SKILL_ENTRY]: 'Run `openknowledge-cloud brains`.\n',
    });
    const staged = await stageBrainSkill({ localDir, sourceDir: source, product, log });
    expect(readFileSync(join(staged, BRAIN_SKILL_ENTRY), 'utf8')).toBe(
      'Run `openknowledge brains`.\n',
    );
    const beta = DESKTOP_PRODUCTS.beta;
    expect(stagedBundleMatches(source, staged, beta)).toBe(false);
    await stageBrainSkill({ localDir, sourceDir: source, product: beta, log });
    expect(readFileSync(join(staged, BRAIN_SKILL_ENTRY), 'utf8')).toBe(
      'Run `openknowledge-beta brains`.\n',
    );
  });
});
