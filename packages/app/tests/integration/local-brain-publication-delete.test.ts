import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { publicationArtifactPrefix } from '../../../daemon/src/publication-artifact.test-helper.ts';
import { readListedDocumentNames } from '../brain-listing.test-helper';
import {
  agentWriteMdRequest,
  createInspectableServer,
  type InspectableServer,
  pollUntil,
} from './test-harness';

const userDeletion = vi.hoisted(() => ({
  armed: undefined as { readonly file: string; readonly when: 'writing' | 'landed' } | undefined,
}));

vi.mock('@inkeep/openknowledge-server', async (importOriginal) => {
  const server = await importOriginal<typeof import('@inkeep/openknowledge-server')>();
  return {
    ...server,
    tracedWriteFile: async (...args: Parameters<typeof server.tracedWriteFile>) => {
      await server.tracedWriteFile(...args);
      const [path] = args;
      const armed = userDeletion.armed;
      if (
        armed?.when === 'writing' &&
        basename(path).startsWith(publicationArtifactPrefix(armed.file, 'draft'))
      ) {
        userDeletion.armed = undefined;
        rmSync(join(dirname(path), armed.file));
      }
    },
    tracedRename: async (...args: Parameters<typeof server.tracedRename>) => {
      await server.tracedRename(...args);
      const [, to] = args;
      const armed = userDeletion.armed;
      if (armed?.when === 'landed' && basename(to) === armed.file) {
        userDeletion.armed = undefined;
        rmSync(to);
      }
    },
    tracedExchange: async (...args: Parameters<typeof server.tracedExchange>) => {
      const swapped = await server.tracedExchange(...args);
      const [, to] = args;
      const armed = userDeletion.armed;
      if (swapped && armed?.when === 'landed' && basename(to) === armed.file) {
        userDeletion.armed = undefined;
        rmSync(to);
      }
      return swapped;
    },
  };
});

const SEEN = `# Launch tracker

Row the user saw before deleting the file.
`;

const WRITTEN = `# Launch tracker

Row an agent wrote while the user was deleting the file.
`;

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  userDeletion.armed = undefined;
  while (cleanups.length > 0) await cleanups.pop()?.();
}, 60_000);

async function isListed(port: number, documentPath: string): Promise<boolean> {
  return (await readListedDocumentNames(port)).includes(documentPath);
}

async function conflictReasons(server: InspectableServer): Promise<string[]> {
  const db = server.localBrain?.project.db;
  if (db === undefined) throw new Error('server booted without a local project');
  return (await db.query<{ reason: string }>('SELECT reason FROM conflict_record')).rows.map(
    (row) => row.reason,
  );
}

async function pendingPublications(server: InspectableServer): Promise<number> {
  const db = server.localBrain?.project.db;
  if (db === undefined) throw new Error('server booted without a local project');
  return (
    await db.query(
      'SELECT 1 FROM local_projection_obligations WHERE settled_at IS NULL AND superseded_by IS NULL',
    )
  ).rows.length;
}

async function startWithPublishedDocument(): Promise<{
  server: InspectableServer;
  documentPath: string;
  filePath: string;
}> {
  const server = await createInspectableServer();
  cleanups.push(() => server.shutdown());
  const documentPath = `publication-delete-${randomUUID()}.md`;
  const filePath = join(server.contentDir, documentPath);
  writeFileSync(filePath, SEEN, 'utf-8');
  await pollUntil(() => isListed(server.port, documentPath), 20_000, 50, 'the document listed');
  await pollUntil(
    async () => (await pendingPublications(server)) === 0,
    10_000,
    25,
    'the document published',
  );
  return { server, documentPath, filePath };
}

async function writeThroughAgent(server: InspectableServer, documentPath: string): Promise<void> {
  const res = await agentWriteMdRequest(server.port, {
    documentPath,
    markdown: WRITTEN,
    position: 'replace',
    agentId: 'publication-delete',
  });
  expect(res.status).toBe(200);
}

describe('a local brain file the user deletes while an agent write is published', () => {
  test('stays deleted and its document is removed when the write had already landed', async () => {
    const { server, documentPath, filePath } = await startWithPublishedDocument();
    userDeletion.armed = { file: basename(filePath), when: 'landed' };
    await writeThroughAgent(server, documentPath);
    await pollUntil(() => userDeletion.armed === undefined, 10_000, 25, 'the user deletion');

    await pollUntil(
      async () => !(await isListed(server.port, documentPath)),
      10_000,
      50,
      'the document removed after its file was deleted',
    );
    await pollUntil(
      async () => (await pendingPublications(server)) === 0,
      10_000,
      25,
      'the deletion settled',
    );
    expect(existsSync(filePath)).toBe(false);
    expect(await conflictReasons(server)).toEqual([]);
  }, 60_000);

  test('comes back with the write and records no conflict when the write had not reached the file', async () => {
    const { server, documentPath, filePath } = await startWithPublishedDocument();
    userDeletion.armed = { file: basename(filePath), when: 'writing' };
    await writeThroughAgent(server, documentPath);
    await pollUntil(() => userDeletion.armed === undefined, 10_000, 25, 'the user deletion');

    await pollUntil(
      async () => existsSync(filePath) && readFileSync(filePath, 'utf-8') === WRITTEN,
      10_000,
      50,
      'the file recreated with the agent write it never showed',
    );
    await pollUntil(
      async () => (await pendingPublications(server)) === 0,
      10_000,
      25,
      'the recreated file settled',
    );
    expect(await isListed(server.port, documentPath)).toBe(true);
    expect(await conflictReasons(server)).toEqual([]);
  }, 60_000);
});
