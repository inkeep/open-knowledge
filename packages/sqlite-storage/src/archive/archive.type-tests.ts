import { type Archive, type ArchiveStore, NULL_ARCHIVE } from './archive.ts';

declare const archive: Archive;

// @ts-expect-error -- an archive that may be off has to be narrowed before it is written.
void archive.put('key', new Uint8Array(0), {});

if (archive.state === 'on') {
  const _store: ArchiveStore = archive;
  void _store;
}

// @ts-expect-error -- the null archive offers no operation that could reach storage.
void NULL_ARCHIVE.head('key');

// @ts-expect-error -- the null archive is never a store.
const _nullAsStore: ArchiveStore = NULL_ARCHIVE;
void _nullAsStore;
