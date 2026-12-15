import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SkillsListSuccessSchema } from '@inkeep/openknowledge-core';
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'vitest';
import { HARNESS_BOOT_TIMEOUT_MS } from './harness-boot-timeout';
import {
  brainApiUrl,
  cliFetch,
  createTestServer,
  fetchSkillsList,
  type TestServer,
} from './test-harness';

let server: TestServer;
let tmpHome: string;

beforeAll(async () => {
  tmpHome = mkdtempSync(join(tmpdir(), 'ok-installable-home-'));
  mkdirSync(join(tmpHome, '.agents', 'skills'), { recursive: true });
  mkdirSync(join(tmpHome, '.claude', 'skills'), { recursive: true });
  mkdirSync(join(tmpHome, '.gemini'), { recursive: true });
  server = await createTestServer({ configHomedirOverride: tmpHome });
}, HARNESS_BOOT_TIMEOUT_MS);
afterAll(async () => {
  await server.cleanup();
  rmSync(tmpHome, { recursive: true, force: true });
});

afterEach(() => {
  for (const dir of ['.github', '.codex']) {
    rmSync(join(server.contentDir, dir), { recursive: true, force: true });
  }
});

const putBrainSkill = (name: string) =>
  cliFetch(brainApiUrl(server.port, `skills/${name}`), {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ frontmatter: { name, description: 'd.' }, body: '# x' }),
  });

describe('three-tier size on the skills list (PRD-7978)', () => {
  test('an in-place skill entry carries its server-computed three-tier cost', async () => {
    const name = 'sized-skill';
    expect((await putBrainSkill(name)).status).toBe(201);

    const res = await fetchSkillsList(server);
    const parsed = SkillsListSuccessSchema.safeParse(await res.json());
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;

    const entry = parsed.data.skills.find((s) => s.name === name);
    expect(entry?.size?.alwaysOn).toBeGreaterThan(0);
    expect(entry?.size?.onTrigger).toBeGreaterThan(0);
    expect(entry?.size?.onDemand).toBe(0);
  });
});
