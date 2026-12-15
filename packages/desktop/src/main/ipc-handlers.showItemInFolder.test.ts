import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { userGlobalSkillRoots } from '@inkeep/openknowledge-core/skills-catalog';
import { describe, expect, test } from 'vitest';
import { revealAllowedRoots, showItemInFolder } from './ipc-handlers.ts';

const HOME = resolve('/Users/tester');
const BUG_REPORTS = join(HOME, '.openknowledge', 'bug-reports');
const BRAIN = join(HOME, 'projects', 'demo');
const SKILL_ROOTS = userGlobalSkillRoots(HOME);

describe('revealAllowedRoots — the policy the reveal handler passes in', () => {
  test('carries the bug-report dir and every user-global skill root', () => {
    const roots = revealAllowedRoots();
    const home = homedir();

    expect(roots).toContain(join(home, '.openknowledge', 'bug-reports'));
    expect(roots).toContain(join(home, '.claude', 'skills'));
    expect(roots).toContain(join(home, '.agents', 'skills'));
    expect(roots).toContain(join(home, '.claude', 'plugins'));
    expect(roots).toContain(join(home, '.openknowledge', 'skills'));
  });

  test('admits a real global skill path and still refuses a sibling home dir', () => {
    const home = homedir();
    const reveal = (p: string) =>
      showItemInFolder(
        {
          platform: process.platform,
          projectPath: join(home, 'projects', 'demo'),
          allowedRoots: revealAllowedRoots(),
          showItemInFolder: () => {},
        },
        p,
      );

    expect(reveal(join(home, '.claude', 'skills', 'build-ok-dmg', 'SKILL.md'))).toEqual({
      ok: true,
    });
    expect(reveal(join(home, '.ssh', 'id_rsa'))).toEqual({ ok: false, reason: 'out-of-project' });
  });
});

describe('showItemInFolder — allowedRoots for bug-report zips', () => {
  test('editor window (brain bound) reveals a bug-report zip via allowedRoots', () => {
    const zip = join(BUG_REPORTS, '2026-07-10T00-00-00-bugreport.zip');
    const revealed: string[] = [];
    const outcome = showItemInFolder(
      {
        platform: process.platform,
        projectPath: BRAIN,
        allowedRoots: [BUG_REPORTS],
        showItemInFolder: (p) => revealed.push(p),
      },
      zip,
    );
    expect(outcome).toEqual({ ok: true });
    expect(revealed).toEqual([zip]);
  });

  test('Navigator window (no brain) still reveals a bug-report zip via allowedRoots', () => {
    const zip = join(BUG_REPORTS, 'report.zip');
    const revealed: string[] = [];
    const outcome = showItemInFolder(
      {
        platform: process.platform,
        projectPath: undefined,
        allowedRoots: [BUG_REPORTS],
        showItemInFolder: (p) => revealed.push(p),
      },
      zip,
    );
    expect(outcome).toEqual({ ok: true });
    expect(revealed).toEqual([zip]);
  });

  test('a brain file is still revealed (unchanged behavior)', () => {
    const file = join(BRAIN, 'notes.md');
    const revealed: string[] = [];
    const outcome = showItemInFolder(
      {
        platform: process.platform,
        projectPath: BRAIN,
        allowedRoots: [BUG_REPORTS],
        showItemInFolder: (p) => revealed.push(p),
      },
      file,
    );
    expect(outcome).toEqual({ ok: true });
    expect(revealed).toEqual([file]);
  });

  test('an arbitrary out-of-project, out-of-allowed path is still refused', () => {
    const revealed: string[] = [];
    const outcome = showItemInFolder(
      {
        platform: process.platform,
        projectPath: BRAIN,
        allowedRoots: [BUG_REPORTS],
        showItemInFolder: (p) => revealed.push(p),
      },
      resolve('/etc/passwd'),
    );
    expect(outcome).toEqual({ ok: false, reason: 'out-of-project' });
    expect(revealed).toEqual([]);
  });

  test('without allowedRoots, a bug-report zip is refused (the pre-fix regression)', () => {
    const zip = join(BUG_REPORTS, 'report.zip');
    const revealed: string[] = [];
    const outcome = showItemInFolder(
      {
        platform: process.platform,
        projectPath: BRAIN,
        showItemInFolder: (p) => revealed.push(p),
      },
      zip,
    );
    expect(outcome).toEqual({ ok: false, reason: 'out-of-project' });
    expect(revealed).toEqual([]);
  });

  test('a global skill in a harness home is revealed via allowedRoots', () => {
    const skillMd = join(SKILL_ROOTS[0] ?? '', 'migrate-to-codex', 'SKILL.md');
    const revealed: string[] = [];
    const outcome = showItemInFolder(
      {
        platform: process.platform,
        projectPath: BRAIN,
        allowedRoots: [BUG_REPORTS, ...SKILL_ROOTS],
        showItemInFolder: (p) => revealed.push(p),
      },
      skillMd,
    );
    expect(outcome).toEqual({ ok: true });
    expect(revealed).toEqual([skillMd]);
  });

  test('every user-global skill root is admitted', () => {
    for (const root of SKILL_ROOTS) {
      const dir = join(root, 'some-skill', 'references');
      expect(
        showItemInFolder(
          {
            platform: process.platform,
            projectPath: BRAIN,
            allowedRoots: [BUG_REPORTS, ...SKILL_ROOTS],
            showItemInFolder: () => {},
          },
          dir,
        ),
      ).toEqual({ ok: true });
    }
  });

  test('a non-skill path in the same home is still refused', () => {
    const outcome = showItemInFolder(
      {
        platform: process.platform,
        projectPath: BRAIN,
        allowedRoots: [BUG_REPORTS, ...SKILL_ROOTS],
        showItemInFolder: () => {},
      },
      join(HOME, '.ssh', 'id_rsa'),
    );
    expect(outcome).toEqual({ ok: false, reason: 'out-of-project' });
  });

  test('Navigator window with no brain and no allowedRoots refuses', () => {
    const revealed: string[] = [];
    const outcome = showItemInFolder(
      {
        platform: process.platform,
        projectPath: undefined,
        showItemInFolder: (p) => revealed.push(p),
      },
      join(BUG_REPORTS, 'report.zip'),
    );
    expect(outcome).toEqual({ ok: false, reason: 'no-project-bound' });
    expect(revealed).toEqual([]);
  });
});
