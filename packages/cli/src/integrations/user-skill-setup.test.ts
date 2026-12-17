import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { ALL_EDITOR_IDS } from '@inkeep/openknowledge-core';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { prepareUserSkillSetup } from './user-skill-setup.ts';

describe('first-run Skill setup over tools that share one skills folder', () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'ok-user-skill-setup-'));
    vi.stubEnv('XDG_CONFIG_HOME', undefined);
    vi.stubEnv('OK_BUNDLED_SKILLS_DIR', join(import.meta.dirname, '../../../server/assets/skills'));
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  test("names a folder two tools read once, before and after Finish, when Pi's agent folder is the shared one", () => {
    mkdirSync(join(home, '.codex'));
    mkdirSync(join(home, '.agents'));
    vi.stubEnv('PI_CODING_AGENT_DIR', join(home, '.agents'));

    const fresh = prepareUserSkillSetup(home);
    expect(fresh.paths).toEqual(['~/.agents/skills/openknowledge']);
    expect(fresh.apply(true)).toEqual({ ok: true, kept: [] });

    const installed = prepareUserSkillSetup(home);
    expect(installed.installed).toBe(true);
    expect(installed.paths).toEqual(['~/.agents/skills/openknowledge']);
  });

  test("writes one copy for Copilot and Pi when Pi's agent folder is the shared one Copilot also reads", () => {
    mkdirSync(join(home, '.copilot'));
    mkdirSync(join(home, '.agents'));
    vi.stubEnv('PI_CODING_AGENT_DIR', join(home, '.agents'));

    const fresh = prepareUserSkillSetup(home);
    expect(fresh.paths).toEqual(['~/.agents/skills/openknowledge']);
    expect(fresh.apply(true)).toEqual({ ok: true, kept: [] });

    expect(existsSync(join(home, '.agents', 'skills', 'openknowledge', 'SKILL.md'))).toBe(true);
    expect(existsSync(join(home, '.copilot', 'skills', 'openknowledge'))).toBe(false);
  });

  test('names a skills folder once when another tool reaches it through a link', () => {
    mkdirSync(join(home, '.claude', 'skills'), { recursive: true });
    mkdirSync(join(home, '.codex'));
    mkdirSync(join(home, '.agents'));
    symlinkSync(join(home, '.claude', 'skills'), join(home, '.agents', 'skills'), 'dir');

    const fresh = prepareUserSkillSetup(home);
    expect(fresh.paths).toEqual(['~/.claude/skills/openknowledge']);
    expect(fresh.apply(true)).toEqual({ ok: true, kept: [] });
    expect(prepareUserSkillSetup(home).paths).toEqual(['~/.claude/skills/openknowledge']);
  });

  test.for([
    { order: 'Codex before Pi', manager: 'codex', host: '.codex', skills: '.agents/skills' },
    {
      order: 'Pi before Antigravity',
      manager: 'antigravity',
      host: '.gemini',
      skills: '.gemini/config/skills',
    },
  ] as const)(
    'writes a linked folder that one detected tool manages, whatever order the tools reach it in: $order',
    ({ manager, host, skills }) => {
      const piDir = dirname(join(home, skills));
      mkdirSync(join(home, host), { recursive: true });
      mkdirSync(piDir, { recursive: true });
      mkdirSync(join(home, 'synced', 'skills'), { recursive: true });
      symlinkSync(join(home, 'synced', 'skills'), join(home, skills), 'dir');
      vi.stubEnv('PI_CODING_AGENT_DIR', piDir);

      const fresh = prepareUserSkillSetup(home);
      expect(fresh.skipped).toEqual([]);
      expect(fresh.paths).toEqual([`~/${skills}/openknowledge`]);
      expect(fresh.apply(true)).toEqual({ ok: true, kept: [] });
      expect(existsSync(join(home, 'synced', 'skills', 'openknowledge', 'SKILL.md'))).toBe(true);
      expect(ALL_EDITOR_IDS.indexOf('pi') < ALL_EDITOR_IDS.indexOf(manager)).toBe(
        manager === 'antigravity',
      );
    },
  );

  test('skips a linked folder when the only tool that reads it manages a folder the link leads out of', () => {
    mkdirSync(join(home, 'synced', 'skills'), { recursive: true });
    mkdirSync(join(home, '.agents'));
    symlinkSync(join(home, 'synced', 'skills'), join(home, '.agents', 'skills'), 'dir');
    vi.stubEnv('PI_CODING_AGENT_DIR', join(home, '.agents'));

    const fresh = prepareUserSkillSetup(home);
    expect(fresh.skipped).toEqual([{ root: '~/.agents/skills', reason: 'folder-linked' }]);
    expect(fresh.paths).toEqual([]);
  });

  test('names the edited copy an unticked Finish leaves in place', () => {
    mkdirSync(join(home, '.claude'));
    const setup = prepareUserSkillSetup(home);
    expect(setup.apply(true)).toEqual({ ok: true, kept: [] });
    const skill = join(home, '.claude', 'skills', 'openknowledge', 'SKILL.md');
    writeFileSync(skill, `${readFileSync(skill, 'utf8')}\nMy own note.\n`);

    expect(prepareUserSkillSetup(home).apply(false)).toEqual({
      ok: true,
      kept: ['~/.claude/skills/openknowledge'],
    });
    expect(existsSync(skill)).toBe(true);
  });

  test('skips and names a skill folder that holds no SKILL.md, and a ticked Finish still succeeds', () => {
    const folder = join(home, '.claude', 'skills', 'openknowledge');
    mkdirSync(join(folder, 'references'), { recursive: true });

    const setup = prepareUserSkillSetup(home);
    expect(setup.skipped).toEqual([{ root: '~/.claude/skills', reason: 'name-taken' }]);
    expect(setup.paths).toEqual([]);
    expect(setup.apply(true)).toEqual({ ok: true, kept: [] });
    expect(existsSync(join(folder, 'references'))).toBe(true);
    expect(existsSync(join(folder, 'SKILL.md'))).toBe(false);
  });

  test('skips and names a file with the Skill folder name, and a ticked Finish still succeeds', () => {
    const file = join(home, '.claude', 'skills', 'openknowledge');
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, 'notes\n');

    const setup = prepareUserSkillSetup(home);
    expect(setup.skipped).toEqual([{ root: '~/.claude/skills', reason: 'name-taken' }]);
    expect(setup.paths).toEqual([]);
    expect(setup.apply(true)).toEqual({ ok: true, kept: [] });
    expect(readFileSync(file, 'utf8')).toBe('notes\n');
  });

  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'installs the Skill when Finish is retried after a write that failed partway through the bundle',
    () => {
      mkdirSync(join(home, '.claude', 'skills'), { recursive: true });
      const bundles = join(home, 'bundles');
      cpSync(
        join(import.meta.dirname, '../../../server/assets/skills/discovery'),
        join(bundles, 'discovery'),
        { recursive: true },
      );
      vi.stubEnv('OK_BUNDLED_SKILLS_DIR', bundles);
      const source = join(bundles, 'discovery', 'SKILL.md');
      chmodSync(source, 0o000);
      const failed = prepareUserSkillSetup(home).apply(true);
      chmodSync(source, 0o644);
      expect(failed.ok).toBe(false);

      const retry = prepareUserSkillSetup(home);
      expect(retry.skipped).toEqual([]);
      expect(retry.apply(true)).toEqual({ ok: true, kept: [] });
      expect(existsSync(join(home, '.claude', 'skills', 'openknowledge', 'SKILL.md'))).toBe(true);
    },
  );
});
