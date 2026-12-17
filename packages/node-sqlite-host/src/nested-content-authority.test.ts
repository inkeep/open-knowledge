import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { HocuspocusProvider } from '@hocuspocus/provider';
import { knownRows } from '@inkeep/openknowledge-core/public-api';
import { FilePageSchema } from '@inkeep/openknowledge-core/schemas/api';
import { ServerAuthorityCollisionError } from '@inkeep/openknowledge-server';
import { uploadOverV1, v1UploadAnswer } from '@inkeep/openknowledge-server/testing';
import { afterEach, expect, test } from 'vitest';
import * as Y from 'yjs';
import { testAuthorityRegistryPath } from '../../../test-support/server-authority-registry.test-helper.ts';
import { asCli } from './connection-type.test-helper.ts';
import { listedNameOf } from './files-listing.test-helper.ts';
import {
  FOLDER_HOST_CONFIG,
  type FolderHostSandbox,
  fileActions,
  makeFolderHostSandbox,
} from './folder-host-rig.test-helper.ts';
import type { LocalFolderHost } from './local-folder.ts';
import { writeDocumentAt } from './write-document.test-helper.ts';

let sandbox: FolderHostSandbox | undefined;

afterEach(async () => {
  await sandbox?.close();
  sandbox = undefined;
});

async function completeListing(res: Response): Promise<string[]> {
  expect(res.status).toBe(200);
  const { items, nextCursor } = FilePageSchema.parse(await res.json());
  expect(nextCursor).toBeNull();
  return knownRows(items).map(listedNameOf);
}

const DOCUMENTS = 'files?recursive=true&kind=document&limit=5000';

const json = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
  body: JSON.stringify(body),
});

const replaceAt = (host: { url: string }, path: string, content: string) =>
  writeDocumentAt(`${host.url}/v1/brains/local`, path, { content, mode: 'replace' });

test.each(['parent', 'child'] as const)(
  'hosts whose content folders nest refuse each other until the first closes, %s host first',
  async (order) => {
    sandbox = await makeFolderHostSandbox({}, 'ok-nested-authority-');
    const content = join(sandbox.root, 'content');
    const nested = join(content, 'nested');
    await mkdir(nested, { recursive: true });
    await writeFile(join(nested, 'note.md'), '# Untouched\n');
    for (const brain of ['first', 'second']) {
      await mkdir(join(sandbox.root, brain, '.openknowledge'), { recursive: true });
      await writeFile(join(sandbox.root, brain, '.openknowledge', 'config.yml'), '');
    }
    const [firstContent, secondContent] =
      order === 'parent' ? [content, nested] : [nested, content];
    const start = (contentDir: string, brain: string) =>
      sandbox?.start({
        contentDir,
        brainDir: join(sandbox.root, brain),
        authorityRegistryPath: testAuthorityRegistryPath,
      });

    const first = await start(firstContent, 'first');
    await expect(start(secondContent, 'second')).rejects.toBeInstanceOf(
      ServerAuthorityCollisionError,
    );
    expect(
      (
        await fetch(`${first?.url}/healthz`, {
          headers: { 'openknowledge-connection-type': 'cli' },
        })
      ).status,
    ).toBe(200);
    expect(await readFile(join(nested, 'note.md'), 'utf8')).toBe('# Untouched\n');
    await first?.close();
    const replacement = await start(secondContent, 'second');
    expect(
      (
        await fetch(`${replacement?.url}/healthz`, {
          headers: { 'openknowledge-connection-type': 'cli' },
        })
      ).status,
    ).toBe(200);
  },
  60_000,
);

test('a host on a nested brain and a host on the folder around it serve side by side, and the outer one neither reads nor writes the nested brain’s page', async () => {
  sandbox = await makeFolderHostSandbox(
    {
      'public/knowledge/.openknowledge/config.yml': FOLDER_HOST_CONFIG,
      'public/knowledge/child.md': '# Child\n',
      'parent.md': '# Parent\n',
    },
    'ok-nested-scope-',
  );
  const nested = join(sandbox.folder, 'public', 'knowledge');
  const parent = await sandbox.start();
  const child = await sandbox.start({ contentDir: nested });
  const call = (host: { url: string }, path: string, init: RequestInit = {}) =>
    fetch(`${host.url}/v1/brains/local/${path}`, asCli(init));
  const refusal = `This path belongs to the nested brain at ${nested}. Open that brain instead.`;

  expect(await completeListing(await call(parent, DOCUMENTS))).toEqual(['parent']);
  const read = await call(parent, 'documents/content?path=public/knowledge/child.md');
  expect(read.status).toBe(404);
  expect(await read.json()).toMatchObject({ code: 'NOT_FOUND', message: 'Document not found' });
  const write = await replaceAt(parent, 'public/knowledge/child.md', '# Wrong owner\n');
  await parent.settleProjection(10_000);
  expect(await readFile(join(nested, 'child.md'), 'utf8')).toBe('# Child\n');
  expect(write.status).toBe(403);

  const upload = v1UploadAnswer(
    await uploadOverV1(parent.url, new TextEncoder().encode('asset bytes'), {
      target: {
        kind: 'new',
        name: 'note.txt',
        parentDocumentPath: 'public/knowledge/child.md',
        placement: 'parent_dir',
      },
    }),
  );
  expect(upload).toMatchObject({
    status: 403,
    type: 'urn:openknowledge:error:forbidden',
    problem: { title: expect.stringContaining(refusal) },
  });

  const own = await replaceAt(child, 'child.md', '# Child\n\nUpdated by its own host.\n');
  expect(own.status).toBe(200);
  expect(await own.json()).toMatchObject({ outcome: 'applied', saved: true });
  const parentOwn = await replaceAt(parent, 'parent.md', '# Parent updated\n');
  expect(await parentOwn.json()).toMatchObject({ outcome: 'applied', saved: true });

  await parent.settleProjection(10_000);
  await child.settleProjection(10_000);
  expect(await readFile(join(nested, 'child.md'), 'utf8')).toBe(
    '# Child\n\nUpdated by its own host.\n',
  );
  expect(await readFile(join(sandbox.folder, 'parent.md'), 'utf8')).toBe('# Parent updated\n');
  expect(existsSync(join(nested, 'note.txt'))).toBe(false);
});

async function nestedParent(): Promise<{
  readonly host: LocalFolderHost;
  readonly folder: string;
  readonly nested: string;
  readonly call: (path: string, init?: RequestInit) => Promise<Response>;
}> {
  sandbox = await makeFolderHostSandbox(
    {
      'public/knowledge/.openknowledge/config.yml': FOLDER_HOST_CONFIG,
      'public/knowledge/child.md': '# Child\n',
      'parent.md': '# Parent\n',
    },
    'ok-nested-gap-',
  );
  const host = await sandbox.start();
  return {
    host,
    folder: sandbox.folder,
    nested: join(sandbox.folder, 'public', 'knowledge'),
    call: (path, init = {}) => fetch(`${host.url}/v1/brains/local/${path}`, asCli(init)),
  };
}

function collabAuth(host: LocalFolderHost, name: string): Promise<'synced' | 'refused'> {
  return new Promise((resolve, reject) => {
    const document = new Y.Doc();
    const timer = setTimeout(() => {
      provider.destroy();
      reject(new Error(`${name} neither synced nor was refused`));
    }, 10_000);
    const provider: HocuspocusProvider = new HocuspocusProvider({
      token: JSON.stringify({ clientConnectionType: 'browser' }),
      url: `${host.url.replace('http:', 'ws:')}/collab`,
      name,
      document,
      onSynced: () => {
        clearTimeout(timer);
        setTimeout(() => provider.destroy(), 0);
        resolve('synced');
      },
      onAuthenticationFailed: () => {
        clearTimeout(timer);
        provider.destroy();
        resolve('refused');
      },
    });
  });
}

test('a parent host refuses a page created inside a nested brain', async () => {
  const { call, host, nested } = await nestedParent();
  const res = await call(
    'documents',
    json('POST', { path: 'public/knowledge/fresh', content: '# Fresh\n' }),
  );
  await host.settleProjection(10_000);
  const fresh = join(nested, 'fresh.md');
  expect({ status: res.status, written: existsSync(fresh) }).toEqual({
    status: 403,
    written: false,
  });
  expect(await res.json()).toMatchObject({ code: 'OUTSIDE_BRAIN' });
});

test('a parent host refuses a folder created inside a nested brain', async () => {
  const { call, host, nested } = await nestedParent();
  const res = await call('folders', json('POST', { path: 'public/knowledge/sub' }));
  await host.settleProjection(10_000);
  const sub = join(nested, 'sub');
  expect({ status: res.status, written: existsSync(sub) }).toEqual({
    status: 403,
    written: false,
  });
  expect(await res.json()).toMatchObject({ code: 'OUTSIDE_BRAIN' });
});

test('a page whose folder becomes a nested brain after it was written is no longer read or written by the parent host', async () => {
  const { call, folder, host } = await nestedParent();
  const write = (content: string) => replaceAt(host, 'late/note.md', content);
  expect(await (await write('# Before\n')).json()).toMatchObject({ outcome: 'applied' });
  await host.settleProjection(10_000);
  await mkdir(join(folder, 'late', '.openknowledge'), { recursive: true });
  await writeFile(join(folder, 'late', '.openknowledge', 'config.yml'), FOLDER_HOST_CONFIG);
  await host.localBrain.files.reconcile();
  const read = await call('documents/content?path=late/note.md');
  expect(read.status).toBe(404);
  const after = await write('# After\n');
  await host.settleProjection(10_000);
  expect(await readFile(join(folder, 'late', 'note.md'), 'utf8')).toBe('# Before\n');
  expect(after.status).toBe(403);
});

test('a parent host refuses the collaboration socket for a nested brain’s page', async () => {
  const { host, nested } = await nestedParent();
  await replaceAt(host, 'public/knowledge/child.md', '# Wrong owner\n');
  await host.settleProjection(10_000);
  expect(await readFile(join(nested, 'child.md'), 'utf8')).toBe('# Child\n');
  const auth = await collabAuth(host, 'public/knowledge/child');
  expect(auth).toBe('refused');
});

test('a parent host refuses a move of the folder holding a nested brain and leaves the nested brain in place', async () => {
  const { host, nested } = await nestedParent();
  expect(await host.settleProjection(10_000)).toBe(true);
  const res = await fileActions(host).move({ kind: 'folder', fromPath: 'public', toPath: 'moved' });
  await host.settleProjection(10_000);
  expect({ status: res.status, inPlace: existsSync(join(nested, 'child.md')) }).toEqual({
    status: 403,
    inPlace: true,
  });
  expect(res.body).toMatchObject({ code: 'OUTSIDE_BRAIN' });
});

test('a parent host refuses a duplicate of the folder holding a nested brain', async () => {
  const { host, nested } = await nestedParent();
  expect(await host.settleProjection(10_000)).toBe(true);
  const res = await fileActions(host).duplicate({ kind: 'folder', path: 'public' });
  await host.settleProjection(10_000);
  expect(await readFile(join(nested, 'child.md'), 'utf8')).toBe('# Child\n');
  expect(res.status).toBe(403);
  expect(res.body).toMatchObject({ code: 'OUTSIDE_BRAIN' });
});

test('a parent host refuses a move of its own page into a nested brain', async () => {
  const { host, nested } = await nestedParent();
  const res = await fileActions(host).move({
    kind: 'file',
    fromPath: 'parent.md',
    toPath: 'public/knowledge/parent.md',
  });
  await host.settleProjection(10_000);
  expect({ status: res.status, landed: existsSync(join(nested, 'parent.md')) }).toEqual({
    status: 403,
    landed: false,
  });
  expect(res.body).toMatchObject({ code: 'OUTSIDE_BRAIN' });
});

test('a refused write to a nested brain’s page leaves the parent host’s catalog without that page', async () => {
  const { call, host, nested } = await nestedParent();
  await replaceAt(host, 'public/knowledge/child.md', '# Wrong owner\n');
  await host.settleProjection(10_000);
  expect(await readFile(join(nested, 'child.md'), 'utf8')).toBe('# Child\n');
  const names = (await completeListing(await call(DOCUMENTS))).sort();
  expect(names).toEqual(['parent']);
});

test.each([{ kind: 'document' }, { kind: undefined }] as const)(
  'a folder that becomes a nested brain while the parent host runs drops out of the parent host’s listing of kind $kind',
  async ({ kind }) => {
    sandbox = await makeFolderHostSandbox(
      { 'parent.md': '# Parent\n', 'late/note.md': '# Note\n' },
      'ok-nested-list-',
    );
    const host = await sandbox.start();
    await host.opening;
    expect(await host.settleProjection(10_000)).toBe(true);
    const listed = async () =>
      completeListing(
        await fetch(
          `${host.url}/v1/brains/local/files?recursive=true&limit=5000${kind === undefined ? '' : `&kind=${kind}`}`,
          { headers: { 'openknowledge-connection-type': 'cli' } },
        ),
      );
    const underLate = (names: string[]) =>
      names.filter((name) => name === 'late' || name.startsWith('late/'));

    const before = await listed();
    expect(before).toContain('parent');
    expect(underLate(before)).toContain('late/note');

    const folder = sandbox.folder;
    await host.localBrain.files.withFilesSettled(async () => {
      await mkdir(join(folder, 'late', '.openknowledge'), { recursive: true });
      await writeFile(join(folder, 'late', '.openknowledge', 'config.yml'), FOLDER_HOST_CONFIG);
    });
    await host.localBrain.files.reconcile();
    expect(await host.settleProjection(10_000)).toBe(true);

    const after = await listed();
    expect(after).toContain('parent');
    expect(underLate(after)).toEqual([]);
  },
);

test('a parent host’s listing leaves out a nested brain that was there when the host started', async () => {
  const { call } = await nestedParent();
  const names = await completeListing(await call('files?recursive=true&limit=5000'));
  expect(names).toContain('parent');
  expect(names.filter((name) => name?.startsWith('public/knowledge'))).toEqual([]);
});
