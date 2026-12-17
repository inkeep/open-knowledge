import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { afterEach, expect, test, vi } from 'vitest';
import { fileActions } from './folder-host-rig.test-helper.ts';
import { type LocalFolderHost, startLocalFolderHost } from './local-folder.ts';

const SKILL = '.agents/skills/existing';
const STORED = '---\ntitle: Existing\n---\nExisting target.\n';
const roots: string[] = [];
const hosts: LocalFolderHost[] = [];

afterEach(async () => {
  vi.unstubAllGlobals();
  for (const host of hosts.splice(0)) await host.close().catch(() => undefined);
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function bootFolder(seed?: (folder: string) => Promise<void>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-skill-file-requests-')));
  roots.push(root);
  await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  const folder = join(root, 'notes');
  await mkdir(join(folder, '.openknowledge'), { recursive: true });
  await writeFile(join(folder, '.openknowledge', 'config.yml'), '');
  await mkdir(join(folder, SKILL, 'scripts'), { recursive: true });
  await writeFile(
    join(folder, SKILL, 'SKILL.md'),
    '---\nname: existing\ndescription: Existing\n---\nExisting.\n',
  );
  await writeFile(join(folder, SKILL, 'scripts', 'existing.md'), STORED);
  await seed?.(folder);
  const host = await startLocalFolderHost({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: folder,
    stateRoot: join(root, 'state'),
    authorityRegistryPath: join(root, 'authority', 'registry.sqlite'),
    skillsHome: join(root, 'home'),
    agentThreads: { globalDir: join(root, 'home', '.openknowledge') },
  });
  hosts.push(host);
  await host.settleProjection(10_000);
  return { host, folder, skillDir: join(folder, SKILL) };
}

const documentPath = (path: string) => `${SKILL}/${path}`;

function v1(host: LocalFolderHost, method: string, path: string, body?: object) {
  return fetch(`${host.url}/v1/brains/local${path}`, {
    method,
    headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

function createFile(host: LocalFolderHost, path: string, content: string) {
  return v1(host, 'POST', '/documents', { path: documentPath(path), content });
}

const TOOL_V1 = '---\nname: tool\ndescription: Before.\n---\n# Before\n';
const TOOL_V2 = '---\nname: tool\ndescription: After.\n---\n# After\n';

function stubSkillsSh(files: () => Record<string, string>): void {
  const nativeFetch = globalThis.fetch;
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === 'https://skills.sh/api/download/acme/tools/tool')
      return Response.json({
        files: Object.entries(files()).map(([path, contents]) => ({ path, contents })),
        hash: JSON.stringify(files()),
      });
    return nativeFetch(input, init);
  });
}

const importTool = (host: LocalFolderHost) =>
  v1(host, 'POST', '/skills/import', { source: 'acme/tools', skill: 'tool' });

test('a refused Markdown bundle-file write names the content control', async () => {
  const { host, skillDir } = await bootFolder();

  const refused = await createFile(host, 'scripts/written.md', 'x😀\u0000private-tail');
  const refusal = await refused.text();

  expect(refused.status, refusal).toBe(400);
  expect(refusal).toContain('U+0000');
  expect(refusal).not.toContain('private-tail');
  expect(existsSync(join(skillDir, 'scripts', 'written.md'))).toBe(false);
});

test('a refused Markdown bundle-file patch names the content control and leaves the stored file', async () => {
  const { host, skillDir } = await bootFolder();

  const located = await v1(
    host,
    'GET',
    `/documents/content?${new URLSearchParams({ path: documentPath('scripts/existing.md') })}`,
  );
  const { document } = (await located.json()) as { document: { id: string } };
  const refused = await v1(host, 'POST', `/documents/${document.id}/content/find-replace`, {
    find: 'target',
    replace: 'x😀\u0000private-tail',
  });
  const refusal = await refused.text();

  expect(refused.status, refusal).toBe(400);
  expect(refusal).toContain('U+0000');
  expect(refusal).not.toContain('private-tail');
  expect(readFileSync(join(skillDir, 'scripts', 'existing.md'), 'utf8')).toBe(STORED);
});

test.each(['references/.md', 'references/.mdx'])(
  'a bundle file named only by its suffix, %s, is refused with a 400 before anything is written',
  async (path) => {
    const { host, skillDir } = await bootFolder();

    const refused = await createFile(host, path, 'Hello.\n');

    expect({ status: refused.status, body: await refused.text() }).toEqual({
      status: 400,
      body: expect.stringContaining('Skill file needs a name before its'),
    });
    expect(existsSync(join(skillDir, 'references'))).toBe(false);
  },
);

test('a bundle file written with a mixed-case suffix answers the name it is stored and read back under', async () => {
  const { host, skillDir } = await bootFolder();

  const written = await createFile(host, 'scripts/notes.MDX', 'Hello.\n');
  const created = (await written.json()) as { document?: { path: string } };
  expect(written.status, JSON.stringify(created)).toBe(201);
  const path = created.document?.path ?? '';
  const read = await v1(host, 'GET', `/documents/content?${new URLSearchParams({ path })}`);

  expect({
    path,
    read: read.status,
    text: ((await read.json()) as { content?: string }).content,
    onDisk: readdirSync(join(skillDir, 'scripts')).sort(),
  }).toEqual({
    path: documentPath('scripts/notes.MDX'),
    read: 200,
    text: 'Hello.\n',
    onDisk: ['existing.md', 'notes.MDX'],
  });
});

test('an imported skill carrying a bundle file named only by its suffix is refused before anything is written', async () => {
  const { host, folder } = await bootFolder();
  stubSkillsSh(() => ({ 'SKILL.md': TOOL_V1, 'references/.md': 'Hidden.\n' }));

  const refused = await importTool(host);

  expect({ status: refused.status, body: await refused.text() }).toEqual({
    status: 400,
    body: expect.stringContaining(
      'Skill file needs a name before its \\".md\\" suffix: references/.md',
    ),
  });
  expect(readdirSync(join(folder, '.agents', 'skills'))).toEqual(['existing']);
});

test('a reimport whose source gained a bundle file named only by its suffix leaves the skill as it was', async () => {
  const { host, folder } = await bootFolder();
  let upstream: Record<string, string> = { 'SKILL.md': TOOL_V1 };
  stubSkillsSh(() => upstream);
  const imported = await importTool(host);
  expect(imported.status, await imported.clone().text()).toBe(201);
  expect(await host.settleProjection(10_000)).toBe(true);
  const tool = join(folder, '.agents', 'skills', 'tool');
  upstream = { 'SKILL.md': TOOL_V2, 'references/.md': 'Hidden.\n' };

  const reimported = await v1(host, 'POST', '/skills/tool/reimport', {});

  expect(await reimported.text()).toContain('Skill file needs a name before its');
  expect({
    skillMd: readFileSync(join(tool, 'SKILL.md'), 'utf8'),
    entries: readdirSync(tool),
  }).toEqual({ skillMd: TOOL_V1, entries: ['SKILL.md'] });
});

test('renaming a bundle file to a name that is only its suffix is refused before anything moves', async () => {
  const { host, skillDir } = await bootFolder();
  const written = await createFile(host, 'references/notes.md', 'Notes.\n');
  expect(written.status, await written.clone().text()).toBe(201);
  expect(await host.settleProjection(10_000)).toBe(true);

  const refused = await fileActions(host).move({
    kind: 'file',
    fromPath: documentPath('references/notes.md'),
    toPath: documentPath('references/.md'),
  });

  expect({ status: refused.status, body: JSON.stringify(refused.body) }).toEqual({
    status: 400,
    body: expect.stringContaining('Skill file needs a name before its'),
  });
  expect(readdirSync(join(skillDir, 'references'))).toEqual(['notes.md']);
});

const BUILTIN = '.claude/skills/openknowledge';
const LOGO = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

async function bootWithBuiltinAsset() {
  const booted = await bootFolder(async (folder) => {
    await mkdir(join(folder, BUILTIN, 'assets'), { recursive: true });
    await writeFile(
      join(folder, BUILTIN, 'SKILL.md'),
      '---\nname: openknowledge\ndescription: Built in\n---\nBuilt in.\n',
    );
    await writeFile(join(folder, BUILTIN, 'assets', 'logo.png'), LOGO);
    await writeFile(join(folder, SKILL, 'scripts', 'own.png'), LOGO);
  });
  expect(await booted.host.settleProjection(10_000)).toBe(true);
  return booted;
}

type FileActions = ReturnType<typeof fileActions>;

test.each([
  [
    'deleting',
    (actions: FileActions) => actions.delete({ kind: 'asset', path: `${BUILTIN}/assets/logo.png` }),
  ],
  [
    'moving out',
    (actions: FileActions) =>
      actions.move({
        kind: 'asset',
        fromPath: `${BUILTIN}/assets/logo.png`,
        toPath: `${SKILL}/logo.png`,
      }),
  ],
  [
    'moving in',
    (actions: FileActions) =>
      actions.move({
        kind: 'asset',
        fromPath: `${SKILL}/scripts/own.png`,
        toPath: `${BUILTIN}/assets/own.png`,
      }),
  ],
  [
    'moving in by a case variant of the skill folder',
    (actions: FileActions) =>
      actions.move({
        kind: 'asset',
        fromPath: `${SKILL}/scripts/own.png`,
        toPath: '.claude/Skills/OPENKNOWLEDGE/assets/own.png',
      }),
  ],
])(
  '%s an attachment of the built-in openknowledge skill is refused and moves nothing',
  async (_label, send) => {
    const { host, folder } = await bootWithBuiltinAsset();

    const refused = await send(fileActions(host));

    expect({ status: refused.status, body: JSON.stringify(refused.body) }).toEqual({
      status: 400,
      body: expect.stringContaining('"code":"RESERVED_DOCUMENT_NAME"'),
    });
    expect({
      builtin: readdirSync(join(folder, BUILTIN, 'assets')),
      own: existsSync(join(folder, SKILL, 'scripts', 'own.png')),
    }).toEqual({ builtin: ['logo.png'], own: true });
  },
);

test('renaming a skill attachment to a name that is only a page suffix is refused before anything moves', async () => {
  const { host, folder } = await bootWithBuiltinAsset();

  const refused = await fileActions(host).move({
    kind: 'asset',
    fromPath: `${SKILL}/scripts/own.png`,
    toPath: `${SKILL}/scripts/.md`,
  });

  expect({ status: refused.status, body: JSON.stringify(refused.body) }).toEqual({
    status: 400,
    body: expect.stringContaining('Skill file needs a name before its'),
  });
  expect(readdirSync(join(folder, SKILL, 'scripts')).sort()).toEqual(['existing.md', 'own.png']);
});

test('a folder named only by a page suffix inside a skill can still be renamed', async () => {
  const { host, skillDir } = await bootFolder(async (folder) => {
    await mkdir(join(folder, SKILL, 'references', '.md'), { recursive: true });
    await writeFile(join(folder, SKILL, 'references', '.md', 'note.md'), 'Note.\n');
  });
  expect(await host.settleProjection(10_000)).toBe(true);

  const moved = await fileActions(host).move({
    kind: 'folder',
    fromPath: documentPath('references/.md'),
    toPath: documentPath('references/notes'),
  });

  expect(moved.status, JSON.stringify(moved.body)).toBe(200);
  expect(readdirSync(join(skillDir, 'references')).sort()).toEqual(['notes']);
});
