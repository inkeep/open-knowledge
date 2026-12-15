import {
  ARCHIVE_UNAVAILABLE,
  type ArchiveDeletePrefixResult,
  type ArchiveGetResult,
  type ArchiveHeadResult,
  type ArchiveMetadata,
  type ArchivePrefixDelete,
  type ArchivePutOptions,
  type ArchivePutResult,
  type ArchiveRange,
  type ArchiveStore,
} from './archive.ts';

export interface HeldArchivePut {
  readonly arrived: Promise<void>;
  release(): void;
}

interface PendingHold {
  arrive(): void;
  readonly released: Promise<void>;
}

export class FaultInjectingArchive implements ArchiveStore, ArchivePrefixDelete {
  readonly state = 'on';
  private readonly inner: ArchiveStore & ArchivePrefixDelete;
  private failuresLeft = 0;
  private readonly holds: PendingHold[] = [];
  private timeoutsLeft = 0;

  constructor(inner: ArchiveStore & ArchivePrefixDelete) {
    this.inner = inner;
  }

  failNext(count: number): void {
    this.failuresLeft += count;
  }

  holdNextPut(): HeldArchivePut {
    const arrived = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    this.holds.push({ arrive: arrived.resolve, released: released.promise });
    return { arrived: arrived.promise, release: released.resolve };
  }

  landNextPutThenTimeOut(): void {
    this.timeoutsLeft += 1;
  }

  async put(
    key: string,
    bytes: Uint8Array,
    metadata: ArchiveMetadata,
    options?: ArchivePutOptions,
  ): Promise<ArchivePutResult> {
    if (this.takeFailure()) return ARCHIVE_UNAVAILABLE;
    const hold = this.holds.shift();
    if (hold !== undefined) {
      hold.arrive();
      await hold.released;
    }
    const answer = await this.inner.put(key, bytes, metadata, options);
    if (this.timeoutsLeft > 0) {
      this.timeoutsLeft -= 1;
      return ARCHIVE_UNAVAILABLE;
    }
    return answer;
  }

  async head(key: string): Promise<ArchiveHeadResult> {
    if (this.takeFailure()) return ARCHIVE_UNAVAILABLE;
    return this.inner.head(key);
  }

  async get(key: string, range?: ArchiveRange): Promise<ArchiveGetResult> {
    if (this.takeFailure()) return ARCHIVE_UNAVAILABLE;
    return this.inner.get(key, range);
  }

  async deletePrefix(
    prefix: string,
    limit: number,
    delimiter?: '/',
  ): Promise<ArchiveDeletePrefixResult> {
    if (this.takeFailure()) return ARCHIVE_UNAVAILABLE;
    return this.inner.deletePrefix(prefix, limit, delimiter);
  }

  private takeFailure(): boolean {
    if (this.failuresLeft === 0) return false;
    this.failuresLeft -= 1;
    return true;
  }
}
