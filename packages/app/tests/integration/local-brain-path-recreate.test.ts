import { randomUUID } from 'node:crypto';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { isDocumentListed } from '../brain-listing.test-helper';
import {
  createInspectableServer,
  createTestClient,
  type InspectableServer,
  pollUntil,
} from './test-harness';

const DELETED = `# Launch tracker

Row that only the deleted document has: DELETED-DOCUMENT-ONLY.
`;

const SUCCESSOR = `# Launch tracker

Row that only the new document has: NEW-DOCUMENT-ONLY.
`;

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
}, 60_000);

async function publicationsSettle(server: InspectableServer, what: string): Promise<void> {
  const db = server.localBrain?.project.db;
  if (db === undefined) throw new Error('server booted without a local project');
  await pollUntil(
    async () =>
      (
        await db.query(
          'SELECT 1 FROM local_projection_obligations WHERE settled_at IS NULL AND superseded_by IS NULL',
        )
      ).rows.length === 0,
    10_000,
    25,
    what,
  );
}

async function startLocalBrainServer(): Promise<InspectableServer> {
  const server = await createInspectableServer();
  cleanups.push(() => server.shutdown());
  return server;
}

describe('a file recreated at its path while the deleted document is still being unloaded (local brain)', () => {
  test.each([
    ['new content', SUCCESSOR],
    ['the deleted content', DELETED],
  ])(
    'is listed and served as a new document when it holds %s',
    async (_, recreated) => {
      const server = await startLocalBrainServer();
      const brain = server.localBrain;
      if (brain === undefined) throw new Error('server booted without a local project');
      const documentPath = `path-recreate-${randomUUID()}.md`;
      const filePath = join(server.contentDir, documentPath);
      writeFileSync(filePath, DELETED, 'utf-8');
      await pollUntil(
        () => isDocumentListed(server.port, documentPath),
        20_000,
        50,
        'the first document',
      );
      await publicationsSettle(server, 'the first document to be published');
      const deletedId = brain.storage.docRegistry.idForPath(documentPath);
      expect(deletedId).toBeDefined();

      let listedWhileUnloading: boolean | undefined;
      server.beforeResidentUnload((name) => {
        if (name === documentPath && listedWhileUnloading === undefined) {
          listedWhileUnloading = brain.storage.docRegistry.idForPath(documentPath) !== undefined;
          writeFileSync(filePath, recreated, 'utf-8');
        }
      });

      rmSync(filePath);
      await pollUntil(
        () => listedWhileUnloading !== undefined,
        20_000,
        25,
        'the deletion to reach the server',
      );
      expect(listedWhileUnloading).toBe(false);
      await pollUntil(
        () => isDocumentListed(server.port, documentPath),
        10_000,
        25,
        'the recreated document listed',
      );
      expect(brain.storage.docRegistry.idForPath(documentPath)).not.toBe(deletedId);

      const reader = await createTestClient(server.port, documentPath);
      cleanups.push(() => reader.cleanup());
      expect(reader.ytext.toString()).toBe(recreated);
      expect(readFileSync(filePath, 'utf-8')).toBe(recreated);
      await publicationsSettle(server, 'the deletion and the new document to be published');
      expect((await brain.project.db.query('SELECT 1 FROM conflict_record')).rows).toEqual([]);
    },
    60_000,
  );
});
