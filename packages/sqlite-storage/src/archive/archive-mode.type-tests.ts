import type { BrainStorageOptions } from '../brain-storage.ts';
import type { BrainDb } from '../db/open.ts';
import type { SqlitePersistenceOptions } from '../persistence/persistence.ts';
import { NULL_ARCHIVE } from './archive.ts';
import { ARCHIVE_OFF, type DocLogArchive } from './archive-mode.ts';

declare const db: BrainDb;
declare const registry: SqlitePersistenceOptions['registry'];

// @ts-expect-error -- the storage factory has no default archive, so every host names its own.
const _withoutArchive: BrainStorageOptions = { db, holderId: 'holder' };
void _withoutArchive;

// @ts-expect-error -- the persistence factory has no default archive either.
const _persistenceWithoutArchive: SqlitePersistenceOptions = { db, registry };
void _persistenceWithoutArchive;

const _local: BrainStorageOptions = { db, holderId: 'holder', archive: ARCHIVE_OFF };
void _local;

// @ts-expect-error -- a mode that seals needs an archive that can store.
const _sealingWithoutStore: DocLogArchive = { mode: 'seal-only', archive: NULL_ARCHIVE };
void _sealingWithoutStore;
