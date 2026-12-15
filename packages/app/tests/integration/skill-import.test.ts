import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { EDITOR_USER_SKILL_ROOT } from '@inkeep/openknowledge-core';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import {
  brainApiUrl,
  cliFetch,
  createTestServer,
  globalSkills,
  HARNESS_BOOT_TIMEOUT_MS,
  pollUntil,
  recheckLocalFiles,
  type TestServer,
} from './test-harness.ts';

let srcRoot: string;

function writeSkillDir(dir: string, name: string, description: string, body = 'Body.'): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`,
  );
}

beforeAll(() => {
  srcRoot = mkdtempSync(join(tmpdir(), 'ok-import-src-'));
}, HARNESS_BOOT_TIMEOUT_MS);
afterAll(() => {
  rmSync(srcRoot, { recursive: true, force: true });
});

describe('POST /v1/brains/local/skills/import', () => {
  let server: TestServer;
  beforeEach(async () => {
    server = await createTestServer();
    mkdirSync(join(server.contentDir, '.claude'), { recursive: true });
  });
  afterEach(async () => {
    await server.cleanup();
  });

  const importSkill = (payload: Record<string, unknown>) =>
    cliFetch(brainApiUrl(server.port, 'skills/import'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  const duplicate = (name: string, toName: string) =>
    cliFetch(brainApiUrl(server.port, `skills/${name}/duplicate`), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ toName }),
    });

  test('a brain import with no agent folder lands in .agents/skills and creates no other agent folder', async () => {
    rmSync(join(server.contentDir, '.claude'), { recursive: true, force: true });
    rmSync(join(server.contentDir, '.agents'), { recursive: true, force: true });
    const dir = join(srcRoot, 'project-no-host');
    writeSkillDir(dir, 'project-no-host', 'No implicit host');

    const res = await importSkill({ source: dir });
    const body = (await res.json()) as { skill?: { path?: string } };

    expect({ status: res.status, path: body.skill?.path }).toEqual({
      status: 201,
      path: '.agents/skills/project-no-host/SKILL.md',
    });
    await pollUntil(() =>
      existsSync(join(server.contentDir, '.agents', 'skills', 'project-no-host', 'SKILL.md')),
    );
    expect(existsSync(join(server.contentDir, '.claude'))).toBe(false);
  });

  test('a project with only .claude imports a local skill-dir into .agents/skills + records provenance; scripts not executed', async () => {
    const dir = join(srcRoot, 'single');
    writeSkillDir(dir, 'cool-skill', 'Does cool things', '# Cool\n');
    const marker = join(srcRoot, 'PWNED');
    mkdirSync(join(dir, 'scripts'), { recursive: true });
    writeFileSync(join(dir, 'scripts', 'run.sh'), `#!/bin/sh\ntouch '${marker}'\n`);
    mkdirSync(join(dir, 'references'), { recursive: true });
    writeFileSync(join(dir, 'references', 'api.md'), '# API\n');

    const res = await importSkill({ source: dir });
    expect(res.status).toBe(201);
    const out = (await res.json()) as {
      skill: { name: string; origin: { source: string } | null };
      outcome: string;
    };
    expect(out.skill.name).toBe('cool-skill');
    expect(out.outcome).toBe('created');
    expect(out.skill.origin?.source).toBe(dir);

    const skillMd = resolve(server.contentDir, '.agents', 'skills', 'cool-skill', 'SKILL.md');
    await pollUntil(() => existsSync(skillMd));
    expect(readFileSync(skillMd, 'utf-8')).toContain('name: cool-skill');
    expect(
      existsSync(
        resolve(server.contentDir, '.agents', 'skills', 'cool-skill', 'scripts', 'run.sh'),
      ),
    ).toBe(true);
    expect(existsSync(marker)).toBe(false);

    const records = await server.readSkillImports();
    expect(records['cool-skill']?.contentHash).toMatch(/^[0-9a-f]{64}$/);
    expect(records['cool-skill']?.source).toBe(dir);
  });

  test('identical re-import is a no-op (contentHash dedupe)', async () => {
    const dir = join(srcRoot, 'dup');
    writeSkillDir(dir, 'dup-skill', 'd');
    expect((await importSkill({ source: dir })).status).toBe(201);
    const second = (await importSkill({ source: dir }).then((r) => r.json())) as {
      outcome: string;
      skill: { name: string };
    };
    expect(second.outcome).toBe('unchanged');
    expect(second.skill.name).toBe('dup-skill');
  });

  test('duplicate copies the complete bundle, including binary files', async () => {
    const dir = join(srcRoot, 'duplicate-source');
    writeSkillDir(dir, 'duplicate-source', 'source', '# Original\n');
    mkdirSync(join(dir, 'assets'), { recursive: true });
    const binary = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]);
    writeFileSync(join(dir, 'assets', 'logo.png'), binary);
    expect((await importSkill({ source: dir })).status).toBe(201);
    const sourceHome = existsSync(join(server.contentDir, '.agents')) ? '.agents' : '.claude';
    const installedSourceDir = resolve(server.contentDir, sourceHome, 'skills', 'duplicate-source');
    writeFileSync(
      join(installedSourceDir, 'SKILL.md'),
      [
        '---',
        '# keep this comment',
        'name: duplicate-source',
        'description: source',
        'tags: [audit, reusable]',
        'metadata:',
        '  owner: platform',
        '---',
        '# Original',
        '',
      ].join('\n'),
    );

    await recheckLocalFiles(server);
    const duplicated = await duplicate('duplicate-source', 'duplicate-source-copy');
    expect(duplicated.status).toBe(201);
    expect(await duplicated.json()).toMatchObject({ skill: { name: 'duplicate-source-copy' } });

    const copiedDir = resolve(server.contentDir, sourceHome, 'skills', 'duplicate-source-copy');
    await pollUntil(
      () =>
        existsSync(join(copiedDir, 'assets', 'logo.png')) &&
        existsSync(join(copiedDir, 'SKILL.md')),
    );
    expect(readFileSync(join(copiedDir, 'assets', 'logo.png')).equals(binary)).toBe(true);
    const copiedSkillMd = readFileSync(join(copiedDir, 'SKILL.md'), 'utf-8');
    expect(copiedSkillMd).toContain('name: duplicate-source-copy');
    expect(copiedSkillMd).toContain('# keep this comment');
    expect(copiedSkillMd).toMatch(/tags: \[\s*audit,\s*reusable\s*\]/);
    expect(copiedSkillMd).toContain('owner: platform');

    const conflict = await duplicate('duplicate-source', 'duplicate-source-copy');
    expect(conflict.status).toBe(409);

    const missing = await duplicate('does-not-exist', 'does-not-exist-copy');
    expect(missing.status).toBe(404);
  });

  test('an unparseable source frontmatter fails the duplicate with the parse reason', async () => {
    const dir = join(srcRoot, 'dup-bad-fm');
    writeSkillDir(dir, 'dup-bad-fm', 'source');
    expect((await importSkill({ source: dir })).status).toBe(201);
    const home = existsSync(join(server.contentDir, '.agents')) ? '.agents' : '.claude';
    const sourceDir = resolve(server.contentDir, home, 'skills', 'dup-bad-fm');
    const copyDir = resolve(server.contentDir, home, 'skills', 'dup-bad-fm-copy');
    writeFileSync(join(sourceDir, 'SKILL.md'), '---\nname: [unclosed\n---\n\nBody.\n');
    await recheckLocalFiles(server);

    const response = await duplicate('dup-bad-fm', 'dup-bad-fm-copy');
    const result = (await response.json()) as { code?: string; message?: string };

    expect(response.status).toBe(400);
    expect(result.code).toBe('BAD_REQUEST');
    expect(result.message).toMatch(
      /^The frontmatter of dup-bad-fm could not be read, so no copy was written\. Duplicate failed \(parse_failed \(frontmatter region unparseable: .+\)\)\. The source "project:dup-bad-fm" was not touched\.$/,
    );
    expect(existsSync(copyDir)).toBe(false);
  });

  test('name collision with different content is refused, names the taken name and writes nothing', async () => {
    const a = join(srcRoot, 'collide-a');
    const b = join(srcRoot, 'collide-b');
    writeSkillDir(a, 'twin', 'first', 'Original.');
    writeSkillDir(b, 'twin', 'second', 'Different body.');
    expect((await importSkill({ source: a })).status).toBe(201);
    const landed = join(server.contentDir, '.agents', 'skills', 'twin', 'SKILL.md');
    await pollUntil(() => existsSync(landed), 15_000);
    const original = readFileSync(landed, 'utf8');

    const refused = await importSkill({ source: b });

    expect({ status: refused.status, body: await refused.json() }).toMatchObject({
      status: 409,
      body: { code: 'DOC_ALREADY_EXISTS', message: expect.stringContaining('twin') },
    });
    expect(readFileSync(landed, 'utf8')).toBe(original);
    expect(readdirSync(join(server.contentDir, '.agents', 'skills'))).not.toContain(
      'twin-imported',
    );
  });

  test('multi-skill source requires --skill and imports the chosen one', async () => {
    const repo = join(srcRoot, 'multi');
    writeSkillDir(join(repo, 'skills', 'alpha'), 'alpha', 'a');
    writeSkillDir(join(repo, 'skills', 'beta'), 'beta', 'b');

    const ambiguous = await importSkill({ source: repo });
    expect(ambiguous.status).toBe(400);

    const picked = (await importSkill({ source: repo, skill: 'beta' }).then((r) => r.json())) as {
      skill: { name: string };
    };
    expect(picked.skill.name).toBe('beta');
  });

  test('picks a skill by frontmatter name when it differs from the folder', async () => {
    const repo = join(srcRoot, 'fm-name');
    writeSkillDir(join(repo, 'skills', 'react-native-skills'), 'vercel-react-native-skills', 'rn');
    writeSkillDir(join(repo, 'skills', 'other'), 'other', 'o');

    const picked = (await importSkill({
      source: repo,
      skill: 'vercel-react-native-skills',
    }).then((r) => r.json())) as { skill: { name: string } };
    expect(picked.skill.name).toBe('vercel-react-native-skills');
  });

  test('rejects a request with no source', async () => {
    expect((await importSkill({})).status).toBe(400);
  });
});

describe('POST /v1/local/device/skills/import', () => {
  let server: TestServer;
  let homeDir: string;

  beforeEach(async () => {
    homeDir = mkdtempSync(join(tmpdir(), 'ok-global-import-home-'));
    mkdirSync(join(homeDir, '.claude'), { recursive: true });
    server = await createTestServer({ configHomedirOverride: homeDir });
  });

  afterEach(async () => {
    await server.cleanup();
    rmSync(homeDir, { recursive: true, force: true });
  });

  test('a global import with no agent folder lands in ~/.agents/skills and creates no other agent folder', async () => {
    for (const root of Object.values(EDITOR_USER_SKILL_ROOT)) {
      const hostRoot = root?.split('/')[0];
      if (hostRoot !== undefined) rmSync(join(homeDir, hostRoot), { recursive: true, force: true });
    }
    rmSync(join(homeDir, '.agents'), { recursive: true, force: true });

    const res = await globalSkills(server, '/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        source: 'upload:global-copy',
        skill: 'global-copy',
        files: [
          {
            path: 'SKILL.md',
            text: '---\nname: global-copy\ndescription: Global plugin copy\n---\n\nBody.\n',
          },
        ],
      }),
    });
    const body = (await res.json()) as { skill?: { name?: string } };

    expect({
      status: res.status,
      claudeRootExists: existsSync(join(homeDir, '.claude')),
      landed: existsSync(join(homeDir, '.agents', 'skills', String(body.skill?.name), 'SKILL.md')),
    }).toEqual({ status: 201, claudeRootExists: false, landed: true });
  });
});

describe('skills.reimport', () => {
  let server: TestServer;
  beforeEach(async () => {
    server = await createTestServer();
    mkdirSync(join(server.contentDir, '.claude'), { recursive: true });
  });
  afterEach(async () => {
    await server.cleanup();
  });

  const _base = () => `http://127.0.0.1:${server.port}`;
  const importSkill = (payload: Record<string, unknown>) =>
    cliFetch(brainApiUrl(server.port, 'skills/import'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  const reimport = ({ name }: { name: string }) =>
    cliFetch(brainApiUrl(server.port, `skills/${name}/reimport`), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
  const importedSkillDir = (name: string) => {
    const agents = resolve(server.contentDir, '.agents', 'skills', name);
    return existsSync(agents) ? agents : resolve(server.contentDir, '.claude', 'skills', name);
  };

  test('reimport overwrites in place when the source changed, no-ops when unchanged', async () => {
    const dir = join(srcRoot, 'reimport-src');
    writeSkillDir(dir, 'evolving', 'v1', '# One\n');
    expect((await importSkill({ source: dir })).status).toBe(201);

    const same = (await reimport({ name: 'evolving' }).then((r) => r.json())) as {
      updated: boolean;
    };
    expect(same.updated).toBe(false);

    writeSkillDir(dir, 'evolving', 'v2', '# Two\n');
    const changed = (await reimport({ name: 'evolving' }).then((r) => r.json())) as {
      updated: boolean;
    };
    expect(changed.updated).toBe(true);

    const skillMd = join(importedSkillDir('evolving'), 'SKILL.md');
    await pollUntil(() => readFileSync(skillMd, 'utf-8').includes('# Two'));
    expect(readFileSync(skillMd, 'utf-8')).toContain('description: v2');
  });

  test('reimport prunes bundle files removed upstream before advancing the lock', async () => {
    const dir = join(srcRoot, 'reimport-prune-src');
    writeSkillDir(dir, 'shrinking', 'v1', '# One\n');
    mkdirSync(join(dir, 'references'), { recursive: true });
    mkdirSync(join(dir, 'assets'), { recursive: true });
    writeFileSync(join(dir, 'references', 'keep.md'), '# Keep\n');
    writeFileSync(join(dir, 'references', 'removed.md'), '# Remove\n');
    writeFileSync(join(dir, 'assets', 'removed.bin'), Buffer.from([0x00, 0xff]));
    expect((await importSkill({ source: dir })).status).toBe(201);

    const skillRoot = importedSkillDir('shrinking');
    expect(existsSync(join(skillRoot, 'references', 'removed.md'))).toBe(true);
    expect(existsSync(join(skillRoot, 'assets', 'removed.bin'))).toBe(true);

    rmSync(join(dir, 'references', 'removed.md'));
    rmSync(join(dir, 'assets', 'removed.bin'));
    writeSkillDir(dir, 'shrinking', 'v2', '# Two\n');
    const updated = (await reimport({ name: 'shrinking' }).then((r) => r.json())) as {
      updated: boolean;
    };
    expect(updated.updated).toBe(true);
    await pollUntil(
      () =>
        !existsSync(join(skillRoot, 'references', 'removed.md')) &&
        !existsSync(join(skillRoot, 'assets', 'removed.bin')),
    );
    expect(existsSync(join(skillRoot, 'references', 'keep.md'))).toBe(true);

    const second = (await reimport({ name: 'shrinking' }).then((r) => r.json())) as {
      updated: boolean;
    };
    expect(second.updated).toBe(false);

    await server.changeSkillImports((records) => {
      const recorded = records.shrinking;
      if (recorded === undefined) throw new Error('shrinking has no import record');
      const { files: _files, ...withoutFiles } = recorded;
      return { ...records, shrinking: withoutFiles };
    });
    writeFileSync(join(skillRoot, 'references', 'user-notes.md'), '# Local notes\n');
    await recheckLocalFiles(server);
    writeSkillDir(dir, 'shrinking', 'v3', '# Three\n');

    const legacyUpdated = (await reimport({ name: 'shrinking' }).then((r) => r.json())) as {
      updated: boolean;
    };
    expect(legacyUpdated.updated).toBe(true);
    await pollUntil(() => readFileSync(join(skillRoot, 'SKILL.md'), 'utf-8').includes('# Three'));
    expect(readFileSync(join(skillRoot, 'references', 'user-notes.md'), 'utf-8')).toBe(
      '# Local notes\n',
    );
  });

  test('reimport of a non-imported (authored) skill is rejected', async () => {
    expect((await reimport({ name: 'never-imported' })).status).toBeGreaterThanOrEqual(400);
  });
});
