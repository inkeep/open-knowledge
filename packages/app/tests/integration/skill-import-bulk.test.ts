import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import { runningAsRoot } from '../../../../test-support/capabilities.test-helper.ts';
import {
  brainApiUrl,
  cliFetch,
  createTestServer,
  HARNESS_BOOT_TIMEOUT_MS,
  type TestServer,
} from './test-harness.ts';

let srcRoot: string;

function writeSkillDir(dir: string, name: string, description: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: ${description}\n---\n\nBody of ${name}.\n`,
  );
}

beforeAll(() => {
  srcRoot = mkdtempSync(join(tmpdir(), 'ok-bulk-src-'));
  for (const name of ['alpha-skill', 'beta-skill', 'gamma-skill']) {
    writeSkillDir(join(srcRoot, 'bundle', name), name, `Does ${name} things`);
  }
  mkdirSync(join(srcRoot, 'bundle', 'note-taking'), { recursive: true });
  writeFileSync(
    join(srcRoot, 'bundle', 'note-taking', 'SKILL.md'),
    '---\nname: note-taking\ndescription: Plain notes.\nmetadata:\n  pack: "plain-notes"\n  author: "Inkeep"\n---\n\nBody.\n',
  );
}, HARNESS_BOOT_TIMEOUT_MS);
afterAll(() => {
  rmSync(srcRoot, { recursive: true, force: true });
});

const importSkill = (server: TestServer, skill: string) =>
  cliFetch(brainApiUrl(server.port, 'skills/import'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ source: join(srcRoot, 'bundle'), skill }),
  });

describe('POST /v1/brains/local/skills/import, one request per skill', () => {
  test('an imported pack keeps the upstream SKILL.md as its author wrote it', async () => {
    const server = await createTestServer();
    try {
      const res = await importSkill(server, 'note-taking');
      expect(res.status).toBe(201);

      const written = join(server.contentDir, '.agents', 'skills', 'note-taking', 'SKILL.md');
      expect(readFileSync(written, 'utf-8')).toBe(
        readFileSync(join(srcRoot, 'bundle', 'note-taking', 'SKILL.md'), 'utf-8'),
      );
    } finally {
      await server.cleanup();
    }
  });

  let server: TestServer;
  beforeEach(async () => {
    server = await createTestServer();
  });
  afterEach(async () => {
    await server.cleanup();
  });

  async function listedNames(): Promise<string[]> {
    const res = await cliFetch(brainApiUrl(server.port, 'skills'));
    const body = (await res.json()) as { items: Array<{ name: string }> };
    return body.items.map((s) => s.name);
  }

  test('imports exactly the selected skills and leaves the rest alone', async () => {
    for (const name of ['alpha-skill', 'gamma-skill']) {
      const res = await importSkill(server, name);
      expect(res.status).toBe(201);
      expect(((await res.json()) as { outcome: string }).outcome).toBe('created');
    }
    const names = await listedNames();
    expect(names).toContain('alpha-skill');
    expect(names).toContain('gamma-skill');
    expect(names).not.toContain('beta-skill');
  });

  test('a name absent from the source is refused and does not stop the other imports', async () => {
    expect((await importSkill(server, 'alpha-skill')).status).toBe(201);
    const missing = await importSkill(server, 'nope-skill');
    expect(missing.status).toBe(404);
    expect(await listedNames()).toContain('alpha-skill');
    expect(await listedNames()).not.toContain('nope-skill');
  });

  test('an unreadable bundle is refused and does not stop the other imports', async (ctx) => {
    ctx.skip(runningAsRoot, 'root bypasses the chmod refusal this test induces');
    const locked = join(srcRoot, 'bundle', 'locked-skill');
    writeSkillDir(locked, 'locked-skill', 'Cannot be read');
    chmodSync(locked, 0o000);
    const readable = (() => {
      try {
        readdirSync(locked);
        return true;
      } catch {
        return false;
      }
    })();
    try {
      if (readable) return;
      expect((await importSkill(server, 'alpha-skill')).status).toBe(201);
      const refused = await importSkill(server, 'locked-skill');
      expect(refused.ok).toBe(false);
      const names = await listedNames();
      expect(names).toContain('alpha-skill');
      expect(names).not.toContain('locked-skill');
    } finally {
      chmodSync(locked, 0o755);
      rmSync(locked, { recursive: true, force: true });
    }
  });

  test('re-importing the same skill is a content-hash no-op', async () => {
    expect((await importSkill(server, 'beta-skill')).status).toBe(201);
    const second = await importSkill(server, 'beta-skill');
    expect(second.status).toBe(200);
    expect(((await second.json()) as { outcome: string }).outcome).toBe('unchanged');
  });
});
