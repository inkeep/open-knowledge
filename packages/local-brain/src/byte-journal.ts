import { type BigIntStats, constants } from 'node:fs';
import { type FileHandle, lstat, open } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { generateResourceId } from '@inkeep/openknowledge-core/resource-ids';
import { filesystemIdentity, statMtimeMs } from '@inkeep/openknowledge-core/server';
import { type PlacedFileVersion, verifyPlacedCopy } from '@inkeep/openknowledge-native-config';
import {
  AttachmentPutBackError,
  ContentTrashPutError,
  ContentTrashUnsettledError,
  getLogger,
  parseDocId,
  tracedCp,
  tracedMkdir,
  tracedRename,
  tracedRm,
} from '@inkeep/openknowledge-server';
import type {
  AssetRecordDeleteResult,
  CatalogTrash,
  DocTombstone,
  TrashEntryRestoreRequest,
  TrashEntryRestoreResult,
} from '@inkeep/openknowledge-server/storage-runtime';
import {
  type BoundJournalRecord,
  type ByteJournalRecord,
  type HeldJournalRecord,
  isBound,
  type MovingJournalRecord,
  SqliteByteJournalRecords,
} from '@inkeep/openknowledge-sqlite-storage/byte-journal-records';
import type { BrainDb as ProjectDb } from '@inkeep/openknowledge-sqlite-storage/db/contract';
import {
  parseTrashEntryId,
  type TrashRowRef,
  trashEntryId,
} from '@inkeep/openknowledge-sqlite-storage/registry/catalog/trash';
import type { LocalAssetLane } from './asset-lane.ts';
import { LocalFilesUnsettledError } from './file-sync.ts';
import { isMissingPathError } from './locator.ts';
import { type OsTrash, PLATFORM_OS_TRASH, systemOsTrash } from './os-trash.ts';
import type { HeldName } from './projector.ts';

const REMOVE_TREE = { recursive: true, force: true } as const;
const COPIED_MTIME_TOLERANCE_MS = 1;
const SWEEP_INTERVAL_MS = 60 * 60 * 1000;
const log = getLogger('byte-journal');

export interface ByteJournalFileOps {
  readonly rename: (from: string, to: string) => Promise<void>;
  readonly copy: (from: string, to: string) => Promise<void>;
  readonly unlink: (path: string) => Promise<void>;
}

const SYSTEM_FILE_OPS: ByteJournalFileOps = {
  rename: tracedRename,
  copy: (from, to) =>
    tracedCp(from, to, { errorOnExist: true, force: false, preserveTimestamps: true }),
  unlink: tracedRm,
};

export interface ByteJournalFiles {
  withFilesSettled<T>(
    operation: () => Promise<T>,
    options?: {
      readonly tolerate?: (relPath: string) => boolean;
      readonly admitHeld?: (held: HeldName) => boolean;
      readonly action?: string;
    },
  ): Promise<T>;
}

export interface LocalByteJournalOptions {
  readonly db: ProjectDb;
  readonly projectId: string;
  readonly folder: string;
  readonly stateDirectory: string;
  readonly files: ByteJournalFiles;
  readonly assets: Pick<LocalAssetLane, 'hold'>;
  readonly osTrash?: OsTrash;
  readonly fileOps?: Partial<ByteJournalFileOps>;
  readonly assertRestoreTarget: (path: string) => void;
  readonly assertDeleteSourceAtMove: (path: string) => void;
  readonly pauseAfterCatalogRestore?: () => void | Promise<void>;
  readonly onEntriesEnded?: () => void;
}

export interface ByteJournalLinkRefusal {
  readonly refuseSymlinkedRestore: (tombstone: DocTombstone) => Promise<void>;
  readonly assertPlacement: (path: string) => void;
  readonly refuseUnfollowedLink: (path: string) => void;
}

type Relocation = 'renamed' | 'copied';

type Placement = 'returned' | 'missing' | 'blocked';

type RowOutcome = Placement | 'gone' | 'abandoned' | 'kept' | 'handed-off' | 'deferred' | 'failed';

type HandoffReason = 'moved' | 'unavailable' | 'failed' | 'timed-out' | 'no-helper';

interface HandoffPass {
  readonly osTrash: OsTrash | undefined;
  systemTrash: 'ready' | 'unavailable' | 'timed-out';
}

type HeldBoundRecord = HeldJournalRecord & { readonly deletedAt: number };

type PassHandoffs = 'hand-off' | 'defer';

class RestoreConflict extends Error {
  readonly reason: 'occupied' | 'unverified';

  constructor(reason: 'occupied' | 'unverified') {
    super(
      reason === 'occupied'
        ? 'Returning the file would overwrite a file the journal does not know'
        : 'The returned copy of the file could not be verified against the journal',
    );
    this.name = 'RestoreConflict';
    this.reason = reason;
  }
}

function errnoOf(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException).code;
}

export function failureOf(error: unknown) {
  return {
    errorName: error instanceof Error ? error.name : typeof error,
    errorCode: errnoOf(error),
  };
}

async function lstatOf(path: string) {
  try {
    return await lstat(path, { bigint: true });
  } catch (error) {
    if (errnoOf(error) === 'ENOENT') return undefined;
    throw error;
  }
}

async function exists(path: string): Promise<boolean> {
  return (await lstatOf(path)) !== undefined;
}

async function matchingCopy(a: string, b: string): Promise<boolean> {
  const [left, right] = await Promise.all([lstatOf(a), lstatOf(b)]);
  return (
    left?.isFile() === true &&
    right?.isFile() === true &&
    left.size === right.size &&
    Math.abs(statMtimeMs(left) - statMtimeMs(right)) < COPIED_MTIME_TOLERANCE_MS
  );
}

function copyFoundTarget(error: unknown): boolean {
  const code = errnoOf(error);
  return code === 'ERR_FS_CP_EEXIST' || code === 'EEXIST';
}

function sameFileVersion(expected: PlacedFileVersion, actual: BigIntStats | undefined): boolean {
  return (
    actual?.isFile() === true &&
    expected.dev === actual.dev &&
    expected.ino === actual.ino &&
    expected.size === actual.size &&
    expected.mtimeNs === actual.mtimeNs &&
    expected.ctimeNs === actual.ctimeNs
  );
}

async function readBlock(handle: FileHandle, buffer: Buffer, length: number): Promise<boolean> {
  let filled = 0;
  while (filled < length) {
    const { bytesRead } = await handle.read(buffer, filled, length - filled, null);
    if (bytesRead === 0) return false;
    filled += bytesRead;
  }
  return true;
}

async function verifyPlacedBytes(from: string, to: string, source: BigIntStats, copy: BigIntStats) {
  if (process.platform === 'win32') {
    const arrival = await verifyPlacedCopy(
      { path: from, version: source },
      { path: to, version: copy },
    );
    if (arrival === null) throw new RestoreConflict('unverified');
    return arrival;
  }
  if (!constants.O_NOFOLLOW) throw new Error('Non-following file reads are unavailable');
  const flags = constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_NONBLOCK ?? 0);
  await using original = await open(from, flags);
  await using placed = await open(to, flags);
  const arrival = await placed.stat({ bigint: true });
  if (
    !sameFileVersion(source, await original.stat({ bigint: true })) ||
    !sameFileVersion(copy, arrival)
  )
    throw new RestoreConflict('unverified');

  const left = Buffer.allocUnsafe(64 * 1024);
  const right = Buffer.allocUnsafe(left.length);
  for (let remaining = source.size; remaining > 0n; ) {
    const length = remaining < BigInt(left.length) ? Number(remaining) : left.length;
    if (
      !(await readBlock(original, left, length)) ||
      !(await readBlock(placed, right, length)) ||
      !left.subarray(0, length).equals(right.subarray(0, length))
    )
      throw new RestoreConflict('unverified');
    remaining -= BigInt(length);
  }
  if (
    (await original.read(left, 0, 1, null)).bytesRead !== 0 ||
    (await placed.read(right, 0, 1, null)).bytesRead !== 0 ||
    !sameFileVersion(source, await original.stat({ bigint: true })) ||
    !sameFileVersion(arrival, await placed.stat({ bigint: true }))
  )
    throw new RestoreConflict('unverified');
  return arrival;
}

async function measure(
  path: string,
): Promise<{ readonly identity: string; readonly bytes: number } | undefined> {
  try {
    const stat = await lstat(path, { bigint: true });
    return { identity: filesystemIdentity(stat), bytes: Number(stat.size) };
  } catch (error) {
    if (isMissingPathError(error)) return undefined;
    throw error;
  }
}

async function identityOf(path: string): Promise<string | undefined> {
  return (await measure(path))?.identity;
}

function nothingDeleted(cause: unknown): never {
  if (cause instanceof ContentTrashPutError) throw cause;
  throw new ContentTrashPutError(cause);
}

function tombstoneOf(ref: TrashRowRef): DocTombstone | undefined {
  if (ref.kind === 'doc') return { scope: 'doc', id: parseDocId(ref.id), deletedAt: ref.deletedAt };
  if (ref.kind === 'folder')
    return { scope: 'subtree', folderId: ref.id, deletedAt: ref.deletedAt };
  return undefined;
}

export class LocalByteJournal {
  readonly #options: LocalByteJournalOptions;
  readonly #records: SqliteByteJournalRecords;
  readonly #fileOps: ByteJournalFileOps;
  readonly #root: string;
  readonly #locks = new Map<string, Promise<void>>();
  readonly #passes = new Set<Promise<unknown>>();
  #links: ByteJournalLinkRefusal | undefined;
  readonly #blocked = new Map<string, () => void>();
  #removals: HandoffPass | undefined;
  #sweep: ReturnType<typeof setInterval> | undefined;
  #closed = false;

  constructor(options: LocalByteJournalOptions) {
    this.#options = options;
    this.#records = new SqliteByteJournalRecords(options.db, options.projectId);
    this.#fileOps = { ...SYSTEM_FILE_OPS, ...options.fileOps };
    this.#root = join(options.stateDirectory, 'trash');
  }

  async start(): Promise<void> {
    await this.#reconcile('defer');
    this.#inBackground();
    if (this.#closed || this.#sweep !== undefined) return;
    this.#sweep = setInterval(() => this.#inBackground(), SWEEP_INTERVAL_MS);
    this.#sweep.unref?.();
  }

  async close(): Promise<void> {
    this.#closed = true;
    clearInterval(this.#sweep);
    this.#sweep = undefined;
    await Promise.allSettled(this.#passes);
    for (const release of this.#blocked.values()) release();
    this.#blocked.clear();
  }

  async reconcile(): Promise<void> {
    await this.#reconcile();
  }

  #inBackground(): void {
    if (this.#closed) return;
    this.#reconcile().catch((error: unknown) => {
      log.warn(failureOf(error), 'Could not run a byte journal pass; the hourly sweep tries again');
    });
  }

  decorate(inner: CatalogTrash, links?: ByteJournalLinkRefusal): CatalogTrash {
    this.#links = links;
    return {
      lifetimeMs: inner.lifetimeMs,
      list: async () => {
        const [entries, rows] = await Promise.all([inner.list(), this.#records.list()]);
        const sizes = new Map<string, number>();
        for (const row of rows)
          if (row.deletedAt !== null)
            sizes.set(
              trashEntryId({ kind: 'asset', id: row.assetId, deletedAt: row.deletedAt }),
              row.byteLength,
            );
        return entries.map((entry) => {
          const bytes = sizes.get(entry.id);
          return bytes === undefined ? entry : { ...entry, bytes };
        });
      },
      restore: (request) => this.#restore(inner, request),
      deleteForGood: async (request) => {
        const result = await inner.deleteForGood(request);
        this.#options.onEntriesEnded?.();
        await this.#reconcile();
        return result;
      },
      empty: async (request) => {
        const result = await inner.empty(request);
        this.#options.onEntriesEnded?.();
        await this.#reconcile();
        return result;
      },
    };
  }

  async deleteAsset(
    path: string,
    assetId: string,
    run: () => Promise<AssetRecordDeleteResult>,
    assertAtMove?: () => void,
  ): Promise<AssetRecordDeleteResult> {
    const release = await this.#options.assets.hold(path);
    try {
      return await this.#exclusive(assetId, async () => {
        for (const pending of await this.#records.forAsset(assetId))
          if (pending.deletedAt === null) await this.#settle(pending.journalId, this.#pass());
        const unlanded = await this.#records.forAsset(assetId);
        if (unlanded.length > 0) {
          const result = await run();
          if (result.ok)
            for (const row of unlanded) await this.#settle(row.journalId, this.#pass());
          return result;
        }
        const held = await this.#moveInAsset(assetId, null, path, assertAtMove).catch(
          nothingDeleted,
        );
        if (held === undefined) return run();
        let result: AssetRecordDeleteResult;
        try {
          result = await run();
        } catch (error) {
          await this.#putBack(held, error);
          throw error;
        }
        if (!result.ok) {
          await this.#putBack(held, result);
          return result;
        }
        const ref =
          result.trashEntryId === undefined ? undefined : parseTrashEntryId(result.trashEntryId);
        if (ref !== undefined) await this.#records.bind(held.journalId, ref.deletedAt);
        await this.#settle(held.journalId, this.#pass());
        return result;
      });
    } finally {
      release();
    }
  }

  takeRemoved(entry: {
    readonly assetId: string;
    readonly relPath: string;
  }): Promise<'taken' | 'left'> {
    return this.#exclusive(entry.assetId, async () => {
      const state = await this.#records.removedState(entry.assetId, this.#now());
      if (state.kind === 'live') return 'left';
      const source = this.#contentPath(entry.relPath);
      const deletedAt = state.kind === 'deleted' ? state.deletedAt : null;
      const found =
        deletedAt === null ? undefined : await this.#records.entry(entry.assetId, deletedAt);
      const existing = found?.stage === 'moving' ? await this.#recoverMove(found) : found;
      if (existing !== undefined) {
        if (await matchingCopy(this.#storedPath(existing), source))
          await this.#fileOps.unlink(source);
        return 'taken';
      }
      const held = await this.#moveInAsset(entry.assetId, deletedAt, entry.relPath);
      if (held === undefined) return 'left';
      if (state.kind === 'erased' || !state.restorable) {
        this.#removals ??= this.#pass();
        await this.#settle(held.journalId, this.#removals);
      }
      return 'taken';
    });
  }

  async #moveInAsset(
    assetId: string,
    deletedAt: number | null,
    relPath: string,
    assertAtMove?: () => void,
  ): Promise<HeldJournalRecord | undefined> {
    const source = this.#contentPath(relPath);
    const measured = await measure(source);
    if (measured === undefined) return undefined;
    const record: MovingJournalRecord = {
      journalId: generateResourceId('trashEntry'),
      assetId,
      deletedAt,
      originPath: relPath,
      stage: 'moving',
      storedLeaf: basename(source),
      sourceIdentity: measured.identity,
      restoreIdentity: null,
      byteLength: measured.bytes,
      movedAt: this.#now(),
    };
    return this.#moveIn(record, source, assertAtMove);
  }

  #now(): number {
    return this.#options.db.now();
  }

  #pass(): HandoffPass {
    const osTrash =
      this.#options.osTrash ??
      (PLATFORM_OS_TRASH[process.platform] === undefined ? undefined : systemOsTrash);
    return { osTrash, systemTrash: 'ready' };
  }

  async #exclusive<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const run = (this.#locks.get(key) ?? Promise.resolve()).then(operation);
    const released = run.then(
      () => undefined,
      () => undefined,
    );
    this.#locks.set(key, released);
    try {
      return await run;
    } finally {
      if (this.#locks.get(key) === released) this.#locks.delete(key);
    }
  }

  #contentPath(path: string): string {
    const absolute = resolve(this.#options.folder, path);
    const within = relative(this.#options.folder, absolute);
    if (within === '' || within === '..' || within.startsWith(`..${sep}`) || isAbsolute(within))
      throw new Error('Journal path escapes the project folder');
    return absolute;
  }

  #entryDirectory(journalId: string): string {
    return join(this.#root, journalId);
  }

  #stagingPath(journalId: string): string {
    return join(this.#root, `.staging-${journalId}`);
  }

  #storedPath(record: ByteJournalRecord): string {
    return join(this.#entryDirectory(record.journalId), record.storedLeaf);
  }

  #reconcile(handoffs: PassHandoffs = 'hand-off'): Promise<ReadonlyMap<string, RowOutcome>> {
    const running = (async () => {
      const outcomes = new Map<string, RowOutcome>();
      const pass = this.#pass();
      if (handoffs === 'defer') pass.systemTrash = 'timed-out';
      else this.#removals = pass;
      for (const record of await this.#records.list()) {
        if (this.#closed) break;
        const outcome = await this.#exclusive(record.assetId, () =>
          this.#settle(record.journalId, pass),
        ).catch((error: unknown): RowOutcome => {
          log.warn(
            failureOf(error),
            'Could not settle a byte journal row; the next pass tries again',
          );
          return 'failed';
        });
        outcomes.set(record.journalId, outcome);
      }
      return outcomes;
    })();
    this.#passes.add(running);
    void running.finally(() => this.#passes.delete(running)).catch(() => undefined);
    return running;
  }

  async #settle(journalId: string, pass: HandoffPass): Promise<RowOutcome> {
    const found = await this.#records.get(journalId);
    if (found === undefined) return 'gone';
    const record = found.stage === 'moving' ? await this.#recoverMove(found) : found;
    if (record === undefined) return 'abandoned';
    if (isBound(record)) return this.#settleBound(record, pass);
    const state = await this.#records.unboundCatalogState(record);
    if (state.kind === 'erased') return this.#handOff(record, pass);
    if (state.kind !== 'deleted') return this.#place(record, record.originPath);
    await this.#records.bind(record.journalId, state.deletedAt);
    this.#release(record.journalId);
    return this.#settleBound({ ...record, deletedAt: state.deletedAt }, pass);
  }

  async #settleBound(record: HeldBoundRecord, pass: HandoffPass): Promise<RowOutcome> {
    const state = await this.#records.catalogState(record, this.#now());
    switch (state.kind) {
      case 'restorable':
        return 'kept';
      case 'live':
        return this.#place(record, state.path);
      case 'redeleted':
        await this.#records.rebind(record.journalId, record.deletedAt, state.deletedAt);
        this.#release(record.journalId);
        return this.#settleBound({ ...record, deletedAt: state.deletedAt }, pass);
      case 'due':
      case 'erased':
        return this.#handOff(record, pass);
      default:
        throw new Error(`unhandled catalog state: ${String(state satisfies never)}`);
    }
  }

  async #recoverMove(record: MovingJournalRecord): Promise<HeldJournalRecord | undefined> {
    await tracedRm(this.#stagingPath(record.journalId), REMOVE_TREE);
    const stored = this.#storedPath(record);
    if (!(await exists(stored))) {
      await this.#forget(record);
      log.warn({}, 'Dropped a journal row whose file never left the brain');
      return undefined;
    }
    await this.#clearInterruptedSource(record, stored);
    await this.#records.markHeld(record.journalId);
    log.warn({}, 'Finished a move whose file had reached the journal');
    return { ...record, stage: 'held', sourceIdentity: null };
  }

  async #moveIn(
    record: MovingJournalRecord,
    source: string,
    assertAtMove?: () => void,
  ): Promise<HeldJournalRecord> {
    await this.#records.insert(record);
    const stored = this.#storedPath(record);
    let relocation: Relocation;
    try {
      await tracedMkdir(this.#entryDirectory(record.journalId), { recursive: true, mode: 0o700 });
      if ((await identityOf(source)) !== record.sourceIdentity)
        throw new Error('The item changed after the journal measured it, so it was not moved');
      assertAtMove?.();
      this.#options.assertDeleteSourceAtMove(record.originPath);
      relocation = await this.#relocate(source, stored, this.#stagingPath(record.journalId));
    } catch (error) {
      await this.#forget(record);
      throw error;
    }
    if (relocation === 'copied') {
      let cleared: boolean;
      try {
        cleared = await this.#clearCopied(stored, source);
      } catch (error) {
        try {
          if (!(await exists(source))) await this.#copyFresh(stored, source);
        } catch (putBackError) {
          log.error(
            failureOf(putBackError),
            'Could not put back the file a cross-volume move had removed; the journal keeps it',
          );
          await this.#records.markHeld(record.journalId);
          throw error;
        }
        await this.#forget(record);
        throw error;
      }
      if (!cleared)
        log.warn(
          {},
          'A cross-volume move left the file in place because it changed after the copy',
        );
    }
    await this.#records.markHeld(record.journalId);
    return { ...record, stage: 'held', sourceIdentity: null };
  }

  async #putBack(record: HeldJournalRecord, cause: unknown): Promise<void> {
    let placed: Placement;
    try {
      placed = await this.#place(record, record.originPath);
    } catch (error) {
      log.error(
        failureOf(error),
        'Could not put back an attachment whose delete failed; the journal keeps it',
      );
      throw new AttachmentPutBackError(cause);
    }
    if (placed !== 'returned') throw new AttachmentPutBackError(cause);
  }

  async #relocate(from: string, to: string, staging: string): Promise<Relocation> {
    try {
      await this.#fileOps.rename(from, to);
      return 'renamed';
    } catch (error) {
      if (errnoOf(error) !== 'EXDEV') throw error;
    }
    await tracedRm(staging, REMOVE_TREE);
    try {
      await this.#fileOps.copy(from, staging);
      await this.#fileOps.rename(staging, to);
    } finally {
      await tracedRm(staging, REMOVE_TREE);
    }
    return 'copied';
  }

  async #copyFresh(from: string, to: string): Promise<void> {
    try {
      await this.#fileOps.copy(from, to);
    } catch (error) {
      if (!copyFoundTarget(error)) await tracedRm(to, REMOVE_TREE);
      throw error;
    }
  }

  async #clearCopied(stored: string, source: string): Promise<boolean> {
    if (!(await matchingCopy(stored, source))) return !(await exists(source));
    try {
      await this.#fileOps.unlink(source);
    } catch (error) {
      if (errnoOf(error) !== 'ENOENT') throw error;
    }
    return true;
  }

  async #clearInterruptedSource(record: MovingJournalRecord, stored: string): Promise<void> {
    if (record.sourceIdentity === null) return;
    const source = this.#contentPath(record.originPath);
    try {
      if ((await identityOf(source)) !== record.sourceIdentity) return;
      const cleared = await this.#clearCopied(stored, source);
      log.warn(
        { cleared },
        'Removed the copied original file of a cross-volume move that stopped before removing it',
      );
    } catch (error) {
      log.warn(
        failureOf(error),
        'Could not remove the original file of an interrupted cross-volume move; it stays in the brain beside the copy in the journal',
      );
    }
  }

  async #place(record: HeldJournalRecord, destinationPath: string): Promise<Placement> {
    const destination = this.#contentPath(destinationPath);
    const stored = this.#storedPath(record);
    if (!(await exists(stored))) {
      const returned =
        record.restoreIdentity !== null &&
        (await identityOf(destination)) === record.restoreIdentity;
      await this.#forget(record);
      return returned ? 'returned' : 'missing';
    }
    this.#options.assertRestoreTarget(destinationPath);
    this.#links?.assertPlacement(destinationPath);
    await tracedMkdir(dirname(destination), { recursive: true });
    try {
      await this.#mergeInto(stored, destination, record);
    } catch (error) {
      if (!(error instanceof RestoreConflict)) throw error;
      log.warn(
        {},
        error.reason === 'occupied'
          ? 'Kept a file in the journal because a file the journal does not know sits where it belongs'
          : 'Kept a file in the journal because its returned copy could not be verified',
      );
      if (!this.#blocked.has(record.journalId))
        this.#blocked.set(record.journalId, await this.#options.assets.hold(destinationPath));
      return 'blocked';
    }
    await this.#forget(record);
    return 'returned';
  }

  async #mergeInto(from: string, to: string, record: HeldJournalRecord): Promise<void> {
    const source = await lstat(from, { bigint: true });
    let copy = await lstatOf(to);
    const fresh = copy === undefined;
    if (fresh) {
      await this.#records.expectRestoreIdentity(record.journalId, filesystemIdentity(source));
      try {
        await this.#fileOps.rename(from, to);
        return;
      } catch (error) {
        if (errnoOf(error) !== 'EXDEV') throw error;
      }
      await this.#copyFresh(from, to);
      copy = await lstatOf(to);
    }
    const receipted = (found: BigIntStats) =>
      record.restoreIdentity === filesystemIdentity(found) &&
      record.restoreIdentity !== filesystemIdentity(source);
    if (!source.isFile() || !copy?.isFile() || source.size !== copy.size)
      throw new RestoreConflict(
        fresh || (copy !== undefined && receipted(copy)) ? 'unverified' : 'occupied',
      );
    let arrival: PlacedFileVersion = copy;
    if (Math.abs(statMtimeMs(source) - statMtimeMs(copy)) >= COPIED_MTIME_TOLERANCE_MS) {
      if (!fresh && !receipted(copy)) throw new RestoreConflict('occupied');
      arrival = await verifyPlacedBytes(from, to, source, copy);
    }
    if (
      !sameFileVersion(source, await lstatOf(from)) ||
      !sameFileVersion(arrival, await lstatOf(to))
    )
      throw new RestoreConflict('unverified');
    await this.#records.expectRestoreIdentity(record.journalId, filesystemIdentity(arrival));
    if (
      !sameFileVersion(source, await lstatOf(from)) ||
      !sameFileVersion(arrival, await lstatOf(to))
    )
      throw new RestoreConflict('unverified');
    await tracedRm(from);
  }

  async #handOff(record: ByteJournalRecord, pass: HandoffPass): Promise<RowOutcome> {
    if (pass.systemTrash === 'timed-out') return 'deferred';
    const stored = this.#storedPath(record);
    const held = await exists(stored);
    const { fate, reason } = held
      ? await this.#toSystemTrash(stored, pass)
      : ({ fate: 'deleted', reason: 'unavailable' } as const);
    await this.#forget(record);
    log.info(
      { event: 'byte-journal.erase', fate, reason, bytes: held ? record.byteLength : 0 },
      'A trash entry ended and its stored file left the journal',
    );
    return 'handed-off';
  }

  async #toSystemTrash(
    stored: string,
    pass: HandoffPass,
  ): Promise<{ readonly fate: 'system-trash' | 'deleted'; readonly reason: HandoffReason }> {
    if (pass.osTrash === undefined) return { fate: 'deleted', reason: 'no-helper' };
    if (pass.systemTrash !== 'ready') return { fate: 'deleted', reason: pass.systemTrash };
    const outcome = await pass.osTrash(stored);
    if (outcome.kind === 'moved') return { fate: 'system-trash', reason: 'moved' };
    if (outcome.kind !== 'failed') pass.systemTrash = outcome.kind;
    if (outcome.kind !== 'unavailable')
      log.warn(
        { helper: outcome.helper, ...failureOf(outcome.error) },
        outcome.kind === 'failed'
          ? 'Could not move an ended trash entry to the system trash; deleting it'
          : 'The system trash timed out on an ended trash entry; deleting it',
      );
    return { fate: 'deleted', reason: outcome.kind };
  }

  #release(journalId: string): void {
    this.#blocked.get(journalId)?.();
    this.#blocked.delete(journalId);
  }

  async #forget(record: ByteJournalRecord): Promise<void> {
    this.#release(record.journalId);
    await tracedRm(this.#entryDirectory(record.journalId), REMOVE_TREE);
    await tracedRm(this.#stagingPath(record.journalId), REMOVE_TREE);
    await this.#records.remove(record.journalId);
  }

  async #entryRows(ref: TrashRowRef | undefined): Promise<readonly BoundJournalRecord[]> {
    if (ref === undefined || ref.kind === 'doc') return [];
    if (ref.kind === 'folder') return this.#records.deletedUnder(ref.id, ref.deletedAt);
    const row = await this.#records.entry(ref.id, ref.deletedAt);
    return row === undefined ? [] : [row];
  }

  async #restore(
    inner: CatalogTrash,
    request: TrashEntryRestoreRequest,
  ): Promise<TrashEntryRestoreResult> {
    const ref = parseTrashEntryId(request.entryId);
    const tombstone = ref === undefined ? undefined : tombstoneOf(ref);
    const refuseSymlinked = this.#links?.refuseSymlinkedRestore;
    if (tombstone !== undefined && refuseSymlinked !== undefined) await refuseSymlinked(tombstone);
    return this.#options.files
      .withFilesSettled<TrashEntryRestoreResult>(
        async () => {
          const rows = await this.#entryRows(ref);
          if (ref?.kind === 'asset')
            for (const row of rows) this.#links?.refuseUnfollowedLink(row.originPath);
          const result = await inner.restore(request);
          if (!result.ok) return result;
          await this.#options.pauseAfterCatalogRestore?.();
          const outcomes = await this.#reconcile('defer');
          const left = await Promise.all(rows.map((row) => this.#records.get(row.journalId)));
          const bytesMissing =
            rows.some((row) => outcomes.get(row.journalId) === 'missing') ||
            left.some((row) => row !== undefined);
          const fileMissing =
            ref?.kind === 'asset' && !(await exists(this.#contentPath(result.restoredPath)));
          return bytesMissing || fileMissing ? { ...result, bytesMissing: true } : result;
        },
        {
          action: 'Restoring from the trash',
          ...(refuseSymlinked === undefined
            ? {}
            : { admitHeld: (held: HeldName) => held.hazard === 'symlink' }),
        },
      )
      .then(
        (result) => {
          if (result.ok) this.#inBackground();
          return result;
        },
        (error: unknown) => {
          throw error instanceof LocalFilesUnsettledError
            ? new ContentTrashUnsettledError(error.reason)
            : error;
        },
      );
  }
}
