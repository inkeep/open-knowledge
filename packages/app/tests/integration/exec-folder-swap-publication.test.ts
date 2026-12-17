import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HocuspocusProvider } from '@hocuspocus/provider';
import type { Document } from '@hocuspocus/server';
import { connectFetchMcpClient } from '@inkeep/openknowledge-server/testing';
import { afterEach, expect, test } from 'vitest';
import * as Y from 'yjs';
import { identifiedLineageOfLoadedDoc } from '../../../server/src/doc-lineage-guard.ts';
import { runTeardownPhases } from '../stress/_helpers/teardown-fs.ts';
import {
  createInspectableServer,
  createTestClient,
  fetchDocumentContent,
  type InspectableServer,
} from './test-harness.ts';

const cleanups: Array<() => Promise<void> | void> = [];
const registerCleanup = (cleanup: () => Promise<void> | void) => {
  cleanups.push(cleanup);
};

afterEach(async () => {
  await runTeardownPhases(...cleanups.splice(0).reverse());
});

const SWAP = 'mv a t && mv b a && mv t b && echo x >> c.md';

type Answer = { readonly kind: 'synced' } | { readonly kind: 'refused'; readonly reason: string };

async function startSwapServer(): Promise<InspectableServer> {
  const contentDir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-folder-swap-')));
  registerCleanup(() => rmSync(contentDir, { recursive: true, force: true }));
  mkdirSync(join(contentDir, 'a'));
  mkdirSync(join(contentDir, 'b'));
  writeFileSync(join(contentDir, 'a', 'page.md'), 'A\n');
  writeFileSync(join(contentDir, 'b', 'page.md'), 'B\n');
  writeFileSync(join(contentDir, 'c.md'), 'c\n');
  const server = await createInspectableServer({ contentDir });
  registerCleanup(() => server.shutdown());
  return server;
}

function holdThirdResidentLookup(server: InspectableServer, documentPath: string) {
  const reached = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const loading = server.hocuspocus.loadingDocuments;
  const lookup = loading.get;
  let lookups = 0;
  loading.get = (key: string) => {
    const found = lookup.call(loading, key);
    if (key !== documentPath) return found;
    lookups += 1;
    if (lookups !== 3) return found;
    reached.resolve();
    return release.promise.then(() => found) as Promise<Document>;
  };
  registerCleanup(() => {
    Reflect.deleteProperty(loading, 'get');
  });
  registerCleanup(() => release.resolve());
  return { reached: reached.promise, release: () => release.resolve() };
}

async function folderOf(server: InspectableServer, docId: string | undefined): Promise<string[]> {
  const db = server.localBrain?.project.db;
  if (db === undefined) throw new Error('the store-backed host exposes no project database');
  const { rows } = await db.query<{ folder: string }>(
    'SELECT f.name AS folder FROM docs d JOIN folders f ON f.folder_id = d.parent_folder_id WHERE d.doc_id = ? AND d.deleted_at IS NULL',
    [docId],
  );
  return rows.map((row) => row.folder);
}

async function readContent(server: InspectableServer, path: string) {
  const response = await fetchDocumentContent(server.port, path);
  return {
    status: response.status,
    retryAfter: response.headers.get('retry-after'),
    body: (await response.json()) as unknown,
  };
}

function subscribe(server: InspectableServer, documentPath: string) {
  const doc = new Y.Doc();
  const provider = new HocuspocusProvider({
    token: JSON.stringify({ clientConnectionType: 'browser' }),
    url: `ws://127.0.0.1:${server.port}/collab`,
    name: documentPath,
    document: doc,
  });
  registerCleanup(() => {
    provider.destroy();
    doc.destroy();
  });
  const answer = new Promise<Answer>((resolve) => {
    provider.on('synced', ({ state }: { state: boolean }) => {
      if (state) resolve({ kind: 'synced' });
    });
    provider.on('authenticationFailed', ({ reason }: { reason: string }) =>
      resolve({ kind: 'refused', reason }),
    );
  });
  return { doc, answer };
}

test('a folder swap committed but not yet published neither serves nor attaches the old page under either name', async () => {
  const server = await startSwapServer();
  const registry = server.localBrain?.storage.docRegistry;
  if (registry === undefined) throw new Error('the store-backed host exposes no registry');
  const fromA = registry.idForPath('a/page.md');
  const fromB = registry.idForPath('b/page.md');
  expect(fromA).toEqual(expect.any(String));
  expect(fromB).toEqual(expect.any(String));
  expect(fromA).not.toBe(fromB);
  const tab = await createTestClient(server.port, 'a/page.md', {
    createOnStoreBacked: false,
    resetOnCleanup: false,
  });
  registerCleanup(() => tab.cleanup());
  expect(server.hocuspocus.documents.has('c.md')).toBe(false);

  const replay = holdThirdResidentLookup(server, 'c.md');
  const client = await connectFetchMcpClient(`http://127.0.0.1:${server.port}/brain-mcp`, fetch);
  registerCleanup(() => client.close());
  const executing = client.callTool({ name: 'exec', arguments: { command: SWAP } });
  registerCleanup(async () => {
    replay.release();
    await executing.then(
      () => undefined,
      () => undefined,
    );
  });
  await Promise.race([
    replay.reached,
    executing.then((result) => {
      throw new Error(
        `the exec settled before its committed write reached the replay hold: ${JSON.stringify(result)}`,
      );
    }),
  ]);

  expect(await folderOf(server, fromA)).toEqual(['b']);
  expect(await folderOf(server, fromB)).toEqual(['a']);
  expect(registry.idForPath('a/page.md')).toBe(fromA);
  expect(registry.idForPath('b/page.md')).toBe(fromB);

  const midHold = await readContent(server, 'a/page.md');
  expect(midHold).toMatchObject({
    status: 429,
    body: {
      code: 'BRAIN_BUSY',
      message: 'This document is being renamed or deleted.',
    },
  });
  expect(midHold.retryAfter).not.toBeNull();
  const fresh = [subscribe(server, 'a/page.md'), subscribe(server, 'b/page.md')];
  expect(await Promise.all(fresh.map(({ answer }) => answer))).toEqual([
    { kind: 'refused', reason: 'temporarily-unavailable' },
    { kind: 'refused', reason: 'temporarily-unavailable' },
  ]);

  replay.release();
  expect((await executing).isError).not.toBe(true);
  expect(registry.idForPath('a/page.md')).toBe(fromB);
  expect(registry.idForPath('b/page.md')).toBe(fromA);

  const published = await readContent(server, 'a/page.md');
  expect(published).toMatchObject({ status: 200, body: { content: 'B\n' } });
  const retry = subscribe(server, 'a/page.md');
  expect(await retry.answer).toEqual({ kind: 'synced' });
  expect(identifiedLineageOfLoadedDoc(retry.doc)?.docId).toBe(fromB);
  expect(retry.doc.getText('source').toString()).toBe('B\n');
});
