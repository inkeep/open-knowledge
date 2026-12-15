import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { HARNESS_BOOT_TIMEOUT_MS } from './harness-boot-timeout';
import { brainApiUrl, cliFetch, createTestServer, type TestServer } from './test-harness';

let server: TestServer;
let tmpHome: string;

interface Written {
  skill: { description: string | null; unservableReason: string | null };
  warnings: Array<{ code: string }>;
}

const put = (name: string, description: string) =>
  cliFetch(brainApiUrl(server.port, `skills/${name}`), {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ frontmatter: { name, description }, body: '# x' }),
  });
const moveToAgents = (name: string) =>
  cliFetch(brainApiUrl(server.port, `skills/${name}/move-to-agents`), { method: 'POST' });

beforeAll(async () => {
  tmpHome = mkdtempSync(join(tmpdir(), 'ok-install-emptydesc-home-'));
  server = await createTestServer({ configHomedirOverride: tmpHome });
}, HARNESS_BOOT_TIMEOUT_MS);
afterAll(async () => {
  await server.cleanup();
  rmSync(tmpHome, { recursive: true, force: true });
});

describe('a skill with an empty description (PRD-7596)', () => {
  test('is written and moved, and lists as unservable, instead of a hard error', async () => {
    const written = await put('nodesc', '');
    expect(written.status).toBe(201);
    const { skill } = (await written.json()) as Written;
    expect(skill.description).toBeNull();
    expect(skill.unservableReason).toBe('description_missing');
    const moved = await moveToAgents('nodesc');
    expect(moved.status).toBe(200);
    expect(((await moved.json()) as { path: string }).path).toBe('.agents/skills/nodesc/SKILL.md');
  });

  test('moving a skill already in .agents/skills is a clean no-op success', async () => {
    expect((await put('withdesc', 'A real description.')).status).toBe(201);
    const first = await moveToAgents('withdesc');
    expect(first.status).toBe(200);
    const again = await moveToAgents('withdesc');
    expect(again.status).toBe(200);
    const unchanged = await again.json();
    expect(unchanged).toMatchObject({ moved: false });
    expect(unchanged).not.toHaveProperty('warnings');
  });
});
