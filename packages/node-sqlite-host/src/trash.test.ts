import { existsSync } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RESERVED_DIRECTORIES_MESSAGE } from '@inkeep/openknowledge-core';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { testAuthorityRegistryPath } from '../../../test-support/server-authority-registry.test-helper.ts';
import { fileActionsByPath } from '../../server/src/file-actions-by-path.test-helper.ts';
import { type LocalFolderHost, startLocalFolderHost } from './local-folder.ts';

const PICTURE = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

let folder: string;
let host: LocalFolderHost;
let home: string;
const roots: string[] = [];
const hosts: LocalFolderHost[] = [];

beforeEach(async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-host-trash-')));
  roots.push(root);
  await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  folder = join(root, 'folder');
  home = join(root, 'home');
  await mkdir(join(folder, '.openknowledge'), { recursive: true });
  await writeFile(join(folder, '.openknowledge', 'config.yml'), 'validation:\n  links: on\n');
  await writeFile(join(folder, 'notes.md'), '# Notes\n\nKept in the trash.\n');
  await writeFile(join(folder, 'other.md'), '# Other\n\nMoved to the system trash.\n');
  await mkdir(join(folder, 'guides'));
  await writeFile(join(folder, 'guides', 'setup.md'), '# Setup\n\nA guide.\n');
  await writeFile(join(folder, 'guides', 'picture.png'), PICTURE);
  host = await startLocalFolderHost({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: folder,
    stateRoot: join(root, 'state'),
    authorityRegistryPath: testAuthorityRegistryPath,
    skillsHome: home,
    port: 0,
  });
  hosts.push(host);
});

afterEach(async () => {
  const failures: unknown[] = [];
  for (const running of hosts.splice(0)) {
    try {
      await running.close();
    } catch (error) {
      failures.push(error);
    }
  }
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
  if (failures.length > 0)
    throw new AggregateError(failures, 'a local folder host failed to shut down');
});

function v1(path: string, init: { method?: string; json?: unknown } = {}): Promise<Response> {
  return fetch(`${host.url}/v1/brains/local/${path}`, {
    method: init.method ?? 'GET',
    headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
    ...(init.json === undefined ? {} : { body: JSON.stringify(init.json) }),
  });
}

async function ok<T>(response: Promise<Response>): Promise<T> {
  const answered = await response;
  expect(answered.status, await answered.clone().text()).toBe(200);
  return (await answered.json()) as T;
}

const fileActions = fileActionsByPath(async (method, path, json) => {
  const response = await v1(path, { method, json });
  const text = await response.text();
  return { status: response.status, body: text.length === 0 ? undefined : JSON.parse(text) };
});

interface Deleted {
  readonly document?: { readonly id: string; readonly path: string };
  readonly folder?: { readonly id: string; readonly path: string };
  readonly asset?: { readonly id: string; readonly path: string };
  readonly trashEntry: { readonly id: string } | null;
  readonly deleted?: readonly { readonly kind: string; readonly documentId?: string }[];
}

async function deletePath(
  kind: 'file' | 'folder' | 'asset',
  path: string,
  permanent?: boolean,
): Promise<Deleted> {
  const deleted = await fileActions.delete({
    kind,
    path,
    permanent,
    includeDeleted: kind === 'folder',
  });
  expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);
  return deleted.body;
}

const RESERVED = {
  code: 'RESERVED_DOCUMENT_NAME',
  message: RESERVED_DIRECTORIES_MESSAGE,
};

const deletedDocumentIds = (deleted: Deleted) =>
  (deleted.deleted ?? []).flatMap((item) => (item.kind === 'document' ? [item.documentId] : []));

async function documentIdAt(path: string): Promise<string> {
  return (await ok<{ id: string }>(v1(`documents/lookup?${new URLSearchParams({ path })}`))).id;
}

async function folderLinkedOutOfTheBrain(): Promise<{ id: string; outside: string }> {
  await mkdir(join(folder, 'linked', 'secrets'), { recursive: true });
  await writeFile(join(folder, 'linked', 'secrets', 'key.txt'), 'kept outside');
  expect(await host.settleProjection(5000)).toBe(true);
  const { id } = await ok<{ id: string }>(v1('folders/lookup?path=linked%2Fsecrets'));
  await host.localBrain.files.close();
  const outside = join(folder, '..', 'outside');
  await rename(join(folder, 'linked'), outside);
  await symlink(outside, join(folder, 'linked'));
  return { id, outside };
}

interface Listing {
  items: {
    id: string;
    kind: string;
    path: string;
    deletedAt: string;
    expiresAt: string;
  }[];
  nextCursor: string | null;
  retentionDays: number;
}

const storedNames = () => host.runtime.application.docRegistry.list();
const storedAssets = () =>
  host.runtime.application.docRegistry
    .folderGraph()
    .flatMap((node) => (node.assets ?? []).map((asset) => asset.path));

test('a file and a folder deleted over /v1 go to the trash, each reads alone as it is listed, one comes back on restore, and a retried restore answers where it is', async () => {
  expect(await host.settleProjection(5000)).toBe(true);
  const setupId = await documentIdAt('guides/setup.md');
  const file = await deletePath('file', 'notes.md');
  expect(file.document?.path).toBe('notes.md');
  expect(file.trashEntry?.id).toEqual(expect.any(String));
  const guides = await deletePath('folder', 'guides');
  expect(deletedDocumentIds(guides)).toEqual([setupId]);
  expect(guides.trashEntry?.id).toEqual(expect.any(String));
  await host.settleProjection(5000);
  expect(existsSync(join(folder, 'notes.md'))).toBe(false);
  expect(existsSync(join(folder, 'guides'))).toBe(false);
  expect(storedNames()).not.toContain('notes.md');

  const listing = await ok<Listing>(v1('trash'));
  expect(listing.retentionDays).toBeGreaterThan(0);
  expect(listing.nextCursor).toBeNull();
  for (const entry of listing.items) {
    expect(new Date(entry.deletedAt).toISOString()).toBe(entry.deletedAt);
    expect(new Date(entry.expiresAt).toISOString()).toBe(entry.expiresAt);
    expect(await ok(v1(`trash/${encodeURIComponent(entry.id)}`))).toEqual(entry);
  }
  expect(
    listing.items
      .map(({ id, kind, path }) => ({ id, kind, path }))
      .sort((a, b) => a.path.localeCompare(b.path)),
  ).toEqual([
    { id: guides.trashEntry?.id, kind: 'folder', path: 'guides' },
    { id: file.trashEntry?.id, kind: 'document', path: 'notes.md' },
  ]);

  const restored = await ok<{ restoredPath: string; entry: { id: string } }>(
    v1(`trash/${file.trashEntry?.id}/restore`, { method: 'POST', json: {} }),
  );
  expect(restored.restoredPath).toBe('notes.md');
  expect(restored.entry.id).toBe(file.trashEntry?.id);
  expect((await v1(`trash/${encodeURIComponent(file.trashEntry?.id ?? '')}`)).status).toBe(404);
  await host.settleProjection(5000);
  expect(storedNames()).toContain('notes.md');
  expect(await readFile(join(folder, 'notes.md'), 'utf8')).toContain('Kept in the trash.');

  expect(
    await ok<{ restoredPath: string }>(
      v1(`trash/${file.trashEntry?.id}/restore`, { method: 'POST', json: {} }),
    ),
  ).toMatchObject({ restoredPath: 'notes.md' });

  expect(await ok(v1('trash', { method: 'DELETE' }))).toEqual({
    removed: 1,
    failed: 0,
  });
  expect((await ok<Listing>(v1('trash'))).items).toEqual([]);
});

test('a restored folder brings back its documents and the files beside them', async () => {
  expect(await host.settleProjection(5000)).toBe(true);
  const guides = await deletePath('folder', 'guides');
  await host.settleProjection(5000);
  expect(existsSync(join(folder, 'guides'))).toBe(false);

  const restored = await ok<{ restoredPath: string }>(
    v1(`trash/${guides.trashEntry?.id}/restore`, { method: 'POST', json: {} }),
  );
  expect(restored.restoredPath).toBe('guides');
  await host.settleProjection(5000);
  expect(storedNames()).toContain('guides/setup.md');
  expect(await readFile(join(folder, 'guides', 'setup.md'), 'utf8')).toContain('A guide.');
  expect(await readFile(join(folder, 'guides', 'picture.png'))).toEqual(PICTURE);
});

test('a permanent delete over /v1 leaves nothing in the trash', async () => {
  expect(await host.settleProjection(5000)).toBe(true);
  const deleted = await deletePath('file', 'notes.md', true);
  expect(deleted).toMatchObject({ document: { path: 'notes.md' }, trashEntry: null });
  await host.settleProjection(5000);
  expect(storedNames()).not.toContain('notes.md');
  expect(existsSync(join(folder, 'notes.md'))).toBe(false);
  expect((await ok<Listing>(v1('trash'))).items).toEqual([]);
});

test('a deleted attachment goes to the trash and comes back on restore', async () => {
  await host.opening;
  expect(storedAssets()).toContain('guides/picture.png');
  expect(await host.settleProjection(5000)).toBe(true);
  const deleted = await deletePath('asset', 'guides/picture.png');
  expect(deleted.asset?.path).toBe('guides/picture.png');
  expect(deleted.trashEntry?.id).toEqual(expect.any(String));
  await host.settleProjection(5000);
  expect(existsSync(join(folder, 'guides', 'picture.png'))).toBe(false);
  expect(storedAssets()).not.toContain('guides/picture.png');
  expect(
    (await ok<Listing>(v1('trash'))).items.map(({ id, kind, path }) => ({ id, kind, path })),
  ).toEqual([{ id: deleted.trashEntry?.id, kind: 'asset', path: 'guides/picture.png' }]);

  await ok(v1(`trash/${deleted.trashEntry?.id}/restore`, { method: 'POST', json: {} }));
  await host.settleProjection(5000);
  expect(await readFile(join(folder, 'guides', 'picture.png'))).toEqual(PICTURE);
  expect(storedAssets()).toContain('guides/picture.png');
  expect((await ok<Listing>(v1('trash'))).items).toEqual([]);
});

test('a restore onto a path that became a symlink out of the brain is refused as a link and moves nothing', async () => {
  expect(await host.settleProjection(5000)).toBe(true);
  const deleted = await deletePath('folder', 'guides');
  await host.settleProjection(5000);
  const outside = join(folder, '..', 'outside');
  await mkdir(outside);
  await symlink(outside, join(folder, 'guides'));

  const refused = await v1(`trash/${deleted.trashEntry?.id}/restore`, { method: 'POST', json: {} });
  expect(refused.status).toBe(400);
  expect(await refused.json()).toMatchObject({
    code: 'BAD_REQUEST',
    message: "'guides' is a link, so it isn't synced. Move or remove the link to restore it here.",
    data: { type: 'urn:openknowledge:error:symlink-refused' },
  });
  expect(await readdir(outside)).toEqual([]);
  expect(storedNames()).not.toContain('guides/setup.md');
  expect((await ok<Listing>(v1('trash'))).items.map(({ id }) => id)).toEqual([
    deleted.trashEntry?.id,
  ]);
});

test('a folder delete through a symlink out of the brain answers path-escape and moves nothing', async () => {
  const { id, outside } = await folderLinkedOutOfTheBrain();

  const refused = await v1(`folders/${encodeURIComponent(id)}`, { method: 'DELETE' });
  expect(refused.status).toBe(400);
  expect(await refused.json()).toMatchObject({
    code: 'PATH_ESCAPE',
    message: 'This path reaches outside the content directory, so nothing was deleted.',
  });
  expect(await readFile(join(outside, 'secrets', 'key.txt'), 'utf8')).toBe('kept outside');
  expect((await ok<Listing>(v1('trash'))).items).toEqual([]);
});

test('a folder delete that holds a nested brain answers out of scope and moves nothing', async () => {
  const inner = join(folder, 'group', 'inner');
  await mkdir(join(inner, '.openknowledge'), { recursive: true });
  await writeFile(join(inner, '.openknowledge', 'config.yml'), '');
  await writeFile(join(inner, 'page.md'), '# Inner\n');
  expect(await host.settleProjection(5000)).toBe(true);

  const refused = await fileActions.delete({ kind: 'folder', path: 'group' });
  expect(refused.status).toBe(403);
  expect(refused.body).toMatchObject({
    code: 'OUTSIDE_BRAIN',
    message: `This path belongs to the nested brain at ${inner}. Open that brain instead.`,
  });
  expect(await readFile(join(inner, 'page.md'), 'utf8')).toBe('# Inner\n');
  expect((await ok<Listing>(v1('trash'))).items).toEqual([]);
});

test('the brain state directories have no ID to delete them by, and stay in place', async () => {
  await mkdir(join(folder, '.git'), { recursive: true });
  await writeFile(join(folder, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  await symlink(join(folder, '.git'), join(folder, 'history'));
  expect(await host.settleProjection(5000)).toBe(true);
  expect(await fileActions.locate('file', 'notes.md')).toMatchObject({ segment: 'documents' });
  for (const [kind, path] of [
    ['folder', '.git'],
    ['folder', '.openknowledge'],
    ['folder', 'history'],
    ['asset', '.git/HEAD'],
    ['file', '.openknowledge/notes.md'],
  ] as const)
    expect(await fileActions.locate(kind, path), path).toBeUndefined();
  expect(await readFile(join(folder, '.git', 'HEAD'), 'utf8')).toBe('ref: refs/heads/main\n');
  expect(await readFile(join(folder, '.openknowledge', 'config.yml'), 'utf8')).toContain(
    'validation:',
  );
  expect((await ok<Listing>(v1('trash'))).items).toEqual([]);
});

test('a permanent delete gets the same refusals as a delete into the trash and removes nothing', async () => {
  await mkdir(join(folder, '.git'), { recursive: true });
  await writeFile(join(folder, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  const inner = join(folder, 'group', 'inner');
  await mkdir(join(inner, '.openknowledge'), { recursive: true });
  await writeFile(join(inner, '.openknowledge', 'config.yml'), '');
  await writeFile(join(inner, 'page.md'), '# Inner\n');
  await writeFile(join(folder, 'group', 'outer.md'), '# Outer\n');
  await mkdir(join(folder, 'history'));
  await writeFile(join(folder, 'history', 'log.md'), '# Log\n');
  await mkdir(join(folder, 'cfg'));
  await writeFile(join(folder, 'cfg', 'prefs.md'), '# Prefs\n');
  const linked = await folderLinkedOutOfTheBrain();
  const outside = linked.outside;
  const group = await ok<{ id: string }>(v1('folders/lookup?path=group'));
  const history = await ok<{ id: string }>(v1('folders/lookup?path=history'));
  const cfg = await ok<{ id: string }>(v1('folders/lookup?path=cfg'));
  await rm(join(folder, 'history'), { recursive: true });
  await symlink(join(folder, '.git'), join(folder, 'history'));
  await rm(join(folder, 'cfg'), { recursive: true });
  await symlink(join(folder, '.openknowledge'), join(folder, 'cfg'));
  expect(await fileActions.locate('folder', '.git')).toBeUndefined();
  const before = storedNames();

  const refusals = [
    [{ path: 'linked/secrets', id: linked.id }, 400, { code: 'PATH_ESCAPE' }],
    [{ path: 'group', id: group.id }, 403, { code: 'OUTSIDE_BRAIN' }],
    [{ path: 'history', id: history.id }, 400, RESERVED],
    [{ path: 'cfg', id: cfg.id }, 400, RESERVED],
  ] as const;
  for (const [target, status, body] of refusals) {
    for (const permanent of [true, false]) {
      const refused = await v1(
        `folders/${encodeURIComponent(target.id)}${permanent ? '?permanent=true' : ''}`,
        { method: 'DELETE' },
      );
      expect(refused.status, `${target.path} permanent=${permanent}`).toBe(status);
      expect(await refused.json()).toMatchObject(body);
    }
  }
  await host.settleProjection(5000);
  expect(await readFile(join(folder, '.git', 'HEAD'), 'utf8')).toBe('ref: refs/heads/main\n');
  expect(await readFile(join(folder, '.openknowledge', 'config.yml'), 'utf8')).toContain(
    'validation:',
  );
  expect(await readFile(join(outside, 'secrets', 'key.txt'), 'utf8')).toBe('kept outside');
  expect(await readFile(join(inner, 'page.md'), 'utf8')).toBe('# Inner\n');
  expect(await readFile(join(folder, 'group', 'outer.md'), 'utf8')).toBe('# Outer\n');
  expect(storedNames()).toEqual(before);
  expect((await ok<Listing>(v1('trash'))).items).toEqual([]);
});

test('an attachment record delete the registry refuses puts the trashed bytes back', async () => {
  const registry = host.runtime.application.docRegistry as unknown as Record<string, unknown>;
  const realDelete = registry.deleteAssetRecord;
  expect(await host.settleProjection(5000)).toBe(true);
  const picture = await fileActions.locate('asset', 'guides/picture.png');
  expect(picture).toMatchObject({ segment: 'assets' });
  registry.deleteAssetRecord = async () => ({ ok: false, reason: 'uploading' as const });
  try {
    const refused = await fileActions.delete({ kind: 'asset', path: 'guides/picture.png' });
    expect(refused.status, JSON.stringify(refused.body)).toBe(409);
    await host.settleProjection(5000);
    expect(await readFile(join(folder, 'guides', 'picture.png'))).toEqual(PICTURE);
    expect(storedAssets()).toContain('guides/picture.png');
    expect((await ok<Listing>(v1('trash'))).items).toEqual([]);
  } finally {
    registry.deleteAssetRecord = realDelete;
  }
});

test('the removed system-trash clean-up operation answers 404 and leaves the page served', async () => {
  await host.opening;
  const cleanUp = await v1('trash/clean-up', {
    method: 'POST',
    json: { kind: 'file', path: 'other.md' },
  });
  expect(cleanUp.status).toBe(404);
  expect(storedNames()).toContain('other.md');
  expect(existsSync(join(folder, 'other.md'))).toBe(true);
  expect((await ok<Listing>(v1('trash'))).items).toEqual([]);
});

test('the server read answers how long the trash keeps what is deleted', async () => {
  const response = await fetch(`${host.url}/v1/brains/local/server`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  expect(response.status).toBe(200);
  const info = (await response.json()) as { trashRetentionDays?: number };
  expect(info.trashRetentionDays).toBeGreaterThan(0);
});
