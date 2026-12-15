import {
  type ArchiveDeletePrefixResult,
  type ArchiveGetResult,
  type ArchiveHeadResult,
  type ArchiveMetadata,
  type ArchivePrefixDelete,
  type ArchivePutOptions,
  type ArchivePutResult,
  type ArchiveRange,
  type ArchiveStore,
  sha256Hex,
} from './archive.ts';

interface StoredObject {
  readonly bytes: Uint8Array;
  readonly metadata: ArchiveMetadata;
  readonly sha256: string | null;
}

function rangeOf(bytes: Uint8Array, range: ArchiveRange): Uint8Array {
  const { offset, length } = range;
  if (
    !Number.isInteger(offset) ||
    !Number.isInteger(length) ||
    offset < 0 ||
    length < 1 ||
    offset >= bytes.byteLength
  ) {
    throw new RangeError(
      `range ${offset}+${length} is not satisfiable for an object of ${bytes.byteLength} bytes`,
    );
  }
  return bytes.slice(offset, offset + length);
}

export class MemoryArchive implements ArchiveStore, ArchivePrefixDelete {
  readonly state = 'on';
  private readonly objects = new Map<string, StoredObject>();

  keys(): string[] {
    return [...this.objects.keys()].sort();
  }

  async put(
    key: string,
    bytes: Uint8Array,
    metadata: ArchiveMetadata,
    options: ArchivePutOptions = {},
  ): Promise<ArchivePutResult> {
    const copy = bytes.slice();
    if (options.sha256 !== undefined && options.sha256 !== (await sha256Hex(copy))) {
      return { ok: false, reason: 'checksum-mismatch' };
    }
    if (this.objects.has(key)) return { ok: false, reason: 'already-exists' };
    this.objects.set(key, {
      bytes: copy,
      metadata: { ...metadata },
      sha256: options.sha256 ?? null,
    });
    return { ok: true };
  }

  async head(key: string): Promise<ArchiveHeadResult> {
    const found = this.objects.get(key);
    if (found === undefined) return { ok: false, reason: 'not-found' };
    return {
      ok: true,
      size: found.bytes.byteLength,
      metadata: { ...found.metadata },
      sha256: found.sha256,
    };
  }

  async get(key: string, range?: ArchiveRange): Promise<ArchiveGetResult> {
    const found = this.objects.get(key);
    if (found === undefined) return { ok: false, reason: 'not-found' };
    return {
      ok: true,
      bytes: range === undefined ? found.bytes.slice() : rangeOf(found.bytes, range),
      size: found.bytes.byteLength,
      metadata: { ...found.metadata },
      sha256: found.sha256,
    };
  }

  async deletePrefix(
    prefix: string,
    limit: number,
    delimiter?: '/',
  ): Promise<ArchiveDeletePrefixResult> {
    const matching = this.keys().filter(
      (key) =>
        key.startsWith(prefix) &&
        (delimiter === undefined || !key.slice(prefix.length).includes(delimiter)),
    );
    const chosen = matching.slice(0, limit);
    for (const key of chosen) this.objects.delete(key);
    return { ok: true, deleted: chosen.length, more: matching.length > chosen.length };
  }
}
