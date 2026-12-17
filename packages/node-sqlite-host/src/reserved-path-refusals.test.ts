import { readdirSync, readFileSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { uploadOverV1, v1UploadAnswer } from '@inkeep/openknowledge-server/testing';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import {
  bootFolderHostRig,
  documentIdOf,
  type FolderHostRig,
  fileActions,
} from './folder-host-rig.test-helper.ts';

const SEEDED = {
  'page.md': '# Page\n',
  'notes/n.md': '# N\n',
  'notes/.openknowledge/x.md': '# Nested reserved\n',
  'notes/.openknowledge/a.png': 'png bytes',
  '.OPEN-KNOWLEDGE/x.md': '# Case variant\n',
  '.ok/x.md': '# Retired\n',
  '.openknowledge/notes.md': '# Root reserved\n',
};

let rig: FolderHostRig | undefined;

beforeAll(async () => {
  rig = await bootFolderHostRig(SEEDED);
  await rig.host.settleProjection(10_000);
});

afterAll(async () => {
  await rig?.close();
});

function host(): FolderHostRig {
  if (rig === undefined) throw new Error('the folder host did not boot');
  return rig;
}

function contentFiles(): string[] {
  const walk = (dir: string, rel: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory()
        ? walk(join(dir, entry.name), `${rel}${entry.name}/`)
        : [`${rel}${entry.name}`],
    );
  return walk(host().folder, '')
    .filter((path) => !/^\.(open-knowledge|ok)\/local\//.test(path))
    .sort();
}

async function call(method: string, path: string, body: unknown) {
  const response = await fetch(`${host().url}/v1/brains/local/${path}`, {
    method,
    headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

const reserved = { code: 'RESERVED_DOCUMENT_NAME' };

describe('the folder host refuses writes that name a reserved folder', () => {
  test.each([
    '.openknowledge/evil',
    'notes/.openknowledge/evil',
    '.OPEN-KNOWLEDGE/evil',
    '.ok/evil',
  ])('a page created at %s is refused and nothing is written', async (path) => {
    const before = contentFiles();
    const refused = await call('POST', 'documents', { path, content: '# Evil\n' });
    expect(refused).toMatchObject({ status: 400, body: reserved });
    await host().host.settleProjection(10_000);
    expect(contentFiles()).toEqual(before);
  });

  test.each(['.openknowledge/new', 'notes/.openknowledge', '.OPEN-KNOWLEDGE/new', '.ok/new'])(
    'a folder created at %s is refused and nothing is created',
    async (path) => {
      const before = contentFiles();
      const refused = await call('POST', 'folders', { path });
      expect(refused).toMatchObject({ status: 400, body: reserved });
      await host().host.settleProjection(10_000);
      expect(contentFiles()).toEqual(before);
    },
  );

  test.each(['notes/.openknowledge/page.md', '.OPEN-KNOWLEDGE/page.md', '.ok/page.md'])(
    'a move from page.md to %s is refused and moves nothing',
    async (toPath) => {
      const before = contentFiles();
      const refused = await fileActions(host().host).move({
        kind: 'file',
        fromPath: 'page.md',
        toPath,
      });
      expect(refused).toMatchObject({ status: 400, body: reserved });
      await host().host.settleProjection(10_000);
      expect(contentFiles()).toEqual(before);
      expect(readFileSync(join(host().folder, 'page.md'), 'utf8')).toBe('# Page\n');
    },
  );

  test.each([
    { kind: 'folder', path: '.openknowledge' },
    { kind: 'folder', path: 'notes/.openknowledge' },
    { kind: 'folder', path: '.OPEN-KNOWLEDGE' },
    { kind: 'file', path: 'notes/.openknowledge/x.md' },
    { kind: 'file', path: '.OPEN-KNOWLEDGE/x.md' },
    { kind: 'asset', path: 'notes/.openknowledge/a.png' },
    { kind: 'file', path: '.ok/x.md' },
  ] as const)('$path has no ID to move, delete or duplicate it by', async ({ kind, path }) => {
    const actions = fileActions(host().host);
    expect(await actions.locate('file', 'page.md')).toMatchObject({ segment: 'documents' });
    expect(await actions.locate(kind, path)).toBeUndefined();
  });

  test('the seeded reserved folders keep their files', () => {
    for (const [path, text] of Object.entries(SEEDED))
      expect(readFileSync(join(host().folder, path), 'utf8'), path).toBe(text);
  });
});

describe('the folder host refuses writes routed into .openknowledge through a symlinked folder', () => {
  let linked: FolderHostRig | undefined;

  beforeAll(async () => {
    linked = await bootFolderHostRig({
      'page.md': '# Page\n',
      '.openknowledge/notes.md': '# Root reserved\n',
    });
    await linked.host.opening;
    symlinkSync(join(linked.folder, '.openknowledge'), join(linked.folder, 'cfg'));
    await linked.host.localBrain.files.reconcile();
    await linked.host.settleProjection(10_000);
  });

  afterAll(async () => {
    await linked?.close();
  });

  function rigOf(): FolderHostRig {
    if (linked === undefined) throw new Error('the folder host did not boot');
    return linked;
  }

  function configFiles(): string[] {
    return readdirSync(join(rigOf().folder, '.openknowledge')).sort();
  }

  async function send(method: string, path: string, body: unknown) {
    const response = await fetch(`${rigOf().url}/v1/brains/local/${path}`, {
      method,
      headers: { 'openknowledge-connection-type': 'cli', 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  }

  const notSynced = {
    code: 'BAD_REQUEST',
    data: { type: 'urn:openknowledge:error:symlink-refused' },
    message: "'cfg' is a link, so it isn't synced. Choose a path that isn't a link or inside one.",
  };

  test.each([
    {
      label: 'a page created',
      method: 'POST',
      path: 'documents',
      body: { path: 'cfg/evil', content: '# Evil\n' },
    },
    {
      label: 'a folder created',
      method: 'POST',
      path: 'folders',
      body: { path: 'cfg/sub' },
    },
    {
      label: 'a page moved',
      method: 'POST',
      path: 'documents/{page.md}/move',
      body: { path: 'cfg/page.md' },
    },
  ])(
    '$label through the link is refused and writes nothing behind it',
    async ({ method, path, body }) => {
      const before = configFiles();
      const page = await documentIdOf(rigOf().host, 'page.md');
      const route = path.replace('{page.md}', encodeURIComponent(page));
      expect(await send(method, route, body)).toMatchObject({ status: 400, body: notSynced });
      await rigOf().host.settleProjection(10_000);
      expect(configFiles()).toEqual(before);
      expect(readFileSync(join(rigOf().folder, 'page.md'), 'utf8')).toBe('# Page\n');
    },
  );

  test('a page inside the linked folder, and the link itself, have no ID to move, delete or duplicate them by', async () => {
    const actions = fileActions(rigOf().host);
    const symlinks = await send('GET', 'files?kind=symlink', undefined);
    expect({
      page: await actions.locate('file', 'page.md'),
      inside: await actions.locate('file', 'cfg/notes.md'),
      link: await actions.locate('folder', 'cfg'),
      symlinks: symlinks.body.items,
    }).toEqual({
      page: { segment: 'documents', id: expect.any(String) },
      inside: undefined,
      link: undefined,
      symlinks: [],
    });
    expect(readFileSync(join(rigOf().folder, '.openknowledge', 'notes.md'), 'utf8')).toBe(
      '# Root reserved\n',
    );
  });

  test.each(['.openknowledge/x.md', 'cfg/x.md'])(
    'an upload beside %s is refused as a reserved directory and writes nothing',
    async (parentDocName) => {
      const before = configFiles();
      const answer = v1UploadAnswer(
        await uploadOverV1(rigOf().url, new TextEncoder().encode('asset bytes'), {
          target: {
            kind: 'new',
            name: 'planted.txt',
            parentDocumentPath: parentDocName,
            placement: 'parent_dir',
          },
        }),
      );
      expect(answer).toMatchObject({
        status: 400,
        type: 'urn:openknowledge:error:invalid-request',
        problem: { field: 'target.parentDocumentPath' },
      });
      expect(configFiles()).toEqual(before);
    },
  );
});
