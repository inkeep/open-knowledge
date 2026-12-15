import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { globalSkills } from './test-harness';

let tmpHome: string;
const copilotUserSkill = (name: string) => join(tmpHome, '.copilot', 'skills', name, 'SKILL.md');
const copilotProjectRootAtHome = (name: string) => join(tmpHome, '.github', 'skills', name);

function writeSkill(root: string, name: string, body: string): void {
  const dir = join(tmpHome, root, 'skills', name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: Global copilot skill.\n---\n\n${body}\n`,
  );
}

beforeAll(() => {
  tmpHome = mkdtempSync(join(tmpdir(), 'ok-copilot-root-home-'));
});
afterAll(() => {
  rmSync(tmpHome, { recursive: true, force: true });
});

describe('global Copilot projection uses the user root (PRD-7620)', () => {
  test('a global skill linked into copilot lands in ~/.copilot/skills, not ~/.github/skills', async () => {
    const name = 'gh-copilot-global';
    writeSkill('.agents', name, '# G');
    writeSkill('.copilot', name, '# A copilot fork');

    const resolved = await globalSkills({ configHomeDir: tmpHome }, `/${name}/resolve-fork`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ keep: 'agents' }),
    });
    expect(resolved.status).toBe(200);

    expect(readFileSync(copilotUserSkill(name), 'utf-8')).toContain('# G');
    expect(existsSync(copilotProjectRootAtHome(name))).toBe(false);
  });
});
