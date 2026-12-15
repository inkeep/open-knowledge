import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import {
  cliFetch,
  createTestServer,
  HARNESS_BOOT_TIMEOUT_MS,
  pollUntil,
  type TestServer,
} from './test-harness.ts';

function writeSkillDir(dir: string, name: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: Use when testing the import landing.\n---\n\n# ${name}\n`,
  );
}

describe('a brain import in a folder that configures agents writes only .agents/skills', () => {
  let server: TestServer;
  let srcRoot: string;

  beforeEach(async () => {
    srcRoot = mkdtempSync(join(tmpdir(), 'ok-import-fan-out-src-'));
    server = await createTestServer();
    writeFileSync(join(server.contentDir, '.mcp.json'), '{}\n');
    mkdirSync(join(server.contentDir, '.cursor'), { recursive: true });
    writeFileSync(join(server.contentDir, '.cursor', 'mcp.json'), '{}\n');
  }, HARNESS_BOOT_TIMEOUT_MS);
  afterEach(async () => {
    await server.cleanup();
    rmSync(srcRoot, { recursive: true, force: true });
  });

  const importSkill = (payload: Record<string, unknown>) =>
    cliFetch(`${server.baseUrl}/v1/brains/local/skills/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });

  test('an import links and copies into no agent folder', async () => {
    const name = 'landed-import';
    const dir = join(srcRoot, name);
    writeSkillDir(dir, name);
    const before = readdirSync(server.contentDir);

    const res = await importSkill({ source: dir });

    expect(res.status).toBe(201);
    const landed = join(server.contentDir, '.agents', 'skills', name, 'SKILL.md');
    await pollUntil(() => existsSync(landed), 15_000);
    const list = (await cliFetch(`${server.baseUrl}/v1/brains/local/skills`).then((r) =>
      r.json(),
    )) as { items: { name: string; hosts: string[] }[] };
    expect({
      hosts: list.items.find((skill) => skill.name === name)?.hosts,
      claude: existsSync(join(server.contentDir, '.claude', 'skills', name)),
      cursor: readdirSync(join(server.contentDir, '.cursor')),
      added: readdirSync(server.contentDir)
        .filter((entry) => !before.includes(entry))
        .sort(),
    }).toEqual({ hosts: ['agents'], claude: false, cursor: ['mcp.json'], added: ['.agents'] });
  });
});
