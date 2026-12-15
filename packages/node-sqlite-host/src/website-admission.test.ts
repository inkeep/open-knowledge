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
import { expect, test, vi } from 'vitest';

test('the Node runtime without local imports guards v1 import', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ok-runtime-website-admission-'));
  const db = openNodeSqliteDb(join(directory, 'project.sqlite'));
  const brainId = '12345678-1234-4234-8234-123456789012';
  const registry = vi.fn<typeof fetch>();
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
      websiteTransport: { fetch: fetchWebsiteSkill },
      fetch: registry,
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
      const imported = await runtime.httpApi(
        new Request(`http://project.test/v1/brains/${brainId}/skills/import`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
          body: JSON.stringify({ source: '127.0.0.1', skill: 'writer' }),
        }),
      );
      expect(imported.status).toBe(400);
      expect(JSON.stringify(await imported.json())).toContain(
        'Website skill sources must be public hosts; 127.0.0.1 is not one.',
      );
      expect(registry).not.toHaveBeenCalled();
    } finally {
      await runtime.destroy();
    }
  } finally {
    db.close();
    await rm(directory, { recursive: true, force: true });
  }
});
