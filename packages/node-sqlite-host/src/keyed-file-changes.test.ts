import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { afterEach, expect, test } from 'vitest';
import { opened } from './first-open-window.test-helper.ts';
import { type LocalFolderHost, startLocalFolderHost } from './local-folder.ts';

const hosts: LocalFolderHost[] = [];
const roots: string[] = [];

afterEach(async () => {
  for (const host of hosts.splice(0)) await host.close().catch(() => undefined);
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function boot(): Promise<{ host: LocalFolderHost; folder: string }> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-keyed-changes-')));
  roots.push(root);
  await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  const folder = join(root, 'notes');
  await mkdir(join(folder, '.openknowledge'), { recursive: true });
  await writeFile(join(folder, '.openknowledge', 'config.yml'), '');
  await writeFile(join(folder, 'Note.md'), '# Note\n');
  await mkdir(join(folder, 'Archive'));
  const okCli = join(root, 'ok-cli.mjs');
  await writeFile(okCli, '');
  const host = await startLocalFolderHost({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: folder,
    stateRoot: join(root, 'state'),
    authorityRegistryPath: join(root, 'authority', 'registry.sqlite'),
    skillsHome: join(root, 'home'),
    localOpCliArgs: [process.execPath, okCli],
  });
  hosts.push(host);
  await opened(host);
  await host.localBrain.files.reconcile();
  return { host, folder };
}

async function send(host: LocalFolderHost, path: string, body: Record<string, unknown>) {
  const answer = await fetch(`${host.url}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
    body: JSON.stringify(body),
  });
  return { status: answer.status, body: (await answer.json()) as Record<string, unknown> };
}

async function idAt(host: LocalFolderHost, kind: 'documents' | 'folders', path: string) {
  const answer = await fetch(
    `${host.url}/v1/brains/local/${kind}/lookup?${new URLSearchParams({ path })}`,
    { headers: { 'openknowledge-connection-type': 'cli' } },
  );
  const body = (await answer.json()) as { id: string };
  expect(answer.status, JSON.stringify(body)).toBe(200);
  return encodeURIComponent(body.id);
}

const copies = async (folder: string) =>
  (await readdir(folder)).filter((name) => name.startsWith('Note copy')).sort();

test('a duplicate sent twice with one key makes one copy and answers the first copy both times', async () => {
  const { host, folder } = await boot();
  const idempotencyKey = crypto.randomUUID();
  const route = `/v1/brains/local/documents/${await idAt(host, 'documents', 'Note.md')}/duplicate`;

  const first = await send(host, route, { idempotencyKey });
  const repeat = await send(host, route, { idempotencyKey });

  expect(first).toMatchObject({ status: 201, body: { document: { path: 'Note copy.md' } } });
  expect(repeat).toEqual(first);
  expect(await copies(folder)).toEqual(['Note copy.md']);
});

test('a duplicate without a key still copies on every request', async () => {
  const { host, folder } = await boot();
  const route = `/v1/brains/local/documents/${await idAt(host, 'documents', 'Note.md')}/duplicate`;

  await send(host, route, {});
  await send(host, route, {});

  expect(await copies(folder)).toEqual(['Note copy 2.md', 'Note copy.md']);
});

test('one key sent with another request is refused and the first request keeps the key', async () => {
  const { host, folder } = await boot();
  const idempotencyKey = crypto.randomUUID();
  const note = `/v1/brains/local/documents/${await idAt(host, 'documents', 'Note.md')}/duplicate`;
  const archive = `/v1/brains/local/folders/${await idAt(host, 'folders', 'Archive')}/duplicate`;
  const first = await send(host, note, { idempotencyKey });

  const reused = await send(host, '/v1/brains/local/folders', { path: 'Fresh', idempotencyKey });
  const changed = await send(host, archive, { idempotencyKey });

  expect(reused).toMatchObject({
    status: 409,
    body: { code: 'IDEMPOTENCY_KEY_REUSED' },
  });
  expect(changed.status).toBe(409);
  expect(await send(host, note, { idempotencyKey })).toEqual(first);
  expect(await readdir(folder)).not.toContain('Fresh');
  expect(await copies(folder)).toEqual(['Note copy.md']);
});

test('a move repeated with its key answers the first move instead of a missing source', async () => {
  const { host, folder } = await boot();
  const route = `/v1/brains/local/documents/${await idAt(host, 'documents', 'Note.md')}/move`;
  const request = { path: 'Archive/Note.md', idempotencyKey: crypto.randomUUID() };

  const first = await send(host, route, request);
  const repeat = await send(host, route, request);

  expect(first.status).toBe(200);
  expect(repeat).toEqual(first);
  expect(await readdir(join(folder, 'Archive'))).toEqual(['Note.md']);
});

test('a refused change frees its key, so the same key applies once the refusal is cleared', async () => {
  const { host, folder } = await boot();
  const request = { path: 'Archive', idempotencyKey: crypto.randomUUID() };

  const refused = await send(host, '/v1/brains/local/folders', request);
  await rm(join(folder, 'Archive'), { recursive: true });
  await host.localBrain.files.reconcile();
  const retried = await send(host, '/v1/brains/local/folders', request);

  expect(refused.status).toBe(409);
  expect(retried.status).toBe(201);
});

test('the legacy create-page and duplicate-path routes answer a repeated key without a second effect, whatever agent the body names', async () => {
  const { host, folder } = await boot();
  const create = { path: 'Untitled.md', idempotencyKey: crypto.randomUUID() };
  const duplicate = { kind: 'file', path: 'Note.md', idempotencyKey: crypto.randomUUID() };

  const created = await send(host, '/api/create-page', create);
  const createdAgain = await send(host, '/api/create-page', create);
  const copied = await send(host, '/api/duplicate-path', duplicate);
  const copiedAgain = await send(host, '/api/duplicate-path', duplicate);
  const reused = await send(host, '/api/create-page', { ...create, path: 'Other.md' });
  const otherAgent = await send(host, '/api/duplicate-path', { ...duplicate, agentId: 'agent-b' });

  expect(created.status).toBe(200);
  expect(createdAgain).toEqual(created);
  expect(copiedAgain).toEqual(copied);
  expect(reused).toMatchObject({
    status: 409,
    body: { type: 'urn:openknowledge:error:idempotency-key-reused', committed: false },
  });
  expect(otherAgent).toMatchObject({
    status: 409,
    body: { type: 'urn:openknowledge:error:idempotency-key-reused' },
  });
  expect((await readdir(folder)).filter((name) => name.startsWith('Untitled'))).toEqual([
    'Untitled.md',
  ]);
  expect(await copies(folder)).toEqual(['Note copy.md']);
});
