import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import {
  brainApiUrl,
  cliFetch,
  createTestServer,
  HARNESS_BOOT_TIMEOUT_MS,
  pollUntil,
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
  srcRoot = mkdtempSync(join(tmpdir(), 'ok-rebulk-src-'));
  for (const name of ['one-skill', 'two-skill']) {
    writeSkillDir(join(srcRoot, 'bundle', name), name, `Does ${name} things`);
  }
}, HARNESS_BOOT_TIMEOUT_MS);
afterAll(() => {
  rmSync(srcRoot, { recursive: true, force: true });
});

interface ReimportBody {
  updated: boolean;
  source: string;
  warnings: unknown[];
}

describe('POST /v1/brains/local/skills/{name}/reimport', () => {
  let server: TestServer;
  beforeEach(async () => {
    server = await createTestServer();
  });
  afterEach(async () => {
    await server.cleanup();
  });

  const importSkill = (source: string, skill: string) =>
    cliFetch(brainApiUrl(server.port, 'skills/import'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ source, skill }),
    });

  const reimport = (name: string) =>
    cliFetch(brainApiUrl(server.port, `skills/${name}/reimport`), { method: 'POST' });

  async function importFixture(): Promise<void> {
    for (const name of ['one-skill', 'two-skill']) {
      const res = await importSkill(join(srcRoot, 'bundle'), name);
      expect(res.status, await res.clone().text()).toBe(201);
    }
  }

  test('answers 200 for each imported skill, both already current', async () => {
    await importFixture();

    for (const name of ['one-skill', 'two-skill']) {
      const res = await reimport(name);
      expect(res.status).toBe(200);
      expect(((await res.json()) as ReimportBody).updated).toBe(false);
    }
  });

  test('Update preserves the pack identity marker its install carried', async () => {
    const dir = join(srcRoot, 'pack-bundle', 'pack-skill');
    const fm = 'name: pack-skill\ndescription: Packed thing\nmetadata:\n  pack: documentation';
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), `---\n${fm}\n---\n\nBody v1.\n`);
    const imp = await importSkill(join(srcRoot, 'pack-bundle'), 'pack-skill');
    expect(imp.status, await imp.clone().text()).toBe(201);

    writeFileSync(join(dir, 'SKILL.md'), `---\n${fm}\n---\n\nBody v2.\n`);
    const res = await reimport('pack-skill');
    expect(res.status).toBe(200);
    expect(((await res.json()) as ReimportBody).updated).toBe(true);

    const agents = join(server.contentDir, '.agents', 'skills', 'pack-skill');
    const skillMd = join(
      existsSync(agents) ? agents : join(server.contentDir, '.claude', 'skills', 'pack-skill'),
      'SKILL.md',
    );
    await pollUntil(() => readFileSync(skillMd, 'utf-8').includes('Body v2.'));
    expect(readFileSync(skillMd, 'utf-8')).toContain('pack: documentation');
  });

  test('an unrecorded name answers 404 and leaves an imported skill reimportable', async () => {
    await importFixture();

    const missing = await reimport('never-imported');
    expect(missing.status).toBe(404);
    expect(((await missing.json()) as { code: string }).code).toBe('NOT_FOUND');

    expect((await reimport('one-skill')).status).toBe(200);
  });

  test('a source that has gone away fails only its own skills', async () => {
    await importFixture();
    rmSync(join(srcRoot, 'bundle'), { recursive: true, force: true });

    for (const name of ['one-skill', 'two-skill']) {
      const res = await reimport(name);
      expect(res.status, name).toBe(400);
      expect(((await res.json()) as { code: string }).code).toBe('BAD_REQUEST');
    }
    const listed = (await (await cliFetch(brainApiUrl(server.port, 'skills'))).json()) as {
      items: Array<{ name: string }>;
    };
    expect(listed.items.map((item) => item.name)).toEqual(
      expect.arrayContaining(['one-skill', 'two-skill']),
    );

    for (const name of ['one-skill', 'two-skill']) {
      writeSkillDir(join(srcRoot, 'bundle', name), name, `Does ${name} things`);
    }
  });

  test('a source that no longer holds the skill answers 404', async () => {
    const bundle = join(srcRoot, 'emptied-bundle');
    writeSkillDir(join(bundle, 'emptied-skill'), 'emptied-skill', 'Does emptied things');
    const imp = await importSkill(bundle, 'emptied-skill');
    expect(imp.status, await imp.clone().text()).toBe(201);
    rmSync(join(bundle, 'emptied-skill'), { recursive: true, force: true });

    const res = await reimport('emptied-skill');
    expect(res.status, await res.clone().text()).toBe(404);
  });
});
