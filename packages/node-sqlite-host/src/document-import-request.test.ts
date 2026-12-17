import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { type BrainRuntime, createBrainRuntime } from '@inkeep/openknowledge-server/brain-runtime';
import { ARCHIVE_OFF } from '@inkeep/openknowledge-sqlite-storage/archive/archive-mode';
import {
  applyMigrationBundle,
  createBrainStorageProviders,
  migrations,
  type NodeBrainDb,
  openNodeSqliteDb,
} from '@inkeep/openknowledge-sqlite-storage/node-storage';
import { afterEach, expect, test } from 'vitest';
import { localTokenResolver } from './token-resolver.ts';

const BRAIN_ID = '62345678-1234-4234-8234-123456789012';
const TOKEN = 'import-request-secret';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function startNamedBrain(): Promise<BrainRuntime> {
  const directory = await mkdtemp(join(tmpdir(), 'ok-import-request-'));
  let db: NodeBrainDb | undefined;
  cleanups.push(async () => {
    db?.close();
    await rm(directory, { recursive: true, force: true });
  });
  db = openNodeSqliteDb(join(directory, 'project.sqlite'));
  await applyMigrationBundle(db, migrations);
  const storage = await createBrainStorageProviders({
    archive: ARCHIVE_OFF,
    db,
    brainId: BRAIN_ID,
    holderId: BRAIN_ID,
  });
  const runtime = await createBrainRuntime({
    websiteTransport: { fetch: globalThis.fetch },

    projectId: BRAIN_ID,
    acceptLocalAlias: true,
    storage,
    serverInstanceId: BRAIN_ID,
    maxResidentDocuments: 64,
    principalResolver: localTokenResolver(TOKEN, 'import-person'),
  });
  cleanups.push(() => runtime.destroy());
  return runtime;
}

function post(runtime: BrainRuntime, path: string, json: unknown): Promise<Response> {
  return Promise.resolve(
    runtime.httpApi(
      new Request(`http://project.test/v1/brains/local/${path}`, {
        method: 'POST',
        headers: {
          'openknowledge-connection-type': 'cli',
          authorization: `Bearer ${TOKEN}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify(json),
      }),
    ),
  );
}

function holdsPage(runtime: BrainRuntime, documentPath: DocumentPath): boolean {
  return runtime.application.docRegistry.idForPath(documentPath) !== undefined;
}

test('a brain that takes no upload requests refuses an import that answers one, and writes nothing', async () => {
  const runtime = await startNamedBrain();
  const base64 = Buffer.from('# Brief\n').toString('base64');

  const answering = await post(runtime, 'files/import', {
    path: 'briefs/brief.md',
    base64,
    uploadRequestId: randomUUID(),
    channel: 'upload_page',
  });
  expect(answering.status).toBe(501);
  expect(await answering.json()).toMatchObject({ code: 'NOT_IMPLEMENTED' });
  expect(holdsPage(runtime, storedDocumentPath('briefs/brief.md'))).toBe(false);

  const plain = await post(runtime, 'files/import', { path: 'briefs/brief.md', base64 });
  expect(plain.status).toBe(201);
  expect(await plain.json()).toMatchObject({
    kind: 'document',
    path: 'briefs/brief.md',
    id: expect.any(String),
  });
  expect(holdsPage(runtime, storedDocumentPath('briefs/brief.md'))).toBe(true);
});

test('a keyed import replays the original resource and status after the document changes', async () => {
  const runtime = await startNamedBrain();
  const path = 'briefs/replay.md';
  const base64 = Buffer.from('# Original\n').toString('base64');
  const create = { path, base64, idempotencyKey: randomUUID() };
  const reuse = { ...create, idempotencyKey: randomUUID() };
  const made = await post(runtime, 'files/import', create);
  expect(made.status, await made.clone().text()).toBe(201);
  const original = (await made.json()) as { id: string };
  expect(original).toMatchObject({ kind: 'document', path, id: expect.any(String) });
  const found = await post(runtime, 'files/import', reuse);
  expect(found.status, await found.clone().text()).toBe(200);
  const existing = await found.json();
  expect(existing).toMatchObject({ id: original.id, path });
  const edited = await post(runtime, `documents/${original.id}/content/write`, {
    content: 'More.\n',
    mode: 'append',
  });
  expect(edited.status, await edited.clone().text()).toBe(200);
  const retriedCreate = await post(runtime, 'files/import', create);
  expect(retriedCreate.status).toBe(201);
  expect(await retriedCreate.json()).toEqual(original);
  const retriedReuse = await post(runtime, 'files/import', reuse);
  expect(retriedReuse.status).toBe(200);
  expect(await retriedReuse.json()).toEqual(existing);
  const different = await post(runtime, 'files/import', { ...create, path: 'briefs/other.md' });
  expect(different.status).toBe(409);
  expect(holdsPage(runtime, storedDocumentPath('briefs/other.md'))).toBe(false);
  expect(holdsPage(runtime, storedDocumentPath('briefs/replay-1.md'))).toBe(false);
  const fresh = await post(runtime, 'files/import', { path, base64 });
  expect(fresh.status).toBe(201);
  expect(await fresh.json()).toMatchObject({ kind: 'document', path: 'briefs/replay-1.md' });
});

test('document create requires explicit content and permits an empty document', async () => {
  const runtime = await startNamedBrain();
  const path = 'briefs/empty.md';
  const missing = await post(runtime, 'documents', { path });
  expect(missing.status, await missing.clone().text()).toBe(400);
  expect(holdsPage(runtime, storedDocumentPath('briefs/empty.md'))).toBe(false);
  const empty = await post(runtime, 'documents', { path, content: '' });
  expect(empty.status, await empty.clone().text()).toBe(201);
  expect(await empty.json()).toMatchObject({ document: { kind: 'document', path, size: 0 } });
});

test.each(['alias.md', 'alias.MD'])(
  'both writes follow folder links while a link at %s holds its name',
  async (alias) => {
    const runtime = await startNamedBrain();
    const registry = runtime.application.docRegistry;
    const attribution = { actor: 'import-person', session: 'destinations', summary: undefined };
    const content = '# Source\n';
    const base64 = Buffer.from(content).toString('base64');
    const source = await post(runtime, 'documents', { path: 'docs/source.md', content });
    expect(source.status, await source.clone().text()).toBe(201);
    for (const [path, target] of [
      ['shortcut', 'docs'],
      [`docs/${alias}`, 'source.md'],
    ] as const)
      expect(await registry.createSymlink?.({ path, target, attribution })).toMatchObject({
        ok: true,
      });

    const created = await post(runtime, 'documents', { path: 'shortcut/sub/new.md', content });
    expect(created.status, await created.clone().text()).toBe(201);
    expect(await created.json()).toMatchObject({ document: { path: 'docs/sub/new.md' } });

    const path = `shortcut/${alias}`;
    const variant = alias === 'alias.md' ? 'alias.MD' : 'alias.md';
    const clash = await post(runtime, 'files/import', { path: `shortcut/${variant}`, base64 });
    expect.soft(clash.status).toBe(409);
    expect.soft(await clash.json()).toMatchObject({
      code: 'NAME_COLLISION',
      data: { clashesWith: `docs/${alias}` },
    });
    const taken = await post(runtime, 'documents', { path, content });
    expect(taken.status, await taken.clone().text()).toBe(409);
    for (const status of [201, 200]) {
      const imported = await post(runtime, 'files/import', { path, base64 });
      expect(imported.status, await imported.clone().text()).toBe(status);
      expect(await imported.json()).toMatchObject({
        kind: 'document',
        path: `docs/${alias.replace('alias', 'alias-1')}`,
      });
    }
    expect(registry.symlinkAt?.(`docs/${alias}`)).toBeDefined();
    expect(holdsPage(runtime, storedDocumentPath('docs/alias.md'))).toBe(false);
  },
);

test.each(['documents', 'files/import'])(
  '%s refuses invalid paths before following folder links',
  async (route) => {
    const runtime = await startNamedBrain();
    const registry = runtime.application.docRegistry;
    const attribution = { actor: 'import-person', session: 'destinations', summary: undefined };
    const source = await post(runtime, 'documents', {
      path: 'team/docs/source.md',
      content: 'Source',
    });
    expect(source.status).toBe(201);
    expect(
      await registry.createSymlink?.({ path: 'shortcut', target: 'team/docs', attribution }),
    ).toMatchObject({ ok: true });
    expect(registry.resolveLinkedPath?.('shortcut')).toBe('team/docs');
    const input = route === 'documents' ? { content: 'a' } : { base64: 'YQ==' };
    for (const path of [
      'shortcut/../notes.md',
      '/shortcut/notes.md',
      'shortcut/./notes.md',
      'shortcut//notes.md',
    ]) {
      const response = await post(runtime, route, { path, ...input });
      expect.soft(response.status, path).toBe(400);
    }
    expect(holdsPage(runtime, storedDocumentPath('team/notes.md'))).toBe(false);
    expect(holdsPage(runtime, storedDocumentPath('team/docs/notes.md'))).toBe(false);
  },
);

test('a document in the parent path blocks both writes without leaving folders behind', async () => {
  const runtime = await startNamedBrain();
  const source = await post(runtime, 'documents', { path: 'parent.md', content: 'Source' });
  expect(source.status, await source.clone().text()).toBe(201);
  const path = 'parent.md/nested/new.md';
  const create = await post(runtime, 'documents', { path, content: '' });
  expect(create.status, await create.clone().text()).toBe(409);
  const imported = await post(runtime, 'files/import', { path, base64: 'YQ==' });
  expect(imported.status, await imported.clone().text()).toBe(409);
  for (const response of [create, imported])
    expect(await response.json()).toMatchObject({
      code: 'NOT_A_FOLDER',
    });
  expect(runtime.application.docRegistry.folderGraph().map((folder) => folder.path)).toEqual(['']);
});
