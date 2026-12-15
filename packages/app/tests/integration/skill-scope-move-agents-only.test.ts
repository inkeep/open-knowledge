import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { HARNESS_BOOT_TIMEOUT_MS } from './harness-boot-timeout';
import { cliFetch, createTestServer, recheckLocalFiles, type TestServer } from './test-harness';

let server: TestServer;
let tmpHome: string;
const base = () => `http://127.0.0.1:${server.port}`;

const EDITOR_DIRS = ['.claude', '.cursor', '.codex'] as const;

const SKILL_MD = (name: string) =>
  `---\nname: ${name}\ndescription: Use when logging a trip.\n---\n\n## When\n\nLogging a trip.\n`;

beforeAll(async () => {
  tmpHome = mkdtempSync(join(tmpdir(), 'ok-scope-move-hosts-home-'));
  mkdirSync(join(tmpHome, '.claude', 'skills'), { recursive: true });
  server = await createTestServer({ configHomedirOverride: tmpHome });
}, HARNESS_BOOT_TIMEOUT_MS);
afterAll(async () => {
  await server.cleanup();
  rmSync(tmpHome, { recursive: true, force: true });
});

describe('a scope move to Global lands only in ~/.agents/skills', () => {
  test('a skill held by several editors moves into ~/.agents/skills, copies into none of them, and reports each one it left', async () => {
    const name = 'trip-logger';
    for (const editor of EDITOR_DIRS) {
      const dir = join(server.contentDir, editor, 'skills', name);
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'SKILL.md'), SKILL_MD(name));
    }
    await recheckLocalFiles(server);

    const res = await cliFetch(`${base()}/v1/local/skills/move-scope`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, fromScope: 'brain', toScope: 'global' }),
    });

    expect(res.status).toBe(200);
    expect(((await res.json()) as { droppedLocations: string[] }).droppedLocations).toEqual([
      'claude',
      'codex',
      'cursor',
    ]);
    expect(existsSync(join(tmpHome, '.agents', 'skills', name, 'SKILL.md'))).toBe(true);
    expect(readdirSync(join(tmpHome, '.claude', 'skills'))).not.toContain(name);
    for (const editor of EDITOR_DIRS) {
      expect(existsSync(join(tmpHome, editor, 'skills', name))).toBe(false);
      expect(existsSync(join(server.contentDir, editor, 'skills', name))).toBe(false);
    }
  });
});
