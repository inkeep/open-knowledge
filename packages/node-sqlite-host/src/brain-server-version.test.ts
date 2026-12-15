import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fetchWebsiteSkill } from '@inkeep/openknowledge-core/server';
import { localDocExtensions } from '@inkeep/openknowledge-server';
import { createBrainRuntime } from '@inkeep/openknowledge-server/brain-runtime';
import { ARCHIVE_OFF } from '@inkeep/openknowledge-sqlite-storage/archive/archive-mode';
import {
  applyLocalBrainMigrations,
  createBrainStorageProviders,
  openNodeSqliteDb,
} from '@inkeep/openknowledge-sqlite-storage/node-storage';
import { expect, test } from 'vitest';

const brainId = '12345678-1234-4234-8234-123456789012';

test('the server facts read answers the version the runtime was started with', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ok-brain-server-version-'));
  const db = openNodeSqliteDb(join(directory, 'project.sqlite'));
  try {
    await applyLocalBrainMigrations(db);
    const storage = await createBrainStorageProviders({
      archive: ARCHIVE_OFF,
      db,
      brainId,
      holderId: brainId,
    });
    const runtime = await createBrainRuntime({
      projectId: brainId,
      runtimeVersion: '4.2.7-fixture',
      websiteTransport: { fetch: fetchWebsiteSkill },
      docExtensions: localDocExtensions,
      storage,
      serverInstanceId: brainId,
      maxResidentDocuments: 4,
      principalResolver: {
        name: 'test',
        resolve: async () => ({ outcome: 'resolved', principal: { id: 'owner', source: 'test' } }),
      },
    });
    try {
      const response = await runtime.httpApi(
        new Request(`http://project.test/v1/brains/${brainId}/server`, {
          headers: { 'openknowledge-connection-type': 'cli' },
        }),
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ runtimeVersion: '4.2.7-fixture' });
    } finally {
      await runtime.destroy();
    }
  } finally {
    db.close();
    await rm(directory, { recursive: true, force: true });
  }
});
