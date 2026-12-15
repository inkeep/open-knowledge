import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { HARNESS_BOOT_TIMEOUT_MS } from './harness-boot-timeout';
import {
  createRestartableServer,
  type RestartableServer,
} from './restartable-server.test-helper.ts';
import { cliFetch } from './test-harness';

function skillMd(name: string, body: string): string {
  return `---\nname: ${name}\ndescription: test skill\n---\n\n${body}\n`;
}

function writeSkill(root: string, rel: string, body: string): void {
  const dir = join(root, rel);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'SKILL.md'), skillMd(rel.split('/').pop() ?? '', body));
}

describe('skills left in the old .openknowledge/skills folder', () => {
  let root: string | undefined;
  let server: RestartableServer | undefined;

  afterEach(async () => {
    await server?.shutdown();
    if (root !== undefined) rmSync(root, { recursive: true, force: true });
    server = undefined;
    root = undefined;
  });

  async function openBrain(seed: (brain: string, home: string) => void) {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-legacy-skills-')));
    const brain = join(root, 'project');
    const home = join(root, 'home');
    mkdirSync(brain);
    mkdirSync(home);
    seed(brain, home);
    server = await createRestartableServer({
      contentDir: brain,
      configHomedirOverride: home,
      keepContentDir: true,
      seedSkillHostRoot: false,
    });
    return { project: brain, home };
  }

  async function brainSkillPaths(): Promise<Record<string, string>> {
    const response = await cliFetch(`http://127.0.0.1:${server?.port}/v1/brains/local/skills`);
    expect(response.status).toBe(200);
    const { items } = (await response.json()) as { items: Array<{ name: string; path: string }> };
    return Object.fromEntries(items.map((skill) => [skill.name, skill.path]));
  }

  test(
    'a project skill in the old folder stays there and is not listed',
    async () => {
      const { project: brain } = await openBrain((dir) => {
        writeSkill(dir, '.openknowledge/skills/alpha', '# Old copy');
      });

      expect({
        old: readFileSync(join(brain, '.openknowledge/skills/alpha/SKILL.md'), 'utf-8'),
        agents: existsSync(join(brain, '.agents/skills/alpha')),
        listed: (await brainSkillPaths()).alpha,
      }).toEqual({ old: skillMd('alpha', '# Old copy'), agents: false, listed: undefined });
    },
    HARNESS_BOOT_TIMEOUT_MS,
  );

  test(
    'a deleted project skill does not come back from a different copy in the old folder on the next open',
    async () => {
      const { project: brain } = await openBrain((dir) => {
        writeSkill(dir, '.agents/skills/alpha', '# Active copy');
        writeSkill(dir, '.openknowledge/skills/alpha', '# Old copy');
      });

      const deleted = await cliFetch(
        `http://127.0.0.1:${server?.port}/v1/brains/local/skills/alpha`,
        {
          method: 'DELETE',
        },
      );
      expect(deleted.status, await deleted.clone().text()).toBe(200);
      server = await server?.shutdownAndRestartOnSamePort({ downtimeMs: 0 });

      expect({
        agents: existsSync(join(brain, '.agents/skills/alpha')),
        old: readFileSync(join(brain, '.openknowledge/skills/alpha/SKILL.md'), 'utf-8'),
        listed: (await brainSkillPaths()).alpha,
      }).toEqual({ agents: false, old: skillMd('alpha', '# Old copy'), listed: undefined });
    },
    HARNESS_BOOT_TIMEOUT_MS,
  );

  test(
    'a global skill moves into ~/.agents/skills even when the home has an editor skill folder',
    async () => {
      const { home } = await openBrain((_dir, homeDir) => {
        mkdirSync(join(homeDir, '.claude', 'skills'), { recursive: true });
        writeSkill(homeDir, '.openknowledge/skills/beta', '# Beta');
      });

      expect({
        moved: readFileSync(join(home, '.agents/skills/beta/SKILL.md'), 'utf-8'),
        inEditorFolder: existsSync(join(home, '.claude/skills/beta')),
        leftInOldFolder: existsSync(join(home, '.openknowledge/skills/beta')),
      }).toEqual({
        moved: skillMd('beta', '# Beta'),
        inEditorFolder: false,
        leftInOldFolder: false,
      });
    },
    HARNESS_BOOT_TIMEOUT_MS,
  );
});
