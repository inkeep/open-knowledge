import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { loadPrincipal } from '@inkeep/openknowledge-server';
import { afterEach, expect, test } from 'vitest';
import { MCP_SESSION_NAME_HEADER } from '../../server/src/mcp/agent-identity.ts';
import { asCli } from './connection-type.test-helper.ts';
import { fileActions } from './folder-host-rig.test-helper.ts';
import { type LocalFolderHost, startLocalFolderHost } from './local-folder.ts';
import { writeDocumentAt } from './write-document.test-helper.ts';

const hosts: LocalFolderHost[] = [];
const roots: string[] = [];

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.close();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

interface Folder {
  readonly root: string;
  readonly folder: string;
}

async function makeFolder(): Promise<Folder> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-rename-history-')));
  roots.push(root);
  await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  const folder = join(root, 'notes');
  await mkdir(join(folder, '.openknowledge'), { recursive: true });
  await writeFile(join(folder, '.openknowledge', 'config.yml'), '');
  return { root, folder };
}

async function start({ root, folder }: Folder): Promise<LocalFolderHost> {
  const host = await startLocalFolderHost({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: folder,
    stateRoot: join(root, 'state'),
    authorityRegistryPath: join(root, 'authority', 'registry.sqlite'),
    skillsHome: join(root, 'home'),
  });
  hosts.push(host);
  return host;
}

async function stop(host: LocalFolderHost): Promise<void> {
  hosts.splice(hosts.indexOf(host), 1);
  await host.close();
}

function api(host: LocalFolderHost, suffix: string, init?: RequestInit): Promise<Response> {
  return fetch(`${host.url}/v1/brains/local/${suffix}`, asCli(init));
}

function post(host: LocalFolderHost, suffix: string, body: unknown): Promise<Response> {
  return api(host, suffix, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
    body: JSON.stringify(body),
  });
}

async function write(
  host: LocalFolderHost,
  documentPath: string,
  content: string,
): Promise<string> {
  const response = await writeDocumentAt(`${host.url}/v1/brains/local`, `${documentPath}.md`, {
    content,
    mode: 'replace',
  });
  expect(response.status, await response.clone().text()).toBe(200);
  const [newest] = (await versions(host, await documentId(host, documentPath))).versions;
  if (newest === undefined) throw new Error(`${documentPath} lists no version after the write`);
  return newest;
}

async function move(
  host: LocalFolderHost,
  fromPath: string,
  toPath: string,
  kind: 'file' | 'folder' = 'file',
  summary?: string,
): Promise<void> {
  const response = await fileActions(host).move({ kind, fromPath, toPath, summary });
  expect(response.status, JSON.stringify(response.body)).toBe(200);
}

async function remove(host: LocalFolderHost, path: string, kind: 'file' | 'folder' = 'file') {
  const response = await fileActions(host).delete({ kind, path });
  expect(response.status, JSON.stringify(response.body)).toBe(200);
}

async function documentId(host: LocalFolderHost, documentPath: string): Promise<string> {
  const response = await api(
    host,
    `documents/lookup?${new URLSearchParams({ path: `${documentPath}.md` }).toString()}`,
  );
  expect(response.status, await response.clone().text()).toBe(200);
  return ((await response.json()) as { id: string }).id;
}

interface Entry {
  readonly version: string;
  readonly rename: { readonly from: string; readonly to: string } | null;
  readonly contributors: readonly {
    readonly createdBy: { readonly id: string } | null;
    readonly actor: { readonly name: string } | null;
  }[];
  readonly summaries: string[];
}

async function entries(host: LocalFolderHost, id: string): Promise<readonly Entry[]> {
  const response = await api(host, `documents/${encodeURIComponent(id)}/versions?limit=50`);
  expect(response.status, await response.clone().text()).toBe(200);
  return ((await response.json()) as { items: Entry[] }).items;
}

function renameEntries(listed: readonly Entry[]): readonly Entry[] {
  return listed.filter((entry) => entry.rename !== null);
}

interface RestoreAnswer {
  readonly document: Record<string, unknown>;
  readonly version: string | null;
  readonly etag: string;
  readonly summary: null;
}

async function currentContent(host: LocalFolderHost, id: string) {
  const response = await api(host, `documents/${encodeURIComponent(id)}/content`);
  expect(response.status, await response.clone().text()).toBe(200);
  return (await response.json()) as { readonly content: string; readonly etag: string };
}

interface VersionPage {
  readonly status: number;
  readonly versions: readonly string[];
}

async function versions(host: LocalFolderHost, id: string): Promise<VersionPage> {
  const response = await api(host, `documents/${encodeURIComponent(id)}/versions?limit=50`);
  if (response.status !== 200) return { status: response.status, versions: [] };
  const body = (await response.json()) as { items: { version: string }[] };
  return { status: response.status, versions: body.items.map((item) => item.version) };
}

async function versionContent(
  host: LocalFolderHost,
  id: string,
  version: string,
): Promise<{ status: number; content?: string }> {
  const response = await api(
    host,
    `documents/${encodeURIComponent(id)}/versions/${encodeURIComponent(version)}`,
  );
  if (response.status !== 200) return { status: response.status };
  return { status: 200, content: ((await response.json()) as { content: string }).content };
}

test('a renamed page keeps its document ID, and its history under that ID holds the versions written before the renames', async () => {
  const host = await start(await makeFolder());
  const written = await write(host, 'draft', '# Draft\n\nfirst take\n');
  const id = await documentId(host, 'draft');
  await move(host, 'draft.md', 'essay.md');
  await move(host, 'essay.md', 'final.md');

  expect(await documentId(host, 'final')).toBe(id);
  expect((await versions(host, id)).versions).toContain(written);
  expect(await versionContent(host, id, written)).toEqual({
    status: 200,
    content: '# Draft\n\nfirst take\n',
  });
});

test('a page moved with its folder keeps its document ID and its history', async () => {
  const host = await start(await makeFolder());
  const written = await write(host, 'drafts/plan', '# Plan\n');
  const id = await documentId(host, 'drafts/plan');
  await move(host, 'drafts', 'published', 'folder');

  expect(await documentId(host, 'published/plan')).toBe(id);
  expect((await versions(host, id)).versions).toContain(written);
  expect(await versionContent(host, id, written)).toMatchObject({
    status: 200,
    content: '# Plan\n',
  });
});

test('a new page at a renamed page’s earlier name has a history of its own, and the renamed page keeps its own history once deleted', async () => {
  const host = await start(await makeFolder());
  const oldVersion = await write(host, 'a', '# Old a\n');
  const oldId = await documentId(host, 'a');
  await move(host, 'a.md', 'b.md');
  const newVersion = await write(host, 'a', '# New a\n');
  const newId = await documentId(host, 'a');

  expect(newId).not.toBe(oldId);
  const reused = await versions(host, newId);
  expect(reused.versions).toContain(newVersion);
  expect(reused.versions).not.toContain(oldVersion);
  const renamed = await versions(host, oldId);
  expect(renamed.versions).toContain(oldVersion);
  expect(renamed.versions).not.toContain(newVersion);

  await remove(host, 'b.md');
  await move(host, 'a.md', 'c.md');
  const deleted = await versions(host, oldId);
  expect(deleted.versions).toContain(oldVersion);
  expect(deleted.versions).not.toContain(newVersion);
  expect((await versions(host, newId)).versions).toContain(newVersion);
});

test('a rename made on disk is followed too, and the lineage survives a restart of the host', async () => {
  const folder = await makeFolder();
  const first = await start(folder);
  const written = await write(first, 'outside', '# Outside\n');
  const id = await documentId(first, 'outside');
  await rename(join(folder.folder, 'outside.md'), join(folder.folder, 'moved.md'));
  await expect
    .poll(async () => (await api(first, 'documents/lookup?path=moved.md')).status, {
      timeout: 15_000,
    })
    .toBe(200);
  expect(await documentId(first, 'moved')).toBe(id);
  expect((await versions(first, id)).versions).toContain(written);
  await stop(first);

  const second = await start(folder);
  expect(await documentId(second, 'moved')).toBe(id);
  expect((await versions(second, id)).versions).toContain(written);
});

test('a rename is an entry of its own in the page history, carrying its summary once, and restoring the version before it answers the document with its new version and etag, then a null version when sent again', async () => {
  const folder = await makeFolder();
  const host = await start(folder);
  await write(host, 'draft', '# Draft\n');
  await move(host, 'draft.md', 'essay.md', 'file', 'Retitled for review');
  await write(host, 'essay', '# Essay — revised\n');
  const id = await documentId(host, 'essay');

  const listed = await entries(host, id);
  const [renamed, ...others] = renameEntries(listed);
  expect(others).toEqual([]);
  expect(renamed?.rename).toEqual({ from: 'draft.md', to: 'essay.md' });
  expect(renamed?.summaries).toEqual(['Retitled for review']);
  const at = listed.indexOf(renamed as Entry);
  expect(listed.slice(0, at).some((entry) => entry.rename === null)).toBe(true);
  expect(listed.slice(at + 1).some((entry) => entry.rename === null)).toBe(true);

  const version = renamed?.version ?? '';
  expect(await versionContent(host, id, version)).toEqual({
    status: 200,
    content: '# Draft\n',
  });
  const restored = await post(
    host,
    `documents/${encodeURIComponent(id)}/versions/${encodeURIComponent(version)}/restore`,
    {},
  );
  expect(restored.status, await restored.clone().text()).toBe(200);
  const restoredAnswer = (await restored.json()) as RestoreAnswer;
  expect(restoredAnswer).not.toHaveProperty('warnings');
  const current = await currentContent(host, id);
  expect(restoredAnswer).toEqual({
    document: expect.objectContaining({
      kind: 'document',
      id,
      path: 'essay.md',
      size: Buffer.byteLength('# Draft\n'),
    }),
    version: expect.any(String),
    etag: current.etag,
    summary: null,
  });
  expect(current.content).toBe('# Draft\n');
  const restoredVersion = restoredAnswer.version;
  if (restoredVersion === null) throw new Error('the restore over different text wrote nothing');
  expect(await versionContent(host, id, restoredVersion)).toEqual({
    status: 200,
    content: '# Draft\n',
  });
  await expect
    .poll(() => readFile(join(folder.folder, 'essay.md'), 'utf8'), { timeout: 15_000 })
    .toBe('# Draft\n');

  const again = await post(
    host,
    `documents/${encodeURIComponent(id)}/versions/${encodeURIComponent(version)}/restore`,
    {},
  );
  expect(again.status, await again.clone().text()).toBe(200);
  expect(await again.json()).toEqual({
    document: expect.objectContaining({
      kind: 'document',
      id,
      path: 'essay.md',
      size: Buffer.byteLength('# Draft\n'),
    }),
    version: null,
    etag: current.etag,
    summary: null,
  });
});

test('a folder rename gives each moved page one rename entry of its own', async () => {
  const host = await start(await makeFolder());
  await write(host, 'drafts/plan', '# Plan\n');
  await write(host, 'drafts/notes', '# Notes\n');
  await move(host, 'drafts', 'published', 'folder', 'Ready to share');

  for (const leaf of ['plan', 'notes']) {
    const renamed = renameEntries(await entries(host, await documentId(host, `published/${leaf}`)));
    expect(renamed.map((entry) => entry.rename)).toEqual([
      { from: `drafts/${leaf}.md`, to: `published/${leaf}.md` },
    ]);
    expect(renamed.flatMap((entry) => entry.summaries)).toEqual(['Ready to share']);
  }
});

test('a deleted page answers its history by its document ID, including versions written under its earlier name', async () => {
  const host = await start(await makeFolder());
  const written = await write(host, 'memo', '# Memo\n');
  await move(host, 'memo.md', 'note.md');
  const id = await documentId(host, 'note');
  await remove(host, 'note.md');

  expect((await versions(host, id)).versions).toContain(written);
  expect(await versionContent(host, id, written)).toEqual({ status: 200, content: '# Memo\n' });
});

test('pages deleted with their folder answer history by their document IDs', async () => {
  const host = await start(await makeFolder());
  const written = await write(host, 'box/a', '# A\n');
  const id = await documentId(host, 'box/a');
  await remove(host, 'box', 'folder');

  expect((await versions(host, id)).versions).toContain(written);
  expect(await versionContent(host, id, written)).toEqual({ status: 200, content: '# A\n' });
});

test('a rename an agent makes for the local person is credited like the edits that agent makes', async () => {
  const folder = await makeFolder();
  const host = await start(folder);
  const headers = {
    'content-type': 'application/json',
    [MCP_SESSION_NAME_HEADER]: 'scout',
    'openknowledge-session-id': 'c0ffee00-1111-4222-8333-444455556666',
  };
  const send = async (suffix: string, body: unknown): Promise<void> => {
    const response = await api(host, suffix, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
    expect(response.status, await response.clone().text()).toBe(200);
  };
  const written = await writeDocumentAt(
    `${host.url}/v1/brains/local`,
    'brief.md',
    { content: '# Brief\n', mode: 'replace' },
    { headers },
  );
  expect(written.status, await written.clone().text()).toBe(200);
  const briefId = await documentId(host, 'brief');
  await send(`documents/${encodeURIComponent(briefId)}/move`, { path: 'memo.md' });

  const principal = await loadPrincipal(folder.folder);
  const listed = await entries(host, await documentId(host, 'memo'));
  const [renamed, ...others] = renameEntries(listed);
  expect(others).toEqual([]);
  const edit = listed.find(
    (entry) =>
      entry !== renamed &&
      entry.contributors.some((contributor) => contributor.actor?.name === 'scout'),
  );
  expect(edit).toBeDefined();
  for (const entry of [renamed, edit]) {
    expect(
      entry?.contributors.map(({ createdBy, actor }) => ({ person: createdBy?.id, actor })),
    ).toEqual([{ person: principal.id, actor: { name: 'scout' } }]);
  }
  expect(renamed?.contributors[0]).toEqual(edit?.contributors[0]);
});
