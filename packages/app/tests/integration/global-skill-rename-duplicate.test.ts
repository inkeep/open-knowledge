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
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { HARNESS_BOOT_TIMEOUT_MS } from './harness-boot-timeout';
import { createTestServer, fetchSkillsList, globalSkills, type TestServer } from './test-harness';

let server: TestServer;
let fixtureRoot: string;
let home: string;

const post = (route: string, body: Record<string, unknown>) =>
  globalSkills(server, route, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

const skillMdOf = (name: string) =>
  `---\nname: ${name}\ndescription: Bundle\nmetadata:\n  custom: keep-me\n---\n\nBody stays byte-identical.\n`;

async function importGlobal(name: string, hosts: readonly string[] = []): Promise<string> {
  const source = `someone/${name}`;
  const imported = await post('/import', {
    source,
    skill: name,
    files: [
      { path: 'SKILL.md', text: skillMdOf(name) },
      { path: 'references/notes.md', text: '# Notes\n' },
    ],
  });
  expect(imported.status).toBe(201);
  for (const host of hosts)
    cpSync(hostDir('agents', name), hostDir(host, name), { recursive: true });
  return source;
}

function recordImport(name: string, source: string): string {
  const localHash = 'b'.repeat(64);
  const path = join(home, '.openknowledge', 'skills-lock.json');
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    JSON.stringify({
      schema: 1,
      skills: {
        ...globalLock(),
        [name]: {
          source,
          contentHash: 'a'.repeat(64),
          localHash,
          importedAt: new Date().toISOString(),
        },
      },
    }),
  );
  return localHash;
}

function seedOnDisk(name: string): void {
  const dir = join(home, '.claude', 'skills', name);
  mkdirSync(join(dir, 'references'), { recursive: true });
  writeFileSync(join(dir, 'SKILL.md'), skillMdOf(name));
  writeFileSync(join(dir, 'references', 'notes.md'), '# Notes\n');
}

const hostDir = (host: string, name: string) => join(home, `.${host}`, 'skills', name);

const skillMd = (host: string, name: string) =>
  readFileSync(join(hostDir(host, name), 'SKILL.md'), 'utf8');

const globalLock = (): Record<string, { source?: string; localHash?: string }> => {
  const path = join(home, '.openknowledge', 'skills-lock.json');
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')).skills : {};
};

async function withFileReplaced<T>(path: string, text: string, run: () => Promise<T>): Promise<T> {
  const original = existsSync(path) ? readFileSync(path) : null;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  try {
    return await run();
  } finally {
    if (original === null) rmSync(path, { force: true });
    else writeFileSync(path, original);
  }
}

const warningsOf = async (response: Response): Promise<string> =>
  ((await response.json()) as { warnings?: { detail: string }[] }).warnings
    ?.map(({ detail }) => detail)
    .join('\n') ?? '';

const refusalOf = async (response: Response) =>
  (await response.json()) as { code: string; message: string };

const installRecords = () =>
  JSON.parse(readFileSync(join(home, '.openknowledge', 'local', 'installed-skills.json'), 'utf8'))
    .skills;

async function listedGlobalNames(): Promise<string[]> {
  const listed = (await (await fetchSkillsList(server)).json()) as {
    skills: { name: string; scope: string }[];
  };
  return listed.skills.filter((s) => s.scope === 'global').map((s) => s.name);
}

beforeAll(async () => {
  fixtureRoot = mkdtempSync(join(tmpdir(), 'ok-global-skill-actions-'));
  home = join(fixtureRoot, 'home');
  mkdirSync(join(home, '.claude', 'skills'), { recursive: true });
  mkdirSync(join(home, '.cursor', 'skills'), { recursive: true });
  server = await createTestServer({ configHomedirOverride: home });
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
  rmSync(fixtureRoot, { recursive: true, force: true });
});

describe('global skill duplicate and rename', () => {
  test('renaming a global skill renames it and its editor copies and re-keys its import and install records', async () => {
    const fromName = 'global-rename-from';
    const toName = 'global-rename-to';
    const source = await importGlobal(fromName, ['claude', 'cursor']);
    const importedHash = recordImport(fromName, source);
    const before = skillMd('claude', fromName);

    const response = await post(`/${fromName}/rename`, { toName });

    expect(response.status).toBe(200);
    const renamed = await response.json();
    expect(renamed).toMatchObject({ name: toName, path: `.agents/skills/${toName}/SKILL.md` });
    expect(renamed).not.toHaveProperty('warnings');
    for (const host of ['claude', 'cursor']) {
      expect(existsSync(hostDir(host, fromName))).toBe(false);
      expect(skillMd(host, toName)).toBe(
        before.replace(`name: ${fromName}\n`, `name: ${toName}\n`),
      );
      expect(readFileSync(join(hostDir(host, toName), 'references', 'notes.md'), 'utf8')).toBe(
        '# Notes\n',
      );
    }
    expect(globalLock()[fromName]).toBeUndefined();
    expect(globalLock()[toName]?.source).toBe(source);
    expect(globalLock()[toName]?.localHash).toEqual(expect.any(String));
    expect(globalLock()[toName]?.localHash).not.toBe(importedHash);
    expect(installRecords()[fromName]).toBeUndefined();
    expect(installRecords()[toName]?.hosts).toEqual(expect.arrayContaining(['claude', 'cursor']));
    const listed = await listedGlobalNames();
    expect(listed).toContain(toName);
    expect(listed).not.toContain(fromName);
  });

  test('renaming a global skill carries references to it in other global skills', async () => {
    const fromName = 'global-ref-target';
    const toName = 'global-ref-renamed';
    const referrer = join(home, '.claude', 'skills', 'global-ref-referrer');
    mkdirSync(referrer, { recursive: true });
    writeFileSync(
      join(referrer, 'SKILL.md'),
      `---\nname: global-ref-referrer\ndescription: Refers\n---\n\nStart with /${fromName}.\n`,
    );
    seedOnDisk(fromName);

    const response = await post(`/${fromName}/rename`, { toName });

    expect(response.status).toBe(200);
    expect(readFileSync(join(referrer, 'SKILL.md'), 'utf8')).toContain(`Start with /${toName}.`);
  });

  test('a global rename whose install records cannot be rewritten still renames and says so', async () => {
    const fromName = 'global-rename-bad-marker';
    const toName = 'global-renamed-bad-marker';
    seedOnDisk(fromName);

    const response = await withFileReplaced(
      join(home, '.openknowledge', 'local', 'installed-skills.json'),
      `{"schema":1,"skills":{"${fromName}":{"hosts":["cla`,
      () => post(`/${fromName}/rename`, { toName }),
    );

    expect(response.status).toBe(200);
    expect(await warningsOf(response)).toContain('installed-skills.json');
    expect(existsSync(hostDir('claude', fromName))).toBe(false);
    expect(skillMd('claude', toName)).toContain(`name: ${toName}\n`);
  });

  test('a global rename whose lock file cannot be rewritten still renames and says so', async () => {
    const fromName = 'global-rename-bad-lock';
    const toName = 'global-renamed-bad-lock';
    seedOnDisk(fromName);

    const response = await withFileReplaced(
      join(home, '.openknowledge', 'skills-lock.json'),
      `{"schema":1,"skills":{"${fromName}":{"sour`,
      () => post(`/${fromName}/rename`, { toName }),
    );

    expect(response.status).toBe(200);
    expect(await warningsOf(response)).toContain('skills-lock.json');
    expect(skillMd('claude', toName)).toContain(`name: ${toName}\n`);
  });

  test('a global rename whose frontmatter does not parse is refused and leaves the skill as it was', async () => {
    const fromName = 'global-rename-unparsed-source';
    const toName = 'global-rename-unparsed-target';
    const dir = hostDir('claude', fromName);
    const unparsed = `---\nname: ${fromName}\ndescription: [unclosed\n---\n\nBody stays.\n`;
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'SKILL.md'), unparsed);

    const response = await post(`/${fromName}/rename`, { toName });

    expect(response.status).toBe(400);
    expect((await refusalOf(response)).message).toContain('parse_failed');
    expect(skillMd('claude', fromName)).toBe(unparsed);
    expect(existsSync(hostDir('claude', toName))).toBe(false);
  });

  test('a global rename onto an existing skill is refused and leaves both in place', async () => {
    const fromName = 'global-rename-blocked';
    const toName = 'global-rename-occupant';
    seedOnDisk(fromName);
    seedOnDisk(toName);

    const response = await post(`/${fromName}/rename`, { toName });

    expect(response.status).toBe(409);
    expect((await refusalOf(response)).code).toBe('DOCUMENT_ALREADY_EXISTS');
    expect(skillMd('claude', fromName)).toBe(skillMdOf(fromName));
    expect(skillMd('claude', toName)).toBe(skillMdOf(toName));
  });

  test('a global rename onto a folder whose SKILL.md cannot be read is refused and leaves the source in place', async () => {
    const fromName = 'global-rename-unreadable-source';
    const toName = 'global-rename-unreadable-occupant';
    seedOnDisk(fromName);
    mkdirSync(join(hostDir('claude', toName), 'SKILL.md'), { recursive: true });

    const response = await post(`/${fromName}/rename`, { toName });
    const refused = await refusalOf(response);

    expect(response.status).toBe(409);
    expect(refused.code).toBe('DOCUMENT_ALREADY_EXISTS');
    expect(refused.message).toContain('could not read it');
    expect(skillMd('claude', fromName)).toBe(skillMdOf(fromName));
  });

  test('duplicating a global skill copies its bundle under the new name and leaves the source untouched', async () => {
    const name = 'global-duplicate-source';
    const toName = `${name}-copy`;
    seedOnDisk(name);

    const response = await post(`/${name}/duplicate`, { toName });

    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({
      name: toName,
      path: `.agents/skills/${toName}/SKILL.md`,
    });
    expect(skillMd('agents', toName)).toBe(skillMdOf(toName));
    expect(readFileSync(join(hostDir('agents', toName), 'references', 'notes.md'), 'utf8')).toBe(
      '# Notes\n',
    );
    expect(existsSync(hostDir('claude', toName))).toBe(false);
    expect(skillMd('claude', name)).toBe(skillMdOf(name));
    expect(globalLock()[toName]).toBeUndefined();
    expect(await listedGlobalNames()).toEqual(expect.arrayContaining([name, toName]));
  });

  test('a global duplicate onto an existing skill is refused without touching it', async () => {
    const name = 'global-duplicate-blocked';
    const toName = 'global-duplicate-occupant';
    seedOnDisk(name);
    seedOnDisk(toName);

    const response = await post(`/${name}/duplicate`, { toName });

    expect(response.status).toBe(409);
    expect((await refusalOf(response)).code).toBe('DOCUMENT_ALREADY_EXISTS');
    expect(skillMd('claude', toName)).toBe(skillMdOf(toName));
  });

  test('renaming a file inside a global skill moves it in the skill and its editor copies', async () => {
    const name = 'global-file-rename';
    await importGlobal(name, ['claude', 'cursor']);

    const response = await post(`/${name}/files/move`, {
      from: 'references/notes.md',
      to: 'references/renamed.md',
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      path: 'references/renamed.md',
      text: '# Notes\n',
      etag: expect.stringMatching(/^"sha256-[0-9a-f]{64}"$/),
    });
    for (const host of ['claude', 'cursor']) {
      expect(existsSync(join(hostDir(host, name), 'references', 'notes.md'))).toBe(false);
      expect(readFileSync(join(hostDir(host, name), 'references', 'renamed.md'), 'utf8')).toBe(
        '# Notes\n',
      );
    }
  });

  test('a file rename inside a global skill never overwrites a file or renames its SKILL.md', async () => {
    const name = 'global-file-rename-refused';
    seedOnDisk(name);
    writeFileSync(join(hostDir('claude', name), 'references', 'other.md'), 'Other.\n');

    const onto = await post(`/${name}/files/move`, {
      from: 'references/notes.md',
      to: 'references/other.md',
    });
    const manifest = await post(`/${name}/files/move`, {
      from: 'SKILL.md',
      to: 'README.md',
    });
    const manifestByAnotherSpelling = await post(`/${name}/files/move`, {
      from: './skill.md',
      to: 'README.md',
    });

    expect(onto.status).toBe(409);
    expect(manifest.status).toBe(400);
    expect(manifestByAnotherSpelling.status).toBe(400);
    expect(existsSync(join(hostDir('claude', name), 'README.md'))).toBe(false);
    expect(readFileSync(join(hostDir('claude', name), 'references', 'notes.md'), 'utf8')).toBe(
      '# Notes\n',
    );
    expect(readFileSync(join(hostDir('claude', name), 'references', 'other.md'), 'utf8')).toBe(
      'Other.\n',
    );
    expect(skillMd('claude', name)).toBe(skillMdOf(name));
  });
});
