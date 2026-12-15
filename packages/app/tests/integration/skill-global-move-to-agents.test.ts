import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import { serveDeviceSkillsFrom } from '@/lib/device-skills-home.test-helper';
import { installSkill } from '@/lib/skills-api';

let fixtureRoot: string;
let home: string;
let requested: string[];

beforeAll(() => {
  fixtureRoot = mkdtempSync(join(tmpdir(), 'ok-global-move-'));
  home = join(fixtureRoot, 'home');
  mkdirSync(join(home, '.claude', 'skills'), { recursive: true });
  vi.stubGlobal('window', new EventTarget());
});

beforeEach(() => {
  requested = serveDeviceSkillsFrom(home).skillRequests;
});

afterAll(() => {
  vi.unstubAllGlobals();
  rmSync(fixtureRoot, { recursive: true, force: true });
});

test("the app's Move to .agents for a Global skill reaches the device route and moves the folder", async () => {
  const skillMd = '---\nname: roamer\ndescription: Use when roaming.\n---\n\nBody.\n';
  mkdirSync(join(home, '.claude/skills/roamer'));
  writeFileSync(join(home, '.claude/skills/roamer/SKILL.md'), skillMd);

  const result = await installSkill({ scope: 'global', name: 'roamer', source: 'agents' });

  expect(requested).toEqual(['POST /v1/local/device/skills/roamer/move-to-agents']);
  expect(result).toMatchObject({ ok: true, hosts: ['agents', 'claude'] });
  const real = join(home, '.agents/skills/roamer');
  expect(lstatSync(real).isDirectory()).toBe(true);
  expect(readFileSync(join(real, 'SKILL.md'), 'utf8')).toBe(skillMd);
  expect(lstatSync(join(home, '.claude/skills/roamer')).isSymbolicLink()).toBe(true);
  expect(realpathSync(join(home, '.claude/skills/roamer'))).toBe(realpathSync(real));
});

test('a Global move refused by the device route reaches the app with the reason it was refused', async () => {
  mkdirSync(join(home, '.claude/skills/twin'), { recursive: true });
  writeFileSync(
    join(home, '.claude/skills/twin/SKILL.md'),
    '---\nname: twin\ndescription: Use when twinning.\n---\n\nClaude\n',
  );
  mkdirSync(join(home, '.agents/skills/twin'), { recursive: true });
  writeFileSync(join(home, '.agents/skills/twin/notes.md'), 'Not a skill.\n');

  const taken = await installSkill({ scope: 'global', name: 'twin', source: 'agents' });

  expect(taken).toMatchObject({ ok: false, reason: 'name-taken' });

  rmSync(join(home, '.agents'), { recursive: true, force: true });
  mkdirSync(join(fixtureRoot, 'dotfiles/skills'), { recursive: true });
  symlinkSync(join(fixtureRoot, 'dotfiles'), join(home, '.agents'));

  const linked = await installSkill({ scope: 'global', name: 'twin', source: 'agents' });

  expect(linked).toMatchObject({ ok: false, reason: 'folder-linked' });
  expect(lstatSync(join(home, '.claude/skills/twin')).isDirectory()).toBe(true);
});
