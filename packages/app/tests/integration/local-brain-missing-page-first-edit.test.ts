import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HocuspocusProvider } from '@hocuspocus/provider';
import type { Extension } from '@hocuspocus/server';
import { LINEAGE_EPOCH_KEY } from '@inkeep/openknowledge-core';
import { afterEach, describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { ProviderPool } from '../../src/editor/provider-pool.test-helper';
import { diskContent } from './disk-content.test-helper';
import {
  createInspectableServer,
  createTestClient,
  dbOf,
  type InspectableServer,
  pollUntil,
  seedPoolServerInstanceId,
  type TestClient,
} from './test-harness';

const TEST_TIMEOUT_MS = 60_000;
const cleanups: Array<() => unknown> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
}, 60_000);

function tempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function bootLocal(): Promise<InspectableServer> {
  const contentDir = tempDir('ok-first-edit-');
  writeFileSync(join(contentDir, '.gitignore'), 'ignored/\n');
  const server = await createInspectableServer({ contentDir, keepContentDir: true });
  cleanups.push(() => server.shutdown());
  return server;
}

function registered(server: InspectableServer, documentPath: string): boolean {
  const brain = server.localBrain;
  if (brain === undefined) throw new Error('server booted without a local project');
  return brain.storage.docRegistry.idForPath(documentPath) !== undefined;
}

function typeKeystrokes(fragment: Y.XmlFragment, text: string): void {
  const paragraph = new Y.XmlElement('paragraph');
  const content = new Y.XmlText();
  paragraph.insert(0, [content]);
  fragment.push([paragraph]);
  for (const [index, character] of [...text].entries()) content.insert(index, character);
}

async function openEditor(
  server: InspectableServer,
  documentPath: string,
): Promise<{ client: TestClient; closes: () => number }> {
  const client = await createTestClient(server.port, documentPath, {
    skipInvariantWatcher: true,
    resetOnCleanup: false,
    createOnStoreBacked: false,
  });
  cleanups.push(() => client.cleanup());
  let closes = 0;
  client.provider.on('close', () => {
    closes += 1;
  });
  return { client, closes: () => closes };
}

async function openEditorUntilAnswered(
  server: InspectableServer,
  documentPath: string,
): Promise<{ fragment: Y.XmlFragment; refused: () => boolean }> {
  const doc = new Y.Doc();
  const provider = new HocuspocusProvider({
    token: JSON.stringify({ clientConnectionType: 'browser' }),
    url: `ws://127.0.0.1:${server.port}/collab`,
    name: documentPath,
    document: doc,
  });
  cleanups.push(() => {
    provider.destroy();
    doc.destroy();
  });
  let refused = false;
  const refuse = (): void => {
    refused = true;
  };
  provider.on('authenticationFailed', refuse);
  provider.on('close', refuse);
  await pollUntil(
    () => provider.isSynced || refused,
    10_000,
    25,
    `the server to answer the editor of ${documentPath}`,
  );
  return { fragment: doc.getXmlFragment('default'), refused: () => refused };
}

describe('typing into a page that does not exist yet in a local brain', () => {
  test(
    'viewing creates nothing, and the first keystrokes create, register and persist the page',
    async () => {
      let server = await bootLocal();
      const documentPath = `graph-create-${randomUUID()}.md`;
      const pool = new ProviderPool(3, `ws://127.0.0.1:${server.port}/collab`);
      cleanups.push(() => pool.dispose());
      await seedPoolServerInstanceId(server, pool);
      pool.open(documentPath);
      pool.setActive(documentPath);
      await pollUntil(() => pool.getActive()?.provider.isSynced === true, 10_000, 25);
      await pollUntil(
        () => pool.getActive()?.provider.unsyncedChanges === 0,
        10_000,
        25,
        'the server to accept the viewer sync',
      );
      expect(registered(server, documentPath)).toBe(false);
      expect(existsSync(join(server.contentDir, documentPath))).toBe(false);

      const document = pool.getActive()?.provider.document;
      if (!document) throw new Error('active provider missing');
      typeKeystrokes(document.getXmlFragment('default'), 'Created from the graph');
      await pollUntil(
        () => pool.getActive()?.provider.unsyncedChanges === 0,
        10_000,
        25,
        'the server to accept every keystroke',
      );

      expect(await diskContent(server, documentPath, ['Created from the graph'])).toBe(
        'Created from the graph\n',
      );
      expect(registered(server, documentPath)).toBe(true);
      const epoch = server.localBrain?.storage.docRegistry.currentEpochForPath(documentPath);
      await pollUntil(
        () => document.getMap('lifecycle').get(LINEAGE_EPOCH_KEY) === epoch,
        5_000,
        25,
        'the editor to learn the new page lineage',
      );

      server = await server.gracefulRestartOnSamePort();
      cleanups.push(() => server.shutdown());
      await pollUntil(() => pool.getActive()?.provider.isSynced === true, 10_000, 25);
      await pool.awaitMismatchSettled();
      await pollUntil(
        () =>
          pool.getActive()?.provider.document.getText('source').toString() ===
          'Created from the graph\n',
        10_000,
        25,
        'the restarted server to serve the persisted page',
      );
      expect(pool.getActive()?.provider.document.getMap('lifecycle').get(LINEAGE_EPOCH_KEY)).toBe(
        epoch,
      );
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'two editors typing into the same missing page create it once and keep both edits',
    async () => {
      const server = await bootLocal();
      const documentPath = `shared-missing-${randomUUID()}.md`;
      const first = await openEditor(server, documentPath);
      const second = await openEditor(server, documentPath);

      typeKeystrokes(first.client.fragment, 'First editor line');
      typeKeystrokes(second.client.fragment, 'Second editor line');
      for (const { client } of [first, second])
        await pollUntil(
          () => !client.provider.hasUnsyncedChanges,
          10_000,
          25,
          'the server to accept both editors',
        );

      const disk = await diskContent(server, documentPath, [
        'First editor line',
        'Second editor line',
      ]);
      await pollUntil(
        () => first.client.ytext.toString() === second.client.ytext.toString(),
        5_000,
        25,
        'both editors to converge',
      );
      expect(first.client.ytext.toString()).toBe(disk);
      expect(first.closes() + second.closes()).toBe(0);
      expect(registered(server, documentPath)).toBe(true);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'the page creation is recorded under the writer of its first keystrokes',
    async () => {
      const server = await bootLocal();
      const documentPath = `attributed-${randomUUID()}.md`;
      const { client } = await openEditor(server, documentPath);
      typeKeystrokes(client.fragment, 'Attributed first edit');
      await diskContent(server, documentPath, ['Attributed first edit']);

      const db = dbOf(server);
      const [doc] = (
        await db.query<{ doc_id: string }>('SELECT doc_id FROM docs WHERE name = $1', [
          documentPath,
        ])
      ).rows;
      if (!doc) throw new Error(`${documentPath} was not registered`);
      const creations = (
        await db.query<{ principal_id: string | null; session: string }>(
          "SELECT principal_id, session FROM catalog_events WHERE doc_id = $1 AND op = 'create'",
          [doc.doc_id],
        )
      ).rows;
      const keystrokes = (
        await db.query<{ principal_id: string | null; session: string }>(
          'SELECT principal_id, session FROM doc_updates WHERE doc_id = $1 ORDER BY seq',
          [doc.doc_id],
        )
      ).rows;
      expect(creations).toHaveLength(1);
      expect(creations[0]?.principal_id).toEqual(expect.any(String));
      expect(keystrokes[0]).toEqual(creations[0]);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'names the brain ignores or reserves are refused rather than created',
    async () => {
      const server = await bootLocal();
      for (const documentPath of [
        `ignored/page-${randomUUID()}.md`,
        `.openknowledge/page-${randomUUID()}.md`,
        `.git/page-${randomUUID()}.md`,
      ]) {
        const { fragment, refused } = await openEditorUntilAnswered(server, documentPath);
        typeKeystrokes(fragment, 'Must not become a page');
        await pollUntil(refused, 10_000, 25, `the server to refuse ${documentPath}`);
        expect(registered(server, documentPath)).toBe(false);
        expect(existsSync(join(server.contentDir, documentPath))).toBe(false);
      }
    },
    TEST_TIMEOUT_MS,
  );

  test(
    "an editor holding another page's state cannot turn a missing page into a copy of it",
    async () => {
      const server = await bootLocal();
      const existing = `existing-${randomUUID()}.md`;
      writeFileSync(join(server.contentDir, existing), '# Existing page\n');
      const source = await openEditor(server, existing);
      await pollUntil(
        () => source.client.ytext.toString() === '# Existing page\n',
        10_000,
        25,
        'the existing page to load',
      );
      const documentPath = `stale-replica-${randomUUID()}.md`;
      const { client, closes } = await openEditor(server, documentPath);
      Y.applyUpdate(client.doc, Y.encodeStateAsUpdate(source.client.doc));
      await pollUntil(() => closes() > 0, 10_000, 25, 'the server to refuse the stale state');
      expect(registered(server, documentPath)).toBe(false);
      expect(existsSync(join(server.contentDir, documentPath))).toBe(false);
    },
    TEST_TIMEOUT_MS,
  );

  test(
    'an editor without edit permission cannot create the page',
    async () => {
      const server = await bootLocal();
      const documentPath = `read-only-${randomUUID()}.md`;
      const readOnly: Extension = {
        async onAuthenticate(payload) {
          if (payload.documentName === documentPath) payload.connectionConfig.readOnly = true;
        },
      };
      server.hocuspocus.configuration.extensions.push(readOnly);
      const { client, closes } = await openEditor(server, documentPath);
      typeKeystrokes(client.fragment, 'Read-only keystrokes');
      await pollUntil(() => closes() > 0, 10_000, 25, 'the server to refuse the edit');
      expect(registered(server, documentPath)).toBe(false);
      expect(existsSync(join(server.contentDir, documentPath))).toBe(false);
    },
    TEST_TIMEOUT_MS,
  );
});
