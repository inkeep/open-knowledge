import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { SkillsListSuccessSchema } from '@inkeep/openknowledge-core';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { HARNESS_BOOT_TIMEOUT_MS } from '../harness-boot-timeout';
import {
  agentWriteMdRequest,
  brainApiUrl,
  cliFetch,
  createTestServer,
  fetchBacklinks,
  fetchSkillsList,
  globalSkills,
  pollUntil,
  type TestServer,
} from '../test-harness';

let server: TestServer;
let tmpHome: string;
const base = () => `http://127.0.0.1:${server.port}`;
const skillsRootIn = (b: string) =>
  existsSync(join(b, '.agents')) ? join(b, '.agents', 'skills') : join(b, '.claude', 'skills');
const skillsRootRelIn = (b: string) =>
  existsSync(join(b, '.agents')) ? '.agents/skills' : '.claude/skills';
const NAME = 'trip-log';

const putSkill = (scope: 'global' | 'project', name = NAME) =>
  scope === 'global'
    ? globalSkills(server, `/${name}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          body: '## When\n\nLogging a trip.',
          frontmatter: { name, description: 'Use when logging a trip.' },
        }),
      })
    : cliFetch(brainApiUrl(server.port, `skills/${name}`), {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          body: '## When\n\nLogging a trip.',
          frontmatter: { name, description: 'Use when logging a trip.' },
        }),
      });

const delSkill = (scope: 'global' | 'project', name = NAME) =>
  scope === 'global'
    ? globalSkills(server, `/${name}`, { method: 'DELETE' })
    : cliFetch(brainApiUrl(server.port, `skills/${name}`), { method: 'DELETE' });

async function move(from: 'global' | 'brain', to: 'global' | 'brain') {
  expect((await putSkill(to)).status).toBe(201);
  expect((await delSkill(from)).status).toBe(200);
}

const putSkillFile = (scope: 'global' | 'project', name: string, path: string, content: string) =>
  scope === 'global'
    ? globalSkills(server, `/${name}/files?path=${encodeURIComponent(path)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: content }),
      })
    : cliFetch(brainApiUrl(server.port, 'documents'), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: `.agents/skills/${name}/${path}`, content }),
      });

async function bundleFilePaths(name: string): Promise<string[]> {
  const res = await globalSkills(server, `/${name}`);
  const detail = (await res.json().catch(() => null)) as { filePaths?: string[] } | null;
  return detail?.filePaths ?? [];
}

async function moveFullBundle(from: 'global', to: 'project', name: string) {
  expect((await putSkill(to, name)).status).toBe(201);
  for (const path of await bundleFilePaths(name)) {
    const read = await globalSkills(server, `/${name}/files?path=${encodeURIComponent(path)}`);
    expect(read.ok).toBe(true);
    const { text } = (await read.json()) as { text: string };
    expect((await putSkillFile(to, name, path, text)).ok).toBe(true);
  }
  expect((await delSkill(from, name)).status).toBe(200);
}

async function backlinkSources(targetPath: string): Promise<string[]> {
  const res = await fetchBacklinks(server.port, targetPath);
  const data = (await res.json()) as { items?: Array<{ path: string }> };
  return Array.isArray(data.items) ? data.items.map((b) => b.path) : [];
}

async function scopeOf(name: string): Promise<string | undefined> {
  const res = await fetchSkillsList(server);
  const parsed = SkillsListSuccessSchema.safeParse(await res.json());
  expect(parsed.success).toBe(true);
  return parsed.success ? parsed.data.skills.find((s) => s.name === name)?.scope : undefined;
}

beforeAll(async () => {
  tmpHome = mkdtempSync(join(tmpdir(), 'ok-scope-move-home-'));
  mkdirSync(join(tmpHome, '.claude', 'skills'), { recursive: true });
  server = await createTestServer({ configHomedirOverride: tmpHome });
}, HARNESS_BOOT_TIMEOUT_MS);
afterAll(async () => {
  await server.cleanup();
  rmSync(tmpHome, { recursive: true, force: true });
});

describe('E1: cross-scope move / global re-create', () => {
  test('re-create a global skill after deleting it (no brain involved)', async () => {
    const N = 'recreate-probe';
    expect((await putSkill('global', N)).status).toBe(201);
    expect(existsSync(join(skillsRootIn(tmpHome), N, 'SKILL.md'))).toBe(true);
    expect((await delSkill('global', N)).status).toBe(200);
    expect(existsSync(join(skillsRootIn(tmpHome), N, 'SKILL.md'))).toBe(false);
    expect((await putSkill('global', N)).status).toBe(201);
    expect(existsSync(join(skillsRootIn(tmpHome), N, 'SKILL.md'))).toBe(true);
  });

  test('global → brain → global: list shows it under global at each step', async () => {
    expect((await putSkill('global')).status).toBe(201);
    expect(await scopeOf(NAME)).toBe('global');
    await move('global', 'brain');
    expect(await scopeOf(NAME)).toBe('project');
    await move('brain', 'global');
    expect(await scopeOf(NAME)).toBe('global');
  });

  test('a cross-scope move carries references + scripts; the brain .md ref rejoins the graph', async () => {
    const N = 'bundle-move-probe';
    expect((await putSkill('global', N)).status).toBe(201);
    expect(
      (await putSkillFile('global', N, 'references/notes.md', '# Notes\n\nSee [[xs-target]].\n'))
        .status,
    ).toBe(201);
    const script = '#!/usr/bin/env bash\necho hi\n';
    expect((await putSkillFile('global', N, 'scripts/run.sh', script)).status).toBe(201);

    await moveFullBundle('global', 'project', N);

    const projRef = join(skillsRootIn(server.contentDir), N, 'references', 'notes.md');
    const projScript = join(skillsRootIn(server.contentDir), N, 'scripts', 'run.sh');
    expect(existsSync(projRef)).toBe(true);
    expect(existsSync(projScript)).toBe(true);
    expect(readFileSync(projScript, 'utf-8')).toBe(script);
    expect(existsSync(join(skillsRootIn(tmpHome), N))).toBe(false);
    expect(await scopeOf(N)).toBe('project');

    const target = await agentWriteMdRequest(base(), {
      docName: 'xs-target.md',
      markdown: '# T\n',
      position: 'replace',
    });
    expect(target.ok).toBe(true);
    await pollUntil(async () =>
      (await backlinkSources('xs-target.md')).includes(
        `${skillsRootRelIn(server.contentDir)}/${N}/references/notes.md`,
      ),
    );
  }, 20000);
});

const moveScope = (name: string, fromScope: 'global' | 'brain', toScope: 'global' | 'brain') =>
  cliFetch(`${base()}/v1/local/skills/move-scope`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, fromScope, toScope }),
  });

const readSkillMd = async (name: string): Promise<string> => {
  const res = await globalSkills(server, `/${name}/files?path=SKILL.md`);
  expect(res.status).toBe(200);
  return ((await res.json()) as { text: string }).text;
};

describe('E2: atomic skills.moveScope', () => {
  test('global → brain → global keeps SKILL.md body byte-identical (no doubling)', async () => {
    const N = 'atomic-trip';
    expect((await putSkill('global', N)).status).toBe(201);
    const before = await readSkillMd(N);

    expect((await moveScope(N, 'global', 'brain')).status).toBe(200);
    expect(await scopeOf(N)).toBe('project');
    expect((await moveScope(N, 'brain', 'global')).status).toBe(200);
    expect(await scopeOf(N)).toBe('global');

    expect(await readSkillMd(N)).toBe(before);
    const md = readFileSync(join(skillsRootIn(tmpHome), N, 'SKILL.md'), 'utf-8');
    expect(md.match(/^---$/gm)?.length).toBe(2);
  });

  test('carries a raw binary bundle file (the text-only copy silently dropped it)', async () => {
    const N = 'atomic-binary';
    expect((await putSkill('global', N)).status).toBe(201);
    const bin = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0xff, 0xfe]);
    const srcAsset = join(skillsRootIn(tmpHome), N, 'references', 'logo.png');
    mkdirSync(dirname(srcAsset), { recursive: true });
    writeFileSync(srcAsset, bin);

    expect((await moveScope(N, 'global', 'brain')).status).toBe(200);

    const destAsset = join(skillsRootIn(server.contentDir), N, 'references', 'logo.png');
    expect(existsSync(destAsset)).toBe(true);
    expect(readFileSync(destAsset).equals(bin)).toBe(true);
    expect(existsSync(join(skillsRootIn(tmpHome), N))).toBe(false);
  });

  test('transfers imported provenance across scopes and places no editor copy', async () => {
    const N = 'atomic-provenance';
    expect((await putSkill('global', N)).status).toBe(201);

    const globalLockPath = join(tmpHome, '.openknowledge', 'skills-lock.json');
    mkdirSync(dirname(globalLockPath), { recursive: true });
    writeFileSync(
      globalLockPath,
      `${JSON.stringify(
        {
          schema: 1,
          skills: {
            [N]: {
              source: 'https://github.com/acme/skills',
              contentHash: 'upstream-hash',
              localHash: 'pre-move-local-hash',
              importedAt: '2026-07-29T12:00:00.000Z',
            },
          },
        },
        null,
        2,
      )}\n`,
    );
    for (const editor of ['.claude', '.cursor'])
      cpSync(join(skillsRootIn(tmpHome), N), join(tmpHome, editor, 'skills', N), {
        recursive: true,
      });
    const seeded = (await (await globalSkills(server, `/${N}`)).json()) as { hosts: string[] };
    expect(seeded.hosts).toEqual(['agents', 'claude', 'cursor']);

    expect((await moveScope(N, 'global', 'brain')).status).toBe(200);

    const globalLock = JSON.parse(readFileSync(globalLockPath, 'utf-8')) as {
      skills: Record<string, unknown>;
    };
    const brainRecords = await server.readSkillImports();
    expect(globalLock.skills[N]).toBeUndefined();
    expect(brainRecords[N]?.source).toBe('https://github.com/acme/skills');
    expect(brainRecords[N]?.localHash).not.toBe('pre-move-local-hash');
    expect(existsSync(join(server.contentDir, '.agents', 'skills', N, 'SKILL.md'))).toBe(true);
    for (const editor of ['.claude', '.cursor'])
      expect(existsSync(join(server.contentDir, editor, 'skills', N))).toBe(false);

    const listed = (await cliFetch(brainApiUrl(server.port, 'skills')).then((r) => r.json())) as {
      items: Array<{ name: string; origin: { source: string } | null }>;
    };
    expect(listed.items.find((skill) => skill.name === N)?.origin?.source).toBe(
      'https://github.com/acme/skills',
    );
  });

  test('refuses (409) when the destination scope already has that name; source untouched', async () => {
    const N = 'atomic-dup';
    expect((await putSkill('global', N)).status).toBe(201);
    expect((await putSkill('project', N)).status).toBe(201);
    expect((await moveScope(N, 'global', 'brain')).status).toBe(409);
    expect(existsSync(join(skillsRootIn(tmpHome), N, 'SKILL.md'))).toBe(true);
    expect(existsSync(join(skillsRootIn(server.contentDir), N, 'SKILL.md'))).toBe(true);
  });
});
