import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { HARNESS_BOOT_TIMEOUT_MS } from './harness-boot-timeout';
import {
  brainApiUrl,
  cliFetch,
  createTestClient,
  createTestServer,
  fetchSkillsList,
  type TestServer,
} from './test-harness';

let server: TestServer;
let tmpHome: string;
const base = () => `http://127.0.0.1:${server.port}`;

beforeAll(async () => {
  tmpHome = mkdtempSync(join(tmpdir(), 'ok-scope-roundtrip-home-'));
  mkdirSync(join(tmpHome, '.claude', 'skills'), { recursive: true });
  server = await createTestServer({ configHomedirOverride: tmpHome });
}, HARNESS_BOOT_TIMEOUT_MS);
afterAll(async () => {
  await server.cleanup();
  rmSync(tmpHome, { recursive: true, force: true });
});

describe('scope-move round-trip keeps the skill openable', () => {
  test('brain -> global -> brain: listed, readable, and doc servable at every hop', async () => {
    const name = 'roundtrip-skill';
    const marker = 'Roundtrip body marker';
    const put = await cliFetch(brainApiUrl(server.port, `skills/${name}`), {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        frontmatter: { name, description: 'Round-trip coverage.' },
        body: `# ${marker}\n`,
      }),
    });
    expect(put.status).toBe(201);
    const createdPath = ((await put.json()) as { skill: { path: string } }).skill.path;
    const brainDocName = createdPath.replace(/\.md$/, '');

    const move = async (fromScope: string, toScope: string) => {
      const res = await cliFetch(`${base()}/v1/local/skills/move-scope`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, fromScope, toScope }),
      });
      expect(res.status, await res.clone().text()).toBe(200);
    };

    await move('brain', 'global');
    const listedGlobal = (await (await fetchSkillsList(server)).json()) as {
      skills: Array<{ name: string; scope: string }>;
    };
    expect(listedGlobal.skills.some((s) => s.name === name && s.scope === 'global')).toBe(true);
    expect(listedGlobal.skills.some((s) => s.name === name && s.scope === 'project')).toBe(false);

    await move('global', 'brain');
    const listedBack = (await (await fetchSkillsList(server)).json()) as {
      skills: Array<{ name: string; scope: string; path: string }>;
    };
    const backEntry = listedBack.skills.find((s) => s.name === name && s.scope === 'project');
    expect(backEntry).toBeDefined();
    expect(listedBack.skills.some((s) => s.name === name && s.scope === 'global')).toBe(false);

    const detail = await cliFetch(brainApiUrl(server.port, `skills/${name}`));
    expect(detail.status).toBe(200);

    expect(existsSync(join(server.contentDir, backEntry?.path ?? ''))).toBe(true);

    const backDocName = (backEntry?.path ?? '').replace(/\.md$/, '');
    expect(backDocName).toBe(brainDocName);
    const client = await createTestClient(server.port, backDocName);
    try {
      await expect
        .poll(() => client.ytext.toString(), { timeout: 15_000, interval: 250 })
        .toContain(marker);
    } finally {
      await client.cleanup();
    }
  }, 60_000);
});
