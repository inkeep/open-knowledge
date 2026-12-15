import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { ARCHIVE_OFF } from '@inkeep/openknowledge-sqlite-storage/archive/archive-mode';
import {
  applyLocalBrainMigrations,
  createBrainStorageProviders,
  openNodeSqliteDb,
  parseBrainId,
} from '@inkeep/openknowledge-sqlite-storage/node-storage';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { composeNodeBrain } from './boot.ts';
import * as linkUpkeep from './link-upkeep.ts';
import { localTokenResolver } from './token-resolver.ts';

const BRAIN_ID = '12345678-1234-4234-8234-123456789012';

let directory: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'compose-failure-'));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(directory, { recursive: true, force: true });
});

test('a composition that fails after its link upkeep started releases the upkeep, the write subscription and the asset inventory', async () => {
  const db = openNodeSqliteDb(join(directory, 'project.sqlite'));
  const writeSubscriptions = { opened: 0, released: 0 };
  const subscribe = db.onWrites.bind(db);
  db.onWrites = (listener) => {
    writeSubscriptions.opened += 1;
    const stop = subscribe(listener);
    return () => {
      writeSubscriptions.released += 1;
      stop();
    };
  };
  const upkeepClosed = vi.fn();
  vi.spyOn(linkUpkeep, 'startLinkUpkeep').mockReturnValue({
    settle: async () => undefined,
    close: async () => {
      upkeepClosed();
    },
  });
  try {
    await applyLocalBrainMigrations(db);
    const storage = await createBrainStorageProviders({
      archive: ARCHIVE_OFF,
      db,
      brainId: parseBrainId(BRAIN_ID),
      holderId: randomUUID(),
    });
    const registryListeners = { opened: 0, released: 0 };
    const onChange = storage.docRegistry.onChange.bind(storage.docRegistry);
    storage.docRegistry.onChange = (listener) => {
      registryListeners.opened += 1;
      const stop = onChange(listener);
      return () => {
        registryListeners.released += 1;
        stop();
      };
    };
    await expect(
      composeNodeBrain({
        diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
        db,
        storage: {
          ...storage,
          lease: { acquire: () => Promise.reject(new Error('lease refused')) },
        },
        brainId: BRAIN_ID,
        serverInstanceId: randomUUID(),
        principalResolver: localTokenResolver('compose-secret', 'local-person'),
        onClosed: () => undefined,
      }),
    ).rejects.toThrow('lease refused');
    expect(upkeepClosed).toHaveBeenCalledTimes(1);
    expect(writeSubscriptions).toEqual({ opened: 1, released: 1 });
    expect(registryListeners).toEqual({ opened: 1, released: 1 });
  } finally {
    db.close();
  }
});
