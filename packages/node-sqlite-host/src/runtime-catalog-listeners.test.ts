import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { localDocExtensions } from '@inkeep/openknowledge-server';
import { createBrainRuntime } from '@inkeep/openknowledge-server/brain-runtime';
import { ARCHIVE_OFF } from '@inkeep/openknowledge-sqlite-storage/archive/archive-mode';
import {
  applyLocalBrainMigrations,
  createBrainStorageProviders,
  openNodeSqliteDb,
} from '@inkeep/openknowledge-sqlite-storage/node-storage';
import { expect, test } from 'vitest';
import { localTokenResolver } from './token-resolver.ts';

const brainId = '12345678-1234-4234-8234-123456789012';

test('destroying a link-graph runtime removes every catalog listener it registered', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'catalog-listeners-'));
  const db = openNodeSqliteDb(join(directory, 'project.sqlite'));
  try {
    await applyLocalBrainMigrations(db);
    const storage = await createBrainStorageProviders({
      archive: ARCHIVE_OFF,
      db,
      brainId,
      holderId: brainId,
    });
    const registry = storage.docRegistry;
    const subscribe = registry.onChange?.bind(registry);
    if (!subscribe) throw new Error('the node registry publishes catalog changes');
    const live = new Set<() => void>();
    const docRegistry = Object.create(registry) as typeof registry;
    docRegistry.onChange = (listener: () => void) => {
      const stop = subscribe(listener);
      live.add(listener);
      return () => {
        live.delete(listener);
        stop();
      };
    };
    const runtime = await createBrainRuntime({
      websiteTransport: { fetch: globalThis.fetch },

      docExtensions: localDocExtensions,
      storage: { ...storage, docRegistry },
      serverInstanceId: brainId,
      maxResidentDocuments: 64,
      principalResolver: localTokenResolver('listeners-secret', 'local-person'),
    });
    expect(live.size).toBeGreaterThan(0);

    await runtime.destroy();

    expect(live.size).toBe(0);
  } finally {
    db.close();
    await rm(directory, { recursive: true, force: true });
  }
});
