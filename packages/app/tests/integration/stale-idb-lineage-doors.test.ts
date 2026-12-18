import './idb-preload';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import {
  createClientPersistence,
  UNKNOWN_BRANCH_SENTINEL,
} from '../../src/editor/client-persistence';
import { ProviderPool } from '../../src/editor/provider-pool.test-helper';
import { localBrainScope } from '../../src/editor/stored-names.test-helper';
import {
  awaitFileWatcherIndexed,
  createTestServer,
  getServerState,
  pollUntil,
  seedPoolServerInstanceId,
  wait,
} from './test-harness';

const FIXTURE_V1 = `# Lineage Fixture

Stable paragraph: shared marker LINEAGE-ALPHA.

## Session One Section

Paragraph with marker LINEAGE-V1-ONLY that the rewrite removes.
`;

const FIXTURE_V2 = `# Lineage Fixture

Stable paragraph: shared marker LINEAGE-ALPHA.

## Session Two Section

Paragraph with marker LINEAGE-V2-ONLY introduced by the rewrite.
`;

function countOccurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

async function readPersistedYtext(documentPath: string, serverInstanceId: string): Promise<string> {
  const doc = new Y.Doc();
  const persistence = createClientPersistence({
    storageScope: localBrainScope(),
    branch: UNKNOWN_BRANCH_SENTINEL,
    serverInstanceId,
    documentPath,
    doc,
  });
  try {
    await persistence.whenSynced;
    return doc.getText('source').toString();
  } finally {
    await persistence.destroy();
    doc.destroy();
  }
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()?.();
  }
});

describe('client-persisted state meets a re-seeded doc lineage (deferred-attach door)', () => {
  test('an instance id learned after sync must not hydrate a stale lineage into the live doc', async () => {
    const server = await createTestServer();
    cleanups.push(() => server.cleanup());

    const documentPath = `lineage-deferred-${crypto.randomUUID()}.md`;
    const filePath = join(server.contentDir, documentPath);
    writeFileSync(filePath, FIXTURE_V1, 'utf-8');
    await awaitFileWatcherIndexed(server, documentPath);

    const pool = new ProviderPool(3, `ws://127.0.0.1:${server.port}/collab`);
    cleanups.push(() => pool.dispose());
    const serverInstanceId = await seedPoolServerInstanceId(server, pool);

    pool.open(documentPath);
    pool.setActive(documentPath);
    await pollUntil(() => pool.getActive()?.provider.isSynced === true, 15_000, 50);
    await pollUntil(() => pool.getActive()?.provider.unsyncedChanges === 0, 15_000, 50);
    const session1Text = pool.getActive()?.provider.document.getText('source').toString() ?? '';
    expect(countOccurrences(session1Text, 'LINEAGE-ALPHA')).toBe(1);
    expect(countOccurrences(session1Text, 'LINEAGE-V1-ONLY')).toBe(1);

    await pollUntil(
      async () =>
        countOccurrences(
          await readPersistedYtext(documentPath, serverInstanceId),
          'LINEAGE-V1-ONLY',
        ) > 0,
      10_000,
      100,
    );

    pool.close(documentPath);

    rmSync(filePath);
    await pollUntil(
      () =>
        getServerState(server, documentPath) === null &&
        server.readLineage(documentPath) === undefined,
      20_000,
      100,
    );
    writeFileSync(filePath, FIXTURE_V2, 'utf-8');
    await awaitFileWatcherIndexed(server, documentPath);

    pool.setExpectedServerInstanceId(null);

    pool.open(documentPath);
    pool.setActive(documentPath);
    await pollUntil(() => pool.getActive()?.provider.isSynced === true, 15_000, 50);
    await pollUntil(() => pool.getActive()?.provider.unsyncedChanges === 0, 15_000, 50);

    const clientYtext = (): string =>
      pool.getActive()?.provider.document.getText('source').toString() ?? '';
    const serverYtext = (): string => getServerState(server, documentPath)?.ytext.toString() ?? '';

    const preAttachText = clientYtext();
    expect(countOccurrences(preAttachText, 'LINEAGE-ALPHA')).toBe(1);
    expect(countOccurrences(preAttachText, 'LINEAGE-V1-ONLY')).toBe(0);
    expect(countOccurrences(preAttachText, 'LINEAGE-V2-ONLY')).toBe(1);

    await seedPoolServerInstanceId(server, pool);

    await pollUntil(() => (pool.getActive()?.persistence ?? null) !== null, 15_000, 50);
    await pool.getActive()?.persistence?.whenSynced;
    await pollUntil(() => pool.getActive()?.provider.isSynced === true, 15_000, 50);
    await pollUntil(() => pool.getActive()?.provider.unsyncedChanges === 0, 15_000, 50);
    await wait(500);

    const clientText = clientYtext();
    expect(countOccurrences(clientText, 'LINEAGE-ALPHA')).toBe(1);
    expect(countOccurrences(clientText, 'LINEAGE-V1-ONLY')).toBe(0);
    expect(countOccurrences(clientText, 'LINEAGE-V2-ONLY')).toBe(1);

    await pollUntil(() => clientYtext().length > 0 && clientYtext() === serverYtext(), 10_000, 100);
    expect(clientYtext()).toBe(FIXTURE_V2);
    expect(countOccurrences(serverYtext(), 'LINEAGE-ALPHA')).toBe(1);

    await server.settleLocalFiles();
    const diskContent = readFileSync(filePath, 'utf-8');
    expect(countOccurrences(diskContent, 'LINEAGE-ALPHA')).toBe(1);
    expect(countOccurrences(diskContent, 'LINEAGE-V1-ONLY')).toBe(0);
    expect(countOccurrences(diskContent, 'LINEAGE-V2-ONLY')).toBe(1);
  }, 120_000);
});

describe('client-persisted state meets a re-seeded doc lineage (fresh-pool rejoin door)', () => {
  test('a brand-new pool reopening a doc the server unloaded and re-seeded shows the disk content exactly once', async () => {
    const server = await createTestServer();
    cleanups.push(() => server.cleanup());

    const documentPath = `lineage-freshpool-${crypto.randomUUID()}.md`;
    const filePath = join(server.contentDir, documentPath);
    writeFileSync(filePath, FIXTURE_V1, 'utf-8');
    await awaitFileWatcherIndexed(server, documentPath);

    const wsUrl = `ws://127.0.0.1:${server.port}/collab`;

    const poolA = new ProviderPool(3, wsUrl);
    cleanups.push(() => poolA.dispose());
    const serverInstanceId = await seedPoolServerInstanceId(server, poolA);
    poolA.open(documentPath);
    poolA.setActive(documentPath);
    await pollUntil(() => poolA.getActive()?.provider.isSynced === true, 15_000, 50);
    await pollUntil(() => poolA.getActive()?.provider.unsyncedChanges === 0, 15_000, 50);
    const session1Text = poolA.getActive()?.provider.document.getText('source').toString() ?? '';
    expect(countOccurrences(session1Text, 'LINEAGE-ALPHA')).toBe(1);
    expect(countOccurrences(session1Text, 'LINEAGE-V1-ONLY')).toBe(1);

    await pollUntil(
      async () =>
        countOccurrences(
          await readPersistedYtext(documentPath, serverInstanceId),
          'LINEAGE-V1-ONLY',
        ) > 0,
      10_000,
      100,
    );

    poolA.dispose();

    rmSync(filePath);
    await pollUntil(
      () =>
        getServerState(server, documentPath) === null &&
        server.readLineage(documentPath) === undefined,
      20_000,
      100,
    );
    writeFileSync(filePath, FIXTURE_V2, 'utf-8');
    await awaitFileWatcherIndexed(server, documentPath);

    const poolB = new ProviderPool(3, wsUrl);
    cleanups.push(() => poolB.dispose());
    await seedPoolServerInstanceId(server, poolB);
    poolB.open(documentPath);
    poolB.setActive(documentPath);
    await pollUntil(() => poolB.getActive()?.provider.isSynced === true, 15_000, 50);
    await pollUntil(() => poolB.getActive()?.provider.unsyncedChanges === 0, 15_000, 50);
    await wait(500);

    const clientYtext = (): string =>
      poolB.getActive()?.provider.document.getText('source').toString() ?? '';
    const serverYtext = (): string => getServerState(server, documentPath)?.ytext.toString() ?? '';

    const clientText = clientYtext();
    expect(countOccurrences(clientText, 'LINEAGE-ALPHA')).toBe(1);
    expect(countOccurrences(clientText, 'LINEAGE-V1-ONLY')).toBe(0);
    expect(countOccurrences(clientText, 'LINEAGE-V2-ONLY')).toBe(1);

    await pollUntil(() => clientYtext().length > 0 && clientYtext() === serverYtext(), 10_000, 100);
    expect(clientYtext()).toBe(FIXTURE_V2);
    expect(countOccurrences(serverYtext(), 'LINEAGE-ALPHA')).toBe(1);

    await server.settleLocalFiles();
    const diskContent = readFileSync(filePath, 'utf-8');
    expect(countOccurrences(diskContent, 'LINEAGE-ALPHA')).toBe(1);
    expect(countOccurrences(diskContent, 'LINEAGE-V1-ONLY')).toBe(0);
    expect(countOccurrences(diskContent, 'LINEAGE-V2-ONLY')).toBe(1);
  }, 120_000);
});
