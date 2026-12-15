import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DESKTOP_PRODUCTS,
  openKnowledgeSkillTextFor,
  retiredBuiltinSkillNames,
  USER_SKILL_HOSTS,
} from '@inkeep/openknowledge-core';
import { BUNDLE_SKILL_NAME, USER_GLOBAL_BUNDLE_IDS } from '@inkeep/openknowledge-server';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cloudSkillDir } from './cloud-skill-roots.ts';
import { discoverySkillBaseHash } from './discovery-skill-index.ts';
import { removeUserGlobalSkillBundle, userGlobalSkillBundleTargets } from './skill-teardown.ts';

function renderedCopy(text: string): string {
  return text.replace(
    'metadata:\n',
    `metadata:\n  openknowledge-base-hash: ${discoverySkillBaseHash(text)}\n`,
  );
}

const HOME = '/home/tester';

beforeEach(() => {
  vi.stubEnv('PI_CODING_AGENT_DIR', undefined);
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'stable');
  vi.stubEnv('OK_BUNDLED_SKILLS_DIR', join(import.meta.dirname, '../../../server/assets/skills'));
});

afterEach(() => {
  vi.unstubAllEnvs();
});

const SHIPPED_DISCOVERY_SKILL = readFileSync(
  join(import.meta.dirname, '../../../server/assets/skills/discovery/SKILL.md'),
  'utf8',
);

function skillWrittenBy(product: keyof typeof DESKTOP_PRODUCTS): string {
  return openKnowledgeSkillTextFor(SHIPPED_DISCOVERY_SKILL, DESKTOP_PRODUCTS[product]);
}

const OWN_SKILL_MD = skillWrittenBy('stable');

describe('userGlobalSkillBundleTargets', () => {
  test('targets the central store + every per-host dir for each user-global bundle, under its current and retired names', () => {
    const targets = userGlobalSkillBundleTargets(HOME);
    const names = USER_GLOBAL_BUNDLE_IDS.map((bundleId) => ({
      bundleId,
      current: BUNDLE_SKILL_NAME[bundleId],
      retired: retiredBuiltinSkillNames(BUNDLE_SKILL_NAME[bundleId]),
    }));
    const expectedCount = names.reduce(
      (sum, { retired }) => sum + (1 + retired.length) * (1 + USER_SKILL_HOSTS.length),
      0,
    );
    expect(targets.length).toBe(expectedCount);

    for (const { bundleId, current, retired } of names) {
      for (const name of [current, ...retired]) {
        const ownershipChecked = name !== current;
        expect(targets).toContainEqual({
          path: join(HOME, '.agents', 'skills', name),
          containWithin: HOME,
          bundleId,
          scope: 'central',
          ...(ownershipChecked ? { requireOurSkill: true } : {}),
        });
        for (const host of USER_SKILL_HOSTS) {
          expect(targets).toContainEqual({
            path: join(HOME, host.skillsRoot, name),
            containWithin: HOME,
            bundleId,
            scope: 'host',
            hostDir: host.hostDir,
            ...(ownershipChecked || host.editorId === 'pi' ? { requireOurSkill: true } : {}),
          });
        }
      }
    }
    const paths = targets.map((target) => target.path);
    expect(paths).toContain(join(HOME, '.pi', 'agent', 'skills', 'openknowledge'));
    expect(paths).toContain(join(HOME, '.copilot', 'skills', 'openknowledge'));
    expect(paths).toContain(join(HOME, '.claude', 'skills', 'open-knowledge'));
  });

  test('bounds a configured Pi or XDG skills root by that configured root, not by home', () => {
    const env = { PI_CODING_AGENT_DIR: '/srv/pi-agent', XDG_CONFIG_HOME: '/srv/xdg' };
    const bases = new Map(
      userGlobalSkillBundleTargets(HOME, { cloud: true, env }).map((t) => [
        t.path,
        t.containWithin,
      ]),
    );
    expect(bases.get('/srv/pi-agent/skills/openknowledge')).toBe('/srv/pi-agent');
    expect(bases.get(join(HOME, '.pi', 'agent', 'skills', 'openknowledge'))).toBe(HOME);
    expect(bases.get('/srv/xdg/opencode/skills/openknowledge')).toBe('/srv/xdg');
  });

  test('targets only the discovery skill, never the write skill', () => {
    const paths = userGlobalSkillBundleTargets(HOME).map((t) => t.path);
    expect(paths.length).toBeGreaterThan(0);
    expect(
      paths.every((p) =>
        ['/openknowledge', '/open-knowledge', '/open-knowledge-discovery'].some((end) =>
          p.endsWith(end),
        ),
      ),
    ).toBe(true);
  });

  test('removes the copy an earlier build wrote under the retired name, keeping unstamped and edited ones', () => {
    const home = mkdtempSync(join(tmpdir(), 'ok-teardown-retired-'));
    const ours = join(home, '.claude', 'skills', 'open-knowledge');
    const team = join(home, '.cursor', 'skills', 'open-knowledge');
    const edited = join(home, '.agents', 'skills', 'open-knowledge');
    try {
      for (const [dir, text] of [
        [
          ours,
          renderedCopy(
            '---\nname: open-knowledge\nmetadata:\n  openknowledge-channel: cloud\n---\n# a\n',
          ),
        ],
        [team, '---\nname: open-knowledge\ndescription: team\n---\n# ours\n'],
        [
          edited,
          '---\nname: open-knowledge\nmetadata:\n  openknowledge-channel: cloud\n  openknowledge-base-hash: 5f1c0d9e\n---\n# mine\n',
        ],
      ] as const) {
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'SKILL.md'), text);
      }

      expect(removeUserGlobalSkillBundle(home, 'discovery')).toEqual([edited]);

      expect(existsSync(ours)).toBe(false);
      expect(readFileSync(join(team, 'SKILL.md'), 'utf8')).toContain('# ours');
      expect(readFileSync(join(edited, 'SKILL.md'), 'utf8')).toContain('# mine');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('adds the Cloud-only discovery roots only when asked, and removal reaches them', () => {
    vi.stubEnv('XDG_CONFIG_HOME', '');
    const home = mkdtempSync(join(tmpdir(), 'ok-teardown-cloud-'));
    const name = BUNDLE_SKILL_NAME.discovery;
    const cloudOnly = [
      join(home, '.config', 'opencode', 'skills', name),
      join(home, '.gemini', 'config', 'skills', name),
    ];
    try {
      const stablePaths = userGlobalSkillBundleTargets(home).map((t) => t.path);
      for (const path of cloudOnly) expect(stablePaths).not.toContain(path);
      const cloudPaths = userGlobalSkillBundleTargets(home, { cloud: true }).map((t) => t.path);
      expect(cloudPaths.filter((path) => cloudOnly.includes(path))).toEqual(cloudOnly);
      expect(new Set(cloudPaths).size).toBe(cloudPaths.length);

      for (const path of cloudOnly) {
        mkdirSync(path, { recursive: true });
        writeFileSync(join(path, 'SKILL.md'), OWN_SKILL_MD);
      }
      removeUserGlobalSkillBundle(home, 'discovery');
      for (const path of cloudOnly) expect(existsSync(path)).toBe(true);
      removeUserGlobalSkillBundle(home, 'discovery', { cloud: true });
      for (const path of cloudOnly) expect(existsSync(path)).toBe(false);
    } finally {
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('Cloud removal deletes only Cloud-written copies and leaves every other copy byte-identical', () => {
    const home = mkdtempSync(join(tmpdir(), 'ok-teardown-cloud-owned-'));
    const name = BUNDLE_SKILL_NAME.discovery;
    const cloud = join(home, '.agents', 'skills', name);
    const stable = join(home, '.claude', 'skills', name);
    const userOwn = join(home, '.cursor', 'skills', name);
    try {
      for (const [dir, text] of [
        [cloud, OWN_SKILL_MD],
        [
          stable,
          '---\nname: open-knowledge-discovery\nmetadata:\n  author: "Inkeep"\n---\nStable\n',
        ],
        [userOwn, '# my own notes\n'],
      ] as const) {
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, 'SKILL.md'), text);
        if (dir === cloud) continue;
        mkdirSync(join(dir, 'references'), { recursive: true });
        writeFileSync(join(dir, 'references', 'extra.md'), 'kept\n');
      }

      removeUserGlobalSkillBundle(home, 'discovery', { cloud: true });

      expect(existsSync(cloud)).toBe(false);
      for (const dir of [stable, userOwn]) {
        expect(readFileSync(join(dir, 'references', 'extra.md'), 'utf8')).toBe('kept\n');
      }
      expect(readFileSync(join(stable, 'SKILL.md'), 'utf8')).toContain('Stable');
      expect(readFileSync(join(userOwn, 'SKILL.md'), 'utf8')).toBe('# my own notes\n');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('refuses a copy behind a symlinked skills root that leads outside home', () => {
    const home = mkdtempSync(join(tmpdir(), 'ok-teardown-link-'));
    const outside = mkdtempSync(join(tmpdir(), 'ok-teardown-shared-'));
    try {
      const copy = join(outside, BUNDLE_SKILL_NAME.discovery);
      mkdirSync(copy, { recursive: true });
      writeFileSync(join(copy, 'SKILL.md'), OWN_SKILL_MD);
      writeFileSync(join(outside, 'sentinel.txt'), 'keep\n');
      mkdirSync(join(home, '.claude'), { recursive: true });
      symlinkSync(outside, join(home, '.claude', 'skills'));

      expect(() => removeUserGlobalSkillBundle(home, 'discovery', { cloud: true })).toThrow(
        AggregateError,
      );

      expect(readFileSync(join(copy, 'SKILL.md'), 'utf8')).toBe(OWN_SKILL_MD);
      expect(readFileSync(join(outside, 'sentinel.txt'), 'utf8')).toBe('keep\n');
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  test.for([
    {
      copy: 'a copy with an edited body',
      text: `${skillWrittenBy('stable')}\nAlways cite sources.\n`,
    },
    { copy: 'a copy OpenKnowledge Beta wrote', text: skillWrittenBy('beta') },
  ])('turning the skill off keeps $copy', ({ text }) => {
    const home = mkdtempSync(join(tmpdir(), 'ok-teardown-keep-'));
    try {
      const dir = join(home, '.claude', 'skills', BUNDLE_SKILL_NAME.discovery);
      const own = join(home, '.agents', 'skills', BUNDLE_SKILL_NAME.discovery);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'SKILL.md'), text);
      mkdirSync(own, { recursive: true });
      writeFileSync(join(own, 'SKILL.md'), OWN_SKILL_MD);

      removeUserGlobalSkillBundle(home, 'discovery', { cloud: true });

      expect(readFileSync(join(dir, 'SKILL.md'), 'utf8')).toBe(text);
      expect(existsSync(own)).toBe(false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("removal reaches Pi's PI_CODING_AGENT_DIR skills and keeps a Pi copy OpenKnowledge did not write", () => {
    const home = mkdtempSync(join(tmpdir(), 'ok-teardown-pi-'));
    const env = { PI_CODING_AGENT_DIR: join(home, 'pi-agent-store') };
    const name = BUNDLE_SKILL_NAME.discovery;
    const override = cloudSkillDir('user', 'pi', home, name, env);
    const literal = join(home, '.pi', 'agent', 'skills', name);
    try {
      if (override === null) throw new Error('Pi has a user skill root');
      mkdirSync(override, { recursive: true });
      writeFileSync(join(override, 'SKILL.md'), OWN_SKILL_MD);
      mkdirSync(literal, { recursive: true });
      writeFileSync(join(literal, 'SKILL.md'), '# my own Pi notes\n');

      removeUserGlobalSkillBundle(home, 'discovery', { env });

      expect(existsSync(override)).toBe(false);
      expect(readFileSync(join(literal, 'SKILL.md'), 'utf8')).toBe('# my own Pi notes\n');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('never targets the shared ~/.agents/skills root itself', () => {
    const paths = userGlobalSkillBundleTargets(HOME).map((t) => t.path);
    expect(paths).not.toContain(join(HOME, '.agents', 'skills'));
    for (const t of userGlobalSkillBundleTargets(HOME).filter((x) => x.scope === 'central')) {
      expect(t.path.startsWith(`${join(HOME, '.agents', 'skills')}/`)).toBe(true);
    }
  });
});

describe('userGlobalSkillBundleTargets / removeUserGlobalSkillBundle — home guard', () => {
  test.each(['', '.', 'relative/home'])('a non-absolute home (%j) throws', (bogus) => {
    expect(() => userGlobalSkillBundleTargets(bogus)).toThrow(/absolute home/);
    expect(() => removeUserGlobalSkillBundle(bogus, 'discovery')).toThrow(/absolute home/);
  });

  test('a relative home cannot delete a matching tree in the cwd', () => {
    const box = mkdtempSync(join(tmpdir(), 'ok-teardown-cwd-'));
    const victim = join(box, '.agents', 'skills', 'open-knowledge-discovery');
    mkdirSync(victim, { recursive: true });
    writeFileSync(join(victim, 'SKILL.md'), '# x\n', 'utf-8');
    const prev = process.cwd();
    process.chdir(box);
    try {
      expect(() => removeUserGlobalSkillBundle('', 'discovery')).toThrow();
      expect(existsSync(victim)).toBe(true);
    } finally {
      process.chdir(prev);
    }
  });
});
