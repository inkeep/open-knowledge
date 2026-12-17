import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { retiredBuiltinSkillNames, USER_SKILL_HOSTS } from '@inkeep/openknowledge-core';
import { BUNDLE_SKILL_NAME, USER_GLOBAL_BUNDLE_IDS } from '@inkeep/openknowledge-server';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { userGlobalSkillBundleTargets } from './skill-teardown.ts';

const HOME = '/home/tester';

beforeEach(() => {
  vi.stubEnv('PI_CODING_AGENT_DIR', undefined);
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'stable');
  vi.stubEnv('OK_BUNDLED_SKILLS_DIR', join(import.meta.dirname, '../../../server/assets/skills'));
});

afterEach(() => {
  vi.unstubAllEnvs();
});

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

  test('adds the Cloud-only discovery roots only when asked', () => {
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
    } finally {
      vi.unstubAllEnvs();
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

describe('userGlobalSkillBundleTargets — home guard', () => {
  test.each(['', '.', 'relative/home'])('a non-absolute home (%j) throws', (bogus) => {
    expect(() => userGlobalSkillBundleTargets(bogus)).toThrow(/absolute home/);
  });
});
