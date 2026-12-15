import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OPENKNOWLEDGE_PLUGINS_REPO, type SkillsListSuccess } from '@inkeep/openknowledge-core';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { HARNESS_BOOT_TIMEOUT_MS } from '../harness-boot-timeout';
import {
  brainApiUrl,
  cliFetch,
  createTestServer,
  fetchSkillsList,
  globalSkills,
  type PublicApiErrorBody,
  type TestServer,
} from '../test-harness';

let server: TestServer;
let homeDir: string;
const base = () => `http://127.0.0.1:${server.port}`;

const GLOBAL_BUILTINS = [
  {
    name: 'openknowledge',
    description: 'What OpenKnowledge is and how to install it.',
    managed: true,
  },
  {
    name: 'openknowledge-write-skill',
    description: 'Author a new Agent Skill.',
    managed: undefined,
  },
] as const;

beforeAll(async () => {
  homeDir = mkdtempSync(join(tmpdir(), 'ok-global-builtin-'));
  for (const { name, description } of GLOBAL_BUILTINS) {
    const dir = join(homeDir, '.claude', 'skills', name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'SKILL.md'),
      `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\nBuilt-in.\n`,
      'utf-8',
    );
  }
  server = await createTestServer({ configHomedirOverride: homeDir });
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
  rmSync(homeDir, { recursive: true, force: true });
});

describe('built-in global openknowledge skills: read-only surfacing', () => {
  test('the skills list shows each as a global entry, with only discovery managed', async () => {
    const res = await fetchSkillsList(server);
    expect(res.status).toBe(200);
    const listed = (await res.json()) as SkillsListSuccess;
    for (const { name, description, managed } of GLOBAL_BUILTINS) {
      const entry = listed.skills.find((s) => s.name === name);
      expect(entry).toBeDefined();
      expect(entry?.managed).toBe(managed);
      expect(entry?.scope).toBe('global');
      expect(entry?.installed).toBe(true);
      expect(entry?.hosts).toContain('claude');
      expect(entry?.description).toBe(description);
      expect(entry?.size?.alwaysOn).toBeGreaterThan(0);
      expect(entry?.origin?.source).toBe(OPENKNOWLEDGE_PLUGINS_REPO);
      expect(entry?.origin?.skill).toBe(name);
      expect(entry?.origin?.autoUpdate).toBe(false);
    }
  });

  test('a user-global built-in cannot be materialized into a brain', async () => {
    const res = await cliFetch(brainApiUrl(server.port, 'skills/openknowledge/move-to-agents'), {
      method: 'POST',
    });
    expect(res.status).toBe(404);
    expect(existsSync(join(server.contentDir, '.claude/skills/openknowledge'))).toBe(false);
    expect(existsSync(join(server.contentDir, '.agents/skills/openknowledge'))).toBe(false);
    expect((await cliFetch(brainApiUrl(server.port, 'skills/openknowledge'))).status).toBe(404);
  });

  test('a built-in cannot be moved between scopes', async () => {
    const res = await cliFetch(`${base()}/v1/local/skills/move-scope`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'openknowledge',
        fromScope: 'global',
        toScope: 'brain',
      }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as PublicApiErrorBody;
    expect(body).toMatchObject({
      defined: true,
      code: 'BAD_REQUEST',
      data: { detail: 'BUILTIN_SCOPE_FIXED' },
    });
    expect(body.message).not.toContain('BUILTIN_SCOPE_FIXED');
  });

  test('an ordinary skill that exists nowhere is still a 404', async () => {
    const res = await cliFetch(brainApiUrl(server.port, 'skills/not-a-real-skill/move-to-agents'), {
      method: 'POST',
    });
    expect(res.status).toBe(404);
  });

  test('GET the Global skill serves the body read-only', async () => {
    const res = await globalSkills(server, '/openknowledge?includeContent=true');
    expect(res.status).toBe(200);
    const skill = (await res.json()) as { managed: boolean; files: Array<{ text: string }> };
    expect(skill.managed).toBe(true);
    expect(skill.files[0]?.text).toContain('Built-in.');
  });
});
