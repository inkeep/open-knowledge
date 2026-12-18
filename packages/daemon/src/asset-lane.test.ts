import { randomUUID } from 'node:crypto';
import {
  appendFileSync,
  type BigIntStats,
  chmodSync,
  copyFileSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  type PathLike,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  type StatOptions,
  type Stats,
  symlinkSync,
  truncateSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ASSET_RENAME_REFERENCE_CEILING } from '@inkeep/openknowledge-core';
import type { FetchLike } from '@inkeep/openknowledge-core/cloud-auth';
import type { FolderSyncSnapshotEntry } from '@inkeep/openknowledge-core/public-api';
import { resourceIdFromUuid } from '@inkeep/openknowledge-core/resource-ids';
import { ATOMIC_TEMP_PATH_RE, statMtimeMs } from '@inkeep/openknowledge-core/server';
import {
  CLOUD_UPLOAD_LIMITS,
  partsDigest,
  type UploadLimits,
} from '@inkeep/openknowledge-core/uploads';
import {
  type Attributes,
  type Meter,
  type MeterProvider,
  metrics,
  trace,
} from '@opentelemetry/api';
import { hrTimeToMilliseconds } from '@opentelemetry/core';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import { afterAll, afterEach, beforeAll, describe, expect, onTestFinished, test, vi } from 'vitest';
import { offlineRenameEvent } from '../../../test-support/offline-rename.test-helper.ts';
import type { AssetCustody } from './asset-custody.ts';
import { storedFilesReplacedByDocuments } from './asset-document-handoff.ts';
import {
  type CloudRecord,
  FakeCloud,
  type FakeFetchAnswer,
  type Refusal,
} from './asset-fake-cloud.test-helper.ts';
import { type AssetHttp, createAssetHttp, type PageNamesOutcome } from './asset-http.ts';
import {
  ASSET_OP_OUTCOMES,
  AssetLane,
  type AssetLaneConfig,
  type AssetLaneFs,
  assetStuckSubject,
  defaultAssetLaneFs,
  type LimitsAnswer,
} from './asset-lane.ts';
import {
  type AssetHold,
  type AssetId,
  type AssetNoticeReason,
  type AssetRecord,
  conflictSiblingName,
  type HoldReason,
  PATH_ADMITTED,
  PATH_EXCLUDED,
  type PathAdmission,
  type PathFold,
  parkingPath,
  pathFold,
  type RelPath,
  type Sha256Hex,
  type StatHints,
  settledEtag,
  sha256Bytes,
  wholeFileEtag,
} from './asset-model.ts';
import { BindingSafetyGate } from './binding-safety/binding-safety-gate.ts';
import type { EffectGate, SafetyEffectKind } from './binding-safety/safety-model.ts';
import { CustodyStore } from './custody-store.ts';
import { DISK_FULL, folderWideFailure } from './failure-classes.ts';
import { type FileId, fileIdOf } from './file-id.ts';
import { createFolderScope } from './folder-scope.ts';
import { createFolderSyncApi } from './folder-sync/api.ts';
import { FolderSyncAssets } from './folder-sync/asset-operations.ts';
import { CustodyLocalPhases, type LocalPhaseHost } from './folder-sync/local-phases.ts';
import { ManifestBuilder, SnapshotIndex } from './folder-sync/manifest.ts';
import type { FolderSyncSession } from './folder-sync/session.ts';
import { nameRouter } from './lane.ts';
import type { DaemonLogger } from './logger.ts';
import { StagingCopies } from './staging-copies.ts';
import { DEFAULT_RETRY_BACKOFF_MS, jitterBackoff } from './stuck-registry.ts';
import { shutdownDaemonTelemetry } from './telemetry.ts';
import { createAuthenticatedTransport } from './transport.ts';
import { Trash } from './trash.ts';

vi.mock('@inkeep/openknowledge-core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@inkeep/openknowledge-core')>()),
  CLOUD_UPLOAD_MAX_ASSET_BYTES: 20 * 1024 * 1024,
}));

const reportedFileIds = vi.hoisted(() => new Map<bigint, bigint>());

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  const reported = async <S extends Stats | BigIntStats>(
    stats: S,
    exact: () => Promise<BigIntStats>,
  ): Promise<S> => {
    if (reportedFileIds.size === 0) return stats;
    const id = reportedFileIds.get(typeof stats.ino === 'bigint' ? stats.ino : (await exact()).ino);
    if (id === undefined) return stats;
    return Object.assign(stats, {
      ino: typeof stats.ino === 'bigint' ? BigInt.asIntN(64, id) : Number(id),
    });
  };
  const lstat = async (path: PathLike, options?: StatOptions) =>
    reported(await fs.lstat(path, options), () => fs.lstat(path, { bigint: true }));
  const open = async (...args: Parameters<typeof fs.open>) => {
    const handle = await fs.open(...args);
    const stat = handle.stat.bind(handle);
    handle.stat = (async (options?: StatOptions) =>
      reported(await stat(options), () => stat({ bigint: true }))) as typeof handle.stat;
    return handle;
  };
  return { ...fs, lstat: lstat as typeof fs.lstat, open: open as typeof fs.open };
});

vi.mock('@inkeep/openknowledge-core/uploads', async (importOriginal) => {
  const original = await importOriginal<typeof import('@inkeep/openknowledge-core/uploads')>();
  return {
    ...original,
    CLOUD_UPLOAD_LIMITS: { ...original.CLOUD_UPLOAD_LIMITS, maxSize: 20 * 1024 * 1024 },
  };
});

function unavailableAdmission(): PathAdmission {
  return {
    kind: 'unavailable',
    error: Object.assign(new Error('spelling check denied'), { code: 'EACCES' }),
  };
}

function testAdmission(admitted: boolean | null): PathAdmission {
  return admitted === null ? unavailableAdmission() : admitted ? PATH_ADMITTED : PATH_EXCLUDED;
}

const WS = 'ws-1';
const ACTOR = 'ab12cd34';
const T = Date.UTC(2026, 8, 22, 13, 4, 5);
const STABILITY_MS = 40;
const LADDER_MS = DEFAULT_RETRY_BACKOFF_MS;

const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;
const PAIR_WINDOW_MS = 200;
const OVER_QUOTA: Refusal = { kind: 'over-quota', limitBytes: 100_000_000_000 };
const SILENT: DaemonLogger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
const ASSET_ACTION_KINDS = [
  'upload-create',
  'upload-status',
  'upload-part',
  'upload-complete',
  'upload-discard',
  'upload-drop',
  'upload-exclude',
  'settle',
  'forget',
  'open-hold',
  'release-hold',
  'notice',
  'move-local',
  'park-local',
  'rename-remote',
  'materialize',
  'redownload',
  'diverge',
  'mint',
  'replace',
  'trash-local',
  'tombstone-remote',
];
const SHA256_HEX = /^[0-9a-f]{64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function bytes(seed: number, length: number): Uint8Array {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) out[i] = (i * 131 + seed * 17 + 0xfe) & 0xff;
  out.set([0xff, 0xd8, 0xff, 0xe0].slice(0, length));
  return out;
}

function hex(data: Uint8Array): string {
  return Buffer.from(data).toString('hex');
}

function rel(path: string): RelPath {
  return path as RelPath;
}

interface LegacyAliasRow {
  readonly relPath: string;
  readonly assetId: string;
  readonly sha256: Sha256Hex;
  readonly hints: StatHints;
}

function seedLegacyAlias(custodyPath: string, alias: LegacyAliasRow): void {
  const raw = new DatabaseSync(custodyPath);
  try {
    raw
      .prepare(
        `INSERT INTO asset_alias
           (workspace_id, rel_path_fold, rel_path, asset_id, sha256, inode, size, file_modified_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        WS,
        pathFold(alias.relPath),
        alias.relPath,
        alias.assetId,
        alias.sha256,
        alias.hints.ino,
        alias.hints.size,
        alias.hints.mtimeMs,
      );
  } finally {
    raw.close();
  }
}

function legacyAliasPaths(custodyPath: string): string[] {
  const raw = new DatabaseSync(custodyPath);
  try {
    return raw
      .prepare('SELECT rel_path FROM asset_alias WHERE workspace_id = ? ORDER BY rel_path_fold')
      .all(WS)
      .map((row) => String(row.rel_path));
  } finally {
    raw.close();
  }
}

function useFakeClock(): void {
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
  });
  vi.setSystemTime(T);
}

async function elapse(ms: number): Promise<void> {
  if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(ms);
  else await new Promise((resolve) => setTimeout(resolve, ms));
}

const YIELD_DEADLINE_MS = 10_000;

function yieldToIo(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

async function yieldUntil(done: () => boolean, failure: string): Promise<void> {
  const deadline = performance.now() + YIELD_DEADLINE_MS;
  while (!done()) {
    if (performance.now() > deadline) throw new Error(failure);
    await yieldToIo();
  }
}

async function waitForSignal(
  signal: Promise<void>,
  progress: () => number,
  failure: string,
): Promise<void> {
  let settled = false;
  void signal.then(() => {
    settled = true;
  });
  let lastProgress = progress();
  let deadline = performance.now() + YIELD_DEADLINE_MS;
  while (!settled) {
    await yieldToIo();
    const currentProgress = progress();
    if (currentProgress !== lastProgress) {
      lastProgress = currentProgress;
      deadline = performance.now() + YIELD_DEADLINE_MS;
    }
    if (performance.now() > deadline) throw new Error(failure);
  }
}

type IoOp =
  | 'lstat'
  | 'readRange'
  | 'mkdir'
  | 'rename'
  | 'link'
  | 'unlink'
  | 'reserve'
  | 'writeChunks'
  | 'createChunks'
  | 'chmod'
  | 'fetchRecord'
  | 'createUpload'
  | 'sendPart'
  | 'uploadStatus'
  | 'completeUpload'
  | 'endUpload'
  | 'renamePath'
  | 'deletePath'
  | 'rewriteAssetLinks'
  | 'removeAssetLinks'
  | 'pageNames'
  | 'uploadLimits';

class IoTap {
  readonly counts: Partial<Record<IoOp, number>> = {};
  readonly reads: string[] = [];
  readonly failNext = new Map<IoOp, number>();
  crashAt: number | null = null;
  seen = 0;
  fired: IoOp | null = null;
  onHit: ((op: IoOp, count: number) => void) | null = null;

  hit(op: IoOp): void {
    this.counts[op] = (this.counts[op] ?? 0) + 1;
    this.seen++;
    this.onHit?.(op, this.counts[op]);
    if (this.crashAt !== null && this.seen === this.crashAt) {
      this.fired = op;
      throw new Error('injected crash');
    }
    const remaining = this.failNext.get(op) ?? 0;
    if (remaining > 0) {
      this.failNext.set(op, remaining - 1);
      throw new Error(`injected ${op} failure`);
    }
  }

  count(op: IoOp): number {
    return this.counts[op] ?? 0;
  }
}

function tappedFs(base: AssetLaneFs, tap: IoTap): AssetLaneFs {
  return {
    async lstat(absPath) {
      tap.hit('lstat');
      return base.lstat(absPath);
    },
    async readRange(absPath, start, length) {
      tap.hit('readRange');
      tap.reads.push(basename(absPath));
      return base.readRange(absPath, start, length);
    },
    async mkdir(absDir) {
      tap.hit('mkdir');
      return base.mkdir(absDir);
    },
    async rename(from, to) {
      tap.hit('rename');
      return base.rename(from, to);
    },
    async link(existingPath, newPath) {
      tap.hit('link');
      return base.link(existingPath, newPath);
    },
    async unlink(path) {
      tap.hit('unlink');
      return base.unlink(path);
    },
    async reserve(absPath) {
      tap.hit('reserve');
      return base.reserve(absPath);
    },
    async writeChunks(absPath, chunks, mode, created) {
      tap.hit('writeChunks');
      return base.writeChunks(absPath, chunks, mode, created);
    },
    async createChunks(absPath, chunks, mode, created) {
      tap.hit('createChunks');
      if (base.createChunks === undefined) throw new Error('the base fs creates no chunks');
      return base.createChunks(absPath, chunks, mode, created);
    },
    entries: (absDir) => base.entries(absDir),
    async chmod(absPath, mode) {
      tap.hit('chmod');
      return base.chmod(absPath, mode);
    },
    list: (folder) => base.list(folder),
  };
}

function actsOnceLanded(name: string, act: (abs: string) => void): AssetLaneFs {
  let acted = false;
  const once = (abs: string): void => {
    if (acted || basename(abs) !== name) return;
    acted = true;
    act(abs);
  };
  return {
    ...defaultAssetLaneFs,
    async link(existingPath, newPath) {
      await defaultAssetLaneFs.link(existingPath, newPath);
      once(newPath);
    },
    async rename(from, to) {
      await defaultAssetLaneFs.rename(from, to);
      once(to);
    },
  };
}

function tappedHttp(base: AssetHttp, tap: IoTap): AssetHttp {
  return {
    async fetchRecord(record, receive, signal) {
      tap.hit('fetchRecord');
      return base.fetchRecord(record, receive, signal);
    },
    async createUpload(input, options) {
      tap.hit('createUpload');
      return base.createUpload(input, options);
    },
    async sendPart(uploadId, partNumber, data, sha256, options) {
      tap.hit('sendPart');
      return base.sendPart(uploadId, partNumber, data, sha256, options);
    },
    async uploadStatus(uploadId, options) {
      tap.hit('uploadStatus');
      return base.uploadStatus(uploadId, options);
    },
    async completeUpload(uploadId, options) {
      tap.hit('completeUpload');
      return base.completeUpload(uploadId, options);
    },
    async endUpload(uploadId, mode, options) {
      tap.hit('endUpload');
      return base.endUpload(uploadId, mode, options);
    },
    async renamePath(fromPath, toPath, signal) {
      tap.hit('renamePath');
      return base.renamePath(fromPath, toPath, signal);
    },
    async deletePath(path, signal) {
      tap.hit('deletePath');
      return base.deletePath(path, signal);
    },
    async rewriteAssetLinks(fromPath, toPath, documentPaths, signal) {
      tap.hit('rewriteAssetLinks');
      return base.rewriteAssetLinks(fromPath, toPath, documentPaths, signal);
    },
    async removeAssetLinks(paths, documentPaths, signal) {
      tap.hit('removeAssetLinks');
      return base.removeAssetLinks(paths, documentPaths, signal);
    },
    async pageNames(pageIds, signal) {
      tap.hit('pageNames');
      return base.pageNames(pageIds, signal);
    },
    async uploadLimits(signal, sendTimeoutMs) {
      tap.hit('uploadLimits');
      return base.uploadLimits(signal, sendTimeoutMs);
    },
  };
}

interface Notice {
  readonly reason: AssetNoticeReason;
  readonly relPath: string;
  readonly detail: string | null;
}

type SurfaceRow = readonly [string, HoldReason, string];

interface SettleOptions {
  readonly listing?: () => readonly AssetRecord[];
  readonly until?: () => boolean;
  readonly rounds?: number;
}

interface Rig {
  readonly folder: string;
  readonly custodyPath: string;
  readonly store: CustodyStore;
  readonly custody: AssetCustody;
  readonly cloud: FakeCloud;
  readonly tap: IoTap;
  readonly notices: Notice[];
  readonly surface: { projected: SurfaceRow[] | null };
  readonly events: Array<Parameters<AssetLaneConfig['emit']>[0]>;
  readonly listingRequests: number;
  lane: AssetLane;
  handOverPending: boolean;
  newLane(): AssetLane;
  schedule(fn: () => Promise<void>): Promise<void>;
  write(relPath: string, data: Uint8Array): void;
  read(relPath: string): Uint8Array;
  files(): string[];
  hintsOf(relPath: string): StatHints;
  seedSettled(relPath: string, data: Uint8Array): CloudRecord;
  tick(listing?: () => readonly AssetRecord[]): Promise<void>;
  start(): Promise<void>;
  drainTransfers(): Promise<void>;
  drain(): Promise<void>;
  settle(options?: SettleOptions): Promise<void>;
  close(): Promise<void>;
}

const rigs: Rig[] = [];

interface RigOptions {
  readonly safety?: (folder: string, store: CustodyStore) => EffectGate;
}

function createRig(overrides: Partial<AssetLaneConfig> = {}, options: RigOptions = {}): Rig {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'ok-asset-lane-folder-')));
  const stateDir = mkdtempSync(join(tmpdir(), 'ok-asset-lane-state-'));
  const custodyPath = join(stateDir, 'custody.db');
  const store = CustodyStore.open(custodyPath, { logger: SILENT });
  const safety = options.safety?.(folder, store);
  const trash = new Trash({ boundFolder: folder, trashDir: join(stateDir, 'trash') });
  const cloud = new FakeCloud();
  const tap = new IoTap();
  const notices: Notice[] = [];
  const surface: { projected: SurfaceRow[] | null } = { projected: null };
  const events: Rig['events'] = [];
  let listingRequests = 0;
  let tail: Promise<void> = Promise.resolve();
  const schedule = (fn: () => Promise<void>): Promise<void> => {
    const run = tail.then(
      () => fn(),
      () => fn(),
    );
    tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };
  const stabilityMs = overrides.stabilityMs ?? STABILITY_MS;
  const staging = new StagingCopies({
    custody: store,
    workspaceId: WS,
    boundFolder: folder,
    logger: SILENT,
  });
  const newLane = (): AssetLane =>
    new AssetLane({
      workspaceId: WS,
      boundFolder: folder,
      actor: ACTOR,
      custody: store.assets,
      http: tappedHttp(cloud, tap),
      trash,
      docClaimed: () => new Set(),
      notice: (reason, relPath, detail) => notices.push({ reason, relPath, detail }),
      surface: {
        project: (holds) => {
          surface.projected = holds.map((hold) => [
            assetStuckSubject(hold.subject),
            hold.reason,
            hold.relPath,
          ]);
        },
      },
      schedule,
      emit: (event) => events.push(event),
      health: { diskFull: () => false, reportFolderWide: () => {} },
      logger: SILENT,
      fs: tappedFs(defaultAssetLaneFs, tap),
      now: () => Date.now(),
      stabilityMs,
      pairWindowMs: PAIR_WINDOW_MS,
      random: () => 0.5,
      reachCloud: async () => true,
      requestListing: () => {
        listingRequests += 1;
      },
      listingRefreshIntervalMs: () => 60_000,
      assetAdmission: () => PATH_ADMITTED,
      staging,
      ...(safety === undefined ? {} : { safety }),
      ...overrides,
    });
  const files = (): string[] => readdirSync(folder, { recursive: true, encoding: 'utf8' }).sort();
  const hintsOf = (relPath: string): StatHints => {
    const st = lstatSync(join(folder, relPath), { bigint: true });
    return { ino: fileIdOf(st), size: Number(st.size), mtimeMs: statMtimeMs(st) };
  };
  const fingerprint = (): string =>
    JSON.stringify([
      store.assets.settlements(WS),
      store.assets.holds(WS),
      store.assets.divergences(WS),
      store.assets.uploads(WS),
      cloud.uploads.length,
      cloud.replaces.length,
      cloud.renames.length,
      cloud.deletes.length,
      cloud.fetches.length,
      notices.length,
      files(),
    ]);
  const rig: Rig = {
    folder,
    custodyPath,
    store,
    custody: store.assets,
    cloud,
    tap,
    notices,
    surface,
    events,
    get listingRequests() {
      return listingRequests;
    },
    lane: newLane(),
    handOverPending: false,
    newLane,
    schedule,
    write: (relPath, data) => {
      const path = join(folder, relPath);
      const before = existsSync(path) ? lstatSync(path).mtimeMs : null;
      writeFileSync(path, data);
      if (before !== null && lstatSync(path).mtimeMs <= before) {
        const later = (before + 1000) / 1000;
        utimesSync(path, later, later);
      }
    },
    read: (relPath) => new Uint8Array(readFileSync(join(folder, relPath))),
    files,
    hintsOf,
    seedSettled(relPath, data) {
      rig.write(relPath, data);
      const record = cloud.seed(relPath, data);
      store.assets.settle(WS, {
        assetId: record.assetId,
        relPath: rel(relPath),
        sha256: record.sha256,
        byteLength: data.byteLength,
        hints: hintsOf(relPath),
      });
      return record;
    },
    tick: (listing = () => cloud.listing()) =>
      schedule(() => {
        const readEpoch = rig.lane.cloudEpoch;
        return rig.lane.tick(listing(), readEpoch, cloud.listedUploads());
      }),
    start() {
      rig.lane.observeWalk(files().map(rel));
      return rig.tick();
    },
    async drainTransfers() {
      await yieldUntil(() => rig.lane.inFlight === 0, 'asset lane transfers never drained');
      await schedule(async () => {});
    },
    async drain() {
      const hasPendingFolderSync = (): boolean =>
        rig.handOverPending &&
        [...cloud.sessions.values()].some(
          (session) => session.state === 'uploading' && session.input.naming === 'exact',
        );
      const hasPendingUploadStart = (): boolean =>
        [...cloud.sessions.values()].some(
          (session) =>
            session.state === 'uploading' &&
            cloud.calls.at(-1) ===
              `create ${session.input.target.kind === 'mint' ? session.input.name : session.input.target.assetId}` &&
            !cloud.uploads.some(
              (upload) => upload.name === session.input.name && upload.at >= session.createdAt,
            ),
        );
      for (let round = 0; round < 64; round++) {
        await yieldUntil(() => rig.lane.inFlight === 0, 'asset lane transfers never drained');
        const calls = cloud.calls.length;
        await yieldToIo();
        await schedule(async () => {});
        await elapse(0);
        const joined = tail;
        await joined;
        await yieldUntil(() => rig.lane.inFlight === 0, 'asset lane transfers never drained');
        let pendingFolderSync = hasPendingFolderSync();
        if (vi.isFakeTimers() && (pendingFolderSync || hasPendingUploadStart())) {
          await yieldToIo();
          await vi.advanceTimersToNextTimerAsync();
          if (pendingFolderSync) rig.handOverPending = false;
          await yieldToIo();
          await schedule(async () => {});
          await tail;
          await yieldUntil(() => rig.lane.inFlight === 0, 'asset lane transfers never drained');
          await vi.advanceTimersByTimeAsync(0);
          await yieldToIo();
          await schedule(async () => {});
          await tail;
          await yieldUntil(() => rig.lane.inFlight === 0, 'asset lane transfers never drained');
        }
        await yieldToIo();
        pendingFolderSync = hasPendingFolderSync();
        if (
          joined === tail &&
          rig.lane.inFlight === 0 &&
          cloud.calls.length === calls &&
          !pendingFolderSync
        ) {
          rig.handOverPending = false;
          return;
        }
      }
    },
    async settle({ listing, until, rounds = 80 }: SettleOptions = {}) {
      const quietRounds = Math.ceil(PAIR_WINDOW_MS / stabilityMs) + 2;
      let last = '';
      let quiet = 0;
      for (let round = 0; round < rounds; round++) {
        await rig.tick(listing);
        await rig.drain();
        if (until !== undefined) {
          if (until()) return;
        } else {
          const now = fingerprint();
          quiet = now === last ? quiet + 1 : 0;
          last = now;
          if (quiet >= quietRounds) return;
        }
        await elapse(stabilityMs);
      }
      throw new Error(`asset lane did not settle within ${rounds} rounds`);
    },
    async close() {
      await rig.lane.stop();
      store.close();
      rmSync(folder, { recursive: true, force: true });
      rmSync(stateDir, { recursive: true, force: true });
    },
  };
  rigs.push(rig);
  return rig;
}

interface CounterAdd {
  readonly name: string;
  readonly value: number;
  readonly attrs: Attributes;
}

const counterAdds: CounterAdd[] = [];
const gaugeRecords: CounterAdd[] = [];
const recordingMeter = {
  createCounter: (name: string) => ({
    add: (value: number, attrs?: Attributes) => {
      counterAdds.push({ name, value, attrs: attrs ?? {} });
    },
  }),
  createGauge: (name: string) => ({
    record: (value: number, attrs?: Attributes) => {
      gaugeRecords.push({ name, value, attrs: attrs ?? {} });
    },
  }),
} as unknown as Meter;
const spanExporter = new InMemorySpanExporter();

function cappedMints(): number {
  return spanExporter
    .getFinishedSpans()
    .filter(
      (span) =>
        span.name === 'daemon.asset.op' &&
        span.attributes['asset.op'] === 'mint' &&
        span.attributes['asset.outcome'] === 'capped',
    ).length;
}

beforeAll(async () => {
  await shutdownDaemonTelemetry();
  const meterProvider: MeterProvider = { getMeter: () => recordingMeter };
  metrics.setGlobalMeterProvider(meterProvider);
  trace.setGlobalTracerProvider(
    new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(spanExporter)] }),
  );
});

afterAll(async () => {
  metrics.disable();
  trace.disable();
  await shutdownDaemonTelemetry();
});

afterEach(async () => {
  for (const rig of rigs.splice(0)) await rig.close();
  vi.useRealTimers();
});

describe('AssetLane', () => {
  test('an exclusion saved between digest chunks stops further private byte reads', async () => {
    let scope: ReturnType<typeof createFolderScope>;
    let privateReads = 0;
    const rig = createRig({
      assetAdmission: (path) => scope.assetAdmission(path),
      fs: {
        ...defaultAssetLaneFs,
        async readRange(path, start, length) {
          const chunk = await defaultAssetLaneFs.readRange(path, start, length);
          if (path === join(rig.folder, 'private.jpg')) {
            privateReads++;
            if (privateReads === 1) writeFileSync(join(rig.folder, '.gitignore'), 'private.jpg\n');
          }
          return chunk;
        },
      },
    });
    scope = createFolderScope(rig.folder);
    const privateBytes = bytes(17, 5 * 1024 * 1024);
    const control = bytes(18, 400);
    rig.write('private.jpg', privateBytes);
    rig.write('control.jpg', control);
    await rig.start();
    await rig.settle();
    expect(privateReads).toBe(1);
    expect(rig.cloud.byPath('private.jpg')).toBeNull();
    expect(rig.cloud.byPath('control.jpg')?.bytes).toEqual(control);
    expect(Buffer.compare(rig.read('private.jpg'), privateBytes)).toBe(0);
  });

  test('a chunked writer produces exactly one upload of the full bytes', async () => {
    useFakeClock();
    const rig = createRig({ stabilityMs: 60 });
    const chunks = Array.from({ length: 10 }, (_, i) => bytes(i + 1, 300));
    const full = new Uint8Array(chunks.flatMap((chunk) => [...chunk]));
    await rig.tick();

    for (const chunk of chunks) {
      appendFileSync(join(rig.folder, 'photo.png'), chunk);
      rig.lane.touch([rel('photo.png')]);
      await elapse(20);
      await rig.schedule(async () => {});
    }
    await rig.settle();

    expect(rig.cloud.uploads.map((u) => [u.name, u.folder, u.outcome, hex(u.bytes)])).toEqual([
      ['photo.png', '', 'stored', hex(full)],
    ]);
    expect(hex(rig.read('photo.png'))).toBe(hex(full));
    expect(rig.custody.settlements(WS)).toEqual([
      {
        assetId: '00000000-0000-4000-8000-000000000001',
        relPath: 'photo.png',
        relPathFold: 'photo.png',
        sha256: sha256Bytes(full),
        byteLength: 3000,
        hints: rig.hintsOf('photo.png'),
        seq: 1,
      },
    ]);
  });

  test('a 4 GiB sparse file yields one hold and reads no bytes', async () => {
    useFakeClock();
    const rig = createRig();
    const abs = join(rig.folder, 'huge.mp4');
    writeFileSync(abs, '');
    truncateSync(abs, 4 * 1024 ** 3);
    const hints = rig.hintsOf('huge.mp4');

    await rig.start();
    await elapse(STABILITY_MS);
    await rig.tick();

    expect(rig.tap.count('readRange')).toBe(0);
    expect(rig.custody.holds(WS)).toEqual([
      {
        subject: { kind: 'path', fold: 'huge.mp4' },
        relPath: 'huge.mp4',
        reason: 'too-large',
        fingerprint: {
          kind: 'stat',
          hints: { ino: hints.ino, size: 4294967296, mtimeMs: hints.mtimeMs },
        },
        firstSeenMs: T + STABILITY_MS,
      },
    ]);
    expect(rig.surface.projected).toEqual([['asset:huge.mp4', 'too-large', 'huge.mp4']]);

    for (let i = 0; i < 10; i++) {
      await elapse(STABILITY_MS);
      await rig.tick();
    }
    expect(rig.cloud.uploads).toEqual([]);
    expect(rig.custody.holds(WS)).toHaveLength(1);
    expect(rig.surface.projected).toEqual([['asset:huge.mp4', 'too-large', 'huge.mp4']]);
    expect(rig.tap.count('readRange')).toBe(0);
  });

  test('a failure injected at any one I/O step, then a restart, converges to the same end state', async () => {
    useFakeClock();
    const E0 = bytes(1, 40);
    const E1 = bytes(2, 48);
    const O = bytes(3, 32);
    const G = bytes(4, 24);
    const C = bytes(5, 56);
    const F = bytes(6, 64);
    const seed = (rig: Rig): void => {
      const edited = rig.seedSettled('edited.png', E0);
      const moved = rig.seedSettled('old-name.png', O);
      const gone = rig.seedSettled('gone.png', G);
      rig.write('edited.png', E1);
      rig.cloud.renameRecord(moved.assetId, 'new-name.png');
      rig.cloud.remove(gone.assetId);
      rig.cloud.seed('cloud-only.png', C);
      rig.write('fresh.png', F);
      expect(edited.assetId).toBe('00000000-0000-4000-8000-000000000001');
    };
    const snapshot = (rig: Rig) => ({
      files: Object.fromEntries(rig.files().map((f) => [f, hex(rig.read(f))])),
      cloud: rig.cloud.pathsToSha(),
      custody: rig.custody.settlements(WS).map((s) => [s.assetId, s.relPath, s.sha256]),
    });
    const expected = {
      files: {
        'cloud-only.png': hex(C),
        'edited.png': hex(E1),
        'fresh.png': hex(F),
        'new-name.png': hex(O),
      },
      cloud: {
        'cloud-only.png': sha256Bytes(C),
        'edited.png': sha256Bytes(E1),
        'fresh.png': sha256Bytes(F),
        'new-name.png': sha256Bytes(O),
      },
      custody: [
        ['00000000-0000-4000-8000-000000000001', 'edited.png', sha256Bytes(E1)],
        ['00000000-0000-4000-8000-000000000002', 'new-name.png', sha256Bytes(O)],
        ['00000000-0000-4000-8000-000000000004', 'cloud-only.png', sha256Bytes(C)],
        ['00000000-0000-4000-8000-000000000005', 'fresh.png', sha256Bytes(F)],
      ],
    };
    const assertConverged = (rig: Rig, label: string): void => {
      expect(snapshot(rig), label).toEqual(expected);
      for (const settlement of rig.custody.settlements(WS)) {
        expect(settlement.hints, `${label}: hints of ${settlement.relPath}`).toEqual(
          rig.hintsOf(settlement.relPath),
        );
      }
      expect(new Set(rig.custody.settlements(WS).map((s) => s.assetId)).size, label).toBe(4);
    };

    const repaired: number[] = [];
    const untouched: number[] = [];
    let terminal = 0;
    for (let n = 1; n <= 400 && terminal === 0; n++) {
      const rig = createRig();
      seed(rig);
      rig.tap.crashAt = n;
      await rig.start();
      await rig.settle();
      const fired = rig.tap.fired;
      const intermediate = JSON.stringify(snapshot(rig)) === JSON.stringify(expected);
      await rig.lane.stop();
      rig.tap.crashAt = null;
      rig.lane = rig.newLane();
      await rig.start();
      await rig.settle();
      assertConverged(rig, `after a crash at I/O op ${n} (${fired ?? 'none'})`);
      await rig.close();
      rigs.pop();
      if (fired === null) terminal = n;
      else (intermediate ? untouched : repaired).push(n);
    }
    expect(terminal).toBeGreaterThan(10);
    expect(repaired.length).toBeGreaterThan(0);
  });

  test.each([
    [168_000, '168s', 167_000],
    [30_000, '30s', 29_000],
  ])(
    'a 429 with Retry-After %i ms closes the upload leg for the whole window',
    async (retryAfterMs, detail, shortOfMs) => {
      useFakeClock();
      const rig = createRig();
      const P = bytes(7, 100);
      const Q = bytes(8, 90);
      rig.write('photo.png', P);
      rig.cloud.refuse('photo.png', { kind: 'throttled', retryAfterMs });

      await rig.start();
      await elapse(STABILITY_MS);
      await rig.tick();
      await rig.drain();
      expect(rig.notices).toEqual([
        { reason: 'asset-uploads-waiting', relPath: 'photo.png', detail },
      ]);
      expect(rig.cloud.uploads.map((u) => [u.name, u.outcome])).toEqual([
        ['photo.png', 'throttled'],
      ]);

      rig.write('banner.png', Q);
      rig.lane.touch([rel('banner.png')]);
      for (let i = 0; i < 10; i++) {
        await elapse(shortOfMs / 10);
        await rig.tick();
        await rig.drain();
      }
      expect(rig.cloud.uploads).toHaveLength(1);
      expect(rig.custody.settlements(WS)).toEqual([]);

      rig.cloud.uploadGate = async ({ name }) => {
        if (name !== 'banner.png') return;
        await yieldUntil(
          () => rig.cloud.uploads.some((u) => u.name === 'photo.png' && u.outcome === 'stored'),
          'the retried photo.png never reached the cloud',
        );
      };
      await elapse(1_000);
      await rig.settle();
      expect(rig.cloud.uploads.map((u) => [u.name, u.outcome, hex(u.bytes)]).sort()).toEqual([
        ['banner.png', 'stored', hex(Q)],
        ['photo.png', 'stored', hex(P)],
        ['photo.png', 'throttled', ''],
      ]);
      expect(
        rig.custody
          .settlements(WS)
          .map((s) => [s.relPath, s.sha256])
          .sort(),
      ).toEqual([
        ['banner.png', sha256Bytes(Q)],
        ['photo.png', sha256Bytes(P)],
      ]);
      expect(rig.notices).toHaveLength(1);
    },
  );

  test('a leg wake whose timer fires before the lane clock reaches it still retries once the window ends', async () => {
    useFakeClock();
    let clockBehindMs = 0;
    const rig = createRig({ now: () => Date.now() - clockBehindMs });
    rig.write('photo.png', bytes(45, 100));
    rig.cloud.refuse('photo.png', { kind: 'throttled', retryAfterMs: 1_000 });

    await rig.start();
    await elapse(STABILITY_MS);
    await rig.tick();
    await rig.drain();
    expect(rig.cloud.uploads.map((u) => [u.name, u.outcome])).toEqual([['photo.png', 'throttled']]);

    clockBehindMs = 5;
    await elapse(1_000);
    await rig.drain();
    clockBehindMs = 0;
    await elapse(30_000);
    await rig.drain();
    const retried = (): boolean => rig.cloud.uploads.some((u) => u.outcome === 'stored');
    for (let step = 0; step < 20 && !retried(); step++) {
      await elapse(1);
      await rig.drain();
    }

    expect(rig.cloud.uploads.map((u) => [u.name, u.outcome])).toEqual([
      ['photo.png', 'throttled'],
      ['photo.png', 'stored'],
    ]);
  });

  test('a forward clock jump re-arms a due asset wake before the native timer fires', async () => {
    useFakeClock();
    let clockForwardMs = 0;
    const rig = createRig({ now: () => Date.now() + clockForwardMs });
    const payload = bytes(46, 100);
    rig.write('photo.png', payload);
    rig.cloud.refuse('photo.png', { kind: 'throttled', retryAfterMs: 1_000 });

    await rig.start();
    await elapse(STABILITY_MS);
    await rig.tick();
    await rig.drain();
    expect(rig.cloud.uploads.map((u) => [u.name, u.outcome])).toEqual([['photo.png', 'throttled']]);

    clockForwardMs = 1_000;
    rig.lane.touch([rel('photo.png')]);
    await elapse(1);
    await yieldToIo();
    await rig.drain();

    expect(rig.cloud.uploads.map((u) => [u.name, u.outcome])).toEqual([
      ['photo.png', 'throttled'],
      ['photo.png', 'stored'],
    ]);
  });

  test('a rate limit that pauses the leg for several windows in a row notices once for the whole episode', async () => {
    useFakeClock();
    const rig = createRig();
    const P = bytes(42, 100);
    const Q = bytes(43, 90);
    const R = bytes(44, 80);
    rig.write('photo.png', P);
    rig.cloud.refuse('photo.png', { kind: 'throttled', retryAfterMs: 30_000 });

    await rig.start();
    await elapse(STABILITY_MS);
    await rig.tick();
    await rig.drain();

    rig.write('banner.png', Q);
    rig.write('cover.png', R);
    rig.cloud.refuse('banner.png', { kind: 'throttled', retryAfterMs: 20_000 });
    rig.cloud.refuse(
      'cover.png',
      { kind: 'throttled', retryAfterMs: 20_000 },
      {
        kind: 'throttled',
        retryAfterMs: 10_000,
      },
    );
    rig.lane.touch([rel('banner.png'), rel('cover.png')]);
    await elapse(STABILITY_MS);
    await rig.tick();
    await rig.drain();

    for (const windowMs of [30_000, 20_000, 20_000, 10_000]) {
      await elapse(windowMs);
      await rig.settle();
    }

    expect(
      rig.cloud.uploads
        .filter((u) => u.outcome === 'throttled')
        .map((u) => u.name)
        .sort(),
    ).toEqual(['banner.png', 'cover.png', 'cover.png', 'photo.png']);
    expect(
      rig.custody
        .settlements(WS)
        .map((s) => [s.relPath, s.sha256])
        .sort(),
    ).toEqual([
      ['banner.png', sha256Bytes(Q)],
      ['cover.png', sha256Bytes(R)],
      ['photo.png', sha256Bytes(P)],
    ]);
    expect(rig.custody.holds(WS)).toEqual([]);
    expect(rig.notices).toEqual([
      { reason: 'asset-uploads-waiting', relPath: 'photo.png', detail: '30s' },
    ]);
  });

  test('a rate limit after the throttled uploads have all landed is a new episode with its own notice', async () => {
    useFakeClock();
    const rig = createRig();
    const P = bytes(45, 100);
    const Q = bytes(46, 90);
    rig.write('photo.png', P);
    rig.cloud.refuse('photo.png', { kind: 'throttled', retryAfterMs: 30_000 });

    await rig.start();
    await elapse(STABILITY_MS);
    await rig.tick();
    await rig.drain();
    await elapse(30_000);
    await rig.settle();
    expect(rig.custody.settlements(WS).map((s) => s.relPath)).toEqual(['photo.png']);

    rig.write('banner.png', Q);
    rig.cloud.refuse('banner.png', { kind: 'throttled', retryAfterMs: 20_000 });
    rig.lane.touch([rel('banner.png')]);
    await rig.settle({ until: () => rig.notices.length === 2 });
    await elapse(20_000);
    await rig.settle();

    expect(
      rig.custody
        .settlements(WS)
        .map((s) => [s.relPath, s.sha256])
        .sort(),
    ).toEqual([
      ['banner.png', sha256Bytes(Q)],
      ['photo.png', sha256Bytes(P)],
    ]);
    expect(rig.notices).toEqual([
      { reason: 'asset-uploads-waiting', relPath: 'photo.png', detail: '30s' },
      { reason: 'asset-uploads-waiting', relPath: 'banner.png', detail: '20s' },
    ]);
  });

  test('a 507 closes the leg on the ladder and notices once until an upload resumes', async () => {
    useFakeClock();
    const rig = createRig();
    const P = bytes(9, 100);
    rig.write('photo.png', P);
    rig.cloud.refuse('photo.png', { kind: 'storage-full' }, { kind: 'storage-full' });

    await rig.start();
    await elapse(STABILITY_MS);
    await rig.tick();
    await rig.drain();
    const t0 = rig.cloud.uploads[0]?.at ?? Number.NaN;
    for (let i = 0; i < 10; i++) {
      await elapse(100);
      await rig.tick();
      await rig.drain();
    }
    expect(rig.cloud.uploads.map((u) => [u.at - t0, u.outcome])).toEqual([[0, 'storage-full']]);

    await elapse(1_000);
    await rig.tick();
    await rig.drain();
    await elapse(5_000);
    await rig.tick();
    await rig.drain();
    expect(rig.cloud.uploads.map((u) => [u.at - t0, u.outcome])).toEqual([
      [0, 'storage-full'],
      [2_000, 'storage-full'],
    ]);
    expect(rig.notices).toEqual([
      { reason: 'asset-storage-full', relPath: 'photo.png', detail: null },
    ]);

    await elapse(5_000);
    await rig.settle();
    expect(rig.cloud.uploads.map((u) => [u.at - t0, u.outcome])).toEqual([
      [0, 'storage-full'],
      [2_000, 'storage-full'],
      [12_000, 'stored'],
    ]);
    expect(rig.notices).toEqual([
      { reason: 'asset-storage-full', relPath: 'photo.png', detail: null },
      { reason: 'asset-uploads-resumed', relPath: 'photo.png', detail: null },
    ]);
    expect(rig.custody.settlements(WS).map((s) => [s.relPath, s.sha256, s.hints])).toEqual([
      ['photo.png', sha256Bytes(P), rig.hintsOf('photo.png')],
    ]);
  });

  async function tickFor(rig: Rig, ms: number, step = 100): Promise<void> {
    for (let waited = 0; waited < ms; waited += step) {
      await elapse(step);
      await rig.tick();
      for (let i = 0; i < 20; i++) await yieldToIo();
    }
  }

  test('an upload that lands while a 429 holds after a 507 keeps the Retry-After window, and says uploads resumed only once that window has drained', async () => {
    useFakeClock();
    const rig = createRig();
    const { promise: completeHeld, resolve: releaseComplete } = Promise.withResolvers<void>();
    rig.cloud.completeGate = async () => {
      await completeHeld;
    };
    rig.write('open.png', bytes(1, 100));
    rig.lane.observeWalk(rig.files().map(rel));
    await tickFor(rig, 2_000, STABILITY_MS);

    rig.write('full.png', bytes(2, 100));
    rig.cloud.refuse(
      'full.png',
      { kind: 'storage-full' },
      { kind: 'throttled', retryAfterMs: 60_000 },
    );
    rig.lane.touch([rel('full.png')]);
    await tickFor(rig, 3_500, STABILITY_MS);
    await yieldUntil(
      () => rig.cloud.uploads.some((u) => u.name === 'full.png' && u.outcome === 'throttled'),
      'full.png was never answered 429',
    );
    const throttledAt =
      rig.cloud.uploads.find((u) => u.name === 'full.png' && u.outcome === 'throttled')?.at ??
      Number.NaN;
    expect(Number.isFinite(throttledAt)).toBe(true);

    releaseComplete();
    await tickFor(rig, 5_000);
    await yieldUntil(() => rig.lane.inFlight === 0, 'open.png never landed');
    expect(rig.cloud.uploads.filter((u) => u.name === 'full.png').map((u) => u.outcome)).toEqual([
      'storage-full',
      'throttled',
    ]);
    expect(rig.notices.map((n) => n.reason)).toEqual([
      'asset-storage-full',
      'asset-uploads-waiting',
    ]);
    expect(
      trail(rig)
        .filter((line) => line.startsWith('full.png'))
        .at(-1),
    ).toBe('full.png leg-paused rate-limited');

    await tickFor(rig, 60_000, 1_000);
    await rig.settle();
    const stored = rig.cloud.uploads.find((u) => u.name === 'full.png' && u.outcome === 'stored');
    expect((stored?.at ?? Number.NaN) - throttledAt).toBeGreaterThanOrEqual(60_000);
    expect(rig.notices.map((n) => n.reason)).toEqual([
      'asset-storage-full',
      'asset-uploads-waiting',
      'asset-uploads-resumed',
    ]);
  });

  test('a 507 answered after a 429 does not shorten the Retry-After window, and the files keep saying rate limited', async () => {
    useFakeClock();
    const rig = createRig();
    const { promise: secondHeld, resolve: releaseSecond } = Promise.withResolvers<void>();
    rig.cloud.createGate = async (name) => {
      if (name === 'b.png') await secondHeld;
    };
    rig.write('a.png', bytes(1, 100));
    rig.write('b.png', bytes(2, 100));
    rig.cloud.refuse('a.png', { kind: 'throttled', retryAfterMs: 60_000 });
    rig.cloud.refuse('b.png', { kind: 'storage-full' });
    rig.lane.observeWalk(rig.files().map(rel));
    await tickFor(rig, 400, STABILITY_MS);
    await yieldUntil(
      () => rig.cloud.uploads.some((u) => u.outcome === 'throttled'),
      'a.png was never answered 429',
    );
    const throttledAt = rig.cloud.uploads.find((u) => u.outcome === 'throttled')?.at ?? Number.NaN;
    expect(Number.isFinite(throttledAt)).toBe(true);

    releaseSecond();
    await tickFor(rig, 10_000);
    await yieldUntil(
      () => rig.cloud.uploads.some((u) => u.name === 'b.png' && u.outcome === 'storage-full'),
      'b.png was never answered 507',
    );
    expect(rig.cloud.uploads.filter((u) => u.at > throttledAt).map((u) => u.outcome)).toEqual([
      'storage-full',
    ]);
    expect(
      trail(rig)
        .filter((line) => line.includes('leg-paused'))
        .slice(-2),
    ).toEqual(['a.png leg-paused rate-limited', 'b.png leg-paused rate-limited']);

    await tickFor(rig, 60_000, 1_000);
    await yieldUntil(
      () => rig.cloud.uploads.filter((u) => u.outcome === 'stored').length === 2,
      'a.png and b.png were never stored',
    );
    const created = rig.cloud.uploads.filter((u) => u.outcome === 'stored');
    expect(created.map((u) => u.name).sort()).toEqual(['a.png', 'b.png']);
    for (const upload of created) expect(upload.at - throttledAt).toBeGreaterThanOrEqual(60_000);
  });

  test('a local edit whose replace finds the attachment deleted in the cloud lands as a new attachment at its path', async () => {
    useFakeClock();
    const rig = createRig();
    const A = bytes(12, 100);
    const B = bytes(13, 110);
    const record = rig.seedSettled('photo.png', A);
    rig.write('photo.png', B);
    rig.cloud.createGate = async () => {
      rig.cloud.createGate = null;
      rig.cloud.remove(record.assetId);
    };

    rig.lane.touch([rel('photo.png')]);
    await rig.settle({
      until: () =>
        rig.cloud.replaces.length > 0 && rig.cloud.pathsToSha()['photo.png'] === sha256Bytes(B),
    });
    await rig.settle();

    expect(rig.cloud.replaces).toEqual([{ assetId: record.assetId, outcome: 'record-gone' }]);
    expect(rig.cloud.pathsToSha()).toEqual({ 'photo.png': sha256Bytes(B) });
    expect([...rig.cloud.records.keys()]).not.toContain(record.assetId);
    expect(hex(rig.read('photo.png'))).toBe(hex(B));
    expect(rig.custody.byAssetId(WS, record.assetId)).toBeNull();
    expect(rig.custody.settlements(WS).map((s) => [s.relPath, s.sha256])).toEqual([
      ['photo.png', sha256Bytes(B)],
    ]);
    expect(rig.custody.uploads(WS)).toEqual([]);
    expect(rig.custody.holds(WS)).toEqual([]);
    expect(rig.files()).toEqual(['photo.png']);
    expect(rig.notices).toEqual([
      { reason: 'asset-cloud-delete-reversed', relPath: 'photo.png', detail: null },
    ]);
    expect(rig.listingRequests).toBeGreaterThan(0);
  });

  test.each(['create', 'complete'])(
    'a stale replace answered at %s settles matching cloud bytes without a conflict copy',
    async (phase) => {
      useFakeClock();
      const rig = createRig();
      const A = bytes(10, 100);
      const B = bytes(11, 110);
      const record = rig.seedSettled('photo.png', A);
      const priorEtag = record.etag;
      const listing = rig.cloud.listing();
      rig.write('photo.png', B);
      const localHints = rig.hintsOf('photo.png');
      let restored = false;
      const restore = async () => {
        if (restored) return;
        expect(rig.custody.uploadAt(WS, pathFold('photo.png'))).toMatchObject({
          sha256: sha256Bytes(B),
          intent: { kind: 'replace', assetId: record.assetId, ifMatch: priorEtag },
        });
        rig.cloud.overwrite(record.assetId, B);
        restored = true;
      };
      if (phase === 'create') rig.cloud.createGate = restore;
      else rig.cloud.completeGate = restore;

      const eventsBeforeReplace = rig.events.length;
      rig.lane.touch([rel('photo.png')]);
      await rig.settle({
        listing: () => listing,
        until: () => rig.cloud.replaces.length > 0 && rig.custody.uploads(WS).length === 0,
      });

      expect(restored).toBe(true);
      expect(rig.cloud.replaces).toEqual([{ assetId: record.assetId, outcome: 'stale' }]);
      expect(rig.tap.count('completeUpload')).toBe(phase === 'complete' ? 1 : 0);
      expect(rig.events.slice(eventsBeforeReplace)).toContainEqual({
        kind: 'upload-settled',
        relPath: 'photo.png',
        finalPath: 'photo.png',
      });
      expect(hex(rig.read('photo.png'))).toBe(hex(B));
      expect(rig.custody.settlements(WS).map((s) => [s.relPath, s.sha256, settledEtag(s)])).toEqual(
        [['photo.png', sha256Bytes(B), record.etag]],
      );
      expect.soft(rig.files()).toEqual(['photo.png']);
      expect.soft(rig.notices).toEqual([]);
      expect.soft(rig.hintsOf('photo.png')).toEqual(localHints);
      const transfers = {
        fetches: rig.cloud.fetches.length,
        parts: rig.tap.count('sendPart'),
        uploads: rig.cloud.uploads.length,
      };

      await rig.settle();

      expect.soft(rig.cloud.pathsToSha()).toEqual({ 'photo.png': sha256Bytes(B) });
      expect
        .soft({
          fetches: rig.cloud.fetches.length,
          parts: rig.tap.count('sendPart'),
          uploads: rig.cloud.uploads.length,
        })
        .toEqual(transfers);
      expect(rig.custody.uploads(WS)).toEqual([]);
    },
  );

  test('a stale replace keeps the local bytes as a conflict sibling and adopts the cloud bytes', async () => {
    useFakeClock();
    const rig = createRig();
    const A = bytes(10, 100);
    const B = bytes(11, 110);
    const C = bytes(12, 120);
    const record = rig.seedSettled('photo.png', A);
    const stale = rig.cloud.listing();
    rig.write('photo.png', B);
    rig.cloud.overwrite(record.assetId, C);

    rig.lane.touch([rel('photo.png')]);
    await rig.settle({ listing: () => stale, until: () => rig.files().length === 2 });

    const sibling = rig.files().find((f) => f !== 'photo.png');
    expect(sibling).toMatch(/^photo\.png\.sync-conflict-\d{8}-\d{6}-ab12cd34$/);
    expect(rig.files()).toEqual(['photo.png', sibling]);
    expect(hex(rig.read('photo.png'))).toBe(hex(C));
    expect(hex(rig.read(sibling ?? ''))).toBe(hex(B));
    expect(rig.cloud.replaces).toEqual([{ assetId: record.assetId, outcome: 'stale' }]);
    expect(rig.custody.divergences(WS)).toEqual([]);
    expect(rig.custody.settlements(WS).map((s) => [s.relPath, s.sha256])).toEqual([
      ['photo.png', sha256Bytes(C)],
    ]);
    expect(rig.notices).toEqual([
      { reason: 'asset-kept-both', relPath: 'photo.png', detail: sibling },
    ]);

    await rig.settle();
    expect(rig.cloud.pathsToSha()).toEqual({
      'photo.png': sha256Bytes(C),
      [sibling ?? '']: sha256Bytes(B),
    });
    expect(rig.custody.settlements(WS).map((s) => [s.relPath, s.sha256, s.hints])).toEqual([
      ['photo.png', sha256Bytes(C), rig.hintsOf('photo.png')],
      [sibling, sha256Bytes(B), rig.hintsOf(sibling ?? '')],
    ]);
  });

  test('a body newer than the listing waits for a fresh listing instead of refetching each tick', async () => {
    const rig = createRig();
    const P = bytes(23, 72);
    const newer = bytes(24, 76);
    const record = rig.cloud.seed('photo.png', P);
    rig.cloud.fetchGate = async () => ({
      kind: 'serve',
      bytes: newer,
      etag: wholeFileEtag(sha256Bytes(newer)),
    });

    await rig.start();
    await rig.drain();
    await rig.tick(() => [record]);
    await rig.drain();
    await rig.tick(() => [record]);
    await rig.drain();

    expect(rig.cloud.fetches).toHaveLength(1);
    expect(rig.files()).toEqual([]);
    expect(rig.custody.holds(WS)).toEqual([]);
  });

  test('an overloaded brain refusing one download pauses every download until its Retry-After, then they all land without another tick', async () => {
    useFakeClock();
    const rig = createRig({ widths: { fetch: 1, upload: 2, path: 4 } });
    const names = ['a.png', 'b.png', 'c.png', 'd.png'];
    const contents = names.map((_, i) => bytes(70 + i, 40 + i));
    for (const [i, name] of names.entries()) rig.cloud.seed(name, contents[i] as Uint8Array);
    let refusals = 0;
    rig.cloud.fetchGate = async (record) => {
      if (refusals === 0) {
        refusals++;
        return { kind: 'throttled', retryAfterMs: 15_000 };
      }
      const stored = rig.cloud.records.get(record.assetId);
      return stored === undefined
        ? { kind: 'gone' }
        : { kind: 'serve', bytes: stored.bytes, etag: stored.etag };
    };

    await rig.start();
    await rig.drain();
    expect(rig.cloud.fetches).toHaveLength(1);
    for (let waited = 0; waited < 14_000; waited += 2_000) {
      await elapse(2_000);
      await rig.tick();
      await rig.drain();
    }
    expect(rig.cloud.fetches).toHaveLength(1);

    for (let round = 0; round < 20 && rig.files().length < names.length; round++) {
      await elapse(STABILITY_MS * 10);
      await rig.drain();
    }

    expect(rig.files()).toEqual(names);
    expect(names.map((name) => hex(rig.read(name)))).toEqual(contents.map(hex));
    expect(rig.cloud.fetches).toHaveLength(names.length + 1);
  });

  test('an asset still uploading backs off only that download for its Retry-After while the others land', async () => {
    useFakeClock();
    const rig = createRig({ widths: { fetch: 1, upload: 2, path: 4 } });
    const names = ['a.png', 'b.png', 'c.png'];
    const contents = names.map((_, i) => bytes(90 + i, 48 + i));
    for (const [i, name] of names.entries()) rig.cloud.seed(name, contents[i] as Uint8Array);
    const notReady = rig.cloud.records.values().next().value?.assetId;
    let refused = false;
    rig.cloud.fetchGate = async (record) => {
      if (!refused && record.assetId === notReady) {
        refused = true;
        return { kind: 'transient', retryAfterMs: 15_000 };
      }
      const stored = rig.cloud.records.get(record.assetId);
      return stored === undefined
        ? { kind: 'gone' }
        : { kind: 'serve', bytes: stored.bytes, etag: stored.etag };
    };

    await rig.start();
    await rig.settle({ until: () => rig.files().length === names.length - 1 });
    expect(rig.files()).toHaveLength(names.length - 1);
    const fetchesBeforeDelay = rig.cloud.fetches.length;
    expect(fetchesBeforeDelay).toBe(names.length);

    for (let waited = 0; waited < 14_000; waited += 2_000) {
      await elapse(2_000);
      await rig.tick();
      await rig.drain();
    }
    expect(rig.cloud.fetches).toHaveLength(fetchesBeforeDelay);

    await elapse(2_000);
    await rig.settle({ until: () => rig.files().length === names.length });
    expect(rig.files()).toEqual(names);
    expect(rig.cloud.fetches).toHaveLength(names.length + 1);
  });

  test('a shorter Retry-After answered while a longer one holds does not end the download pause early', async () => {
    useFakeClock();
    const pauses: object[] = [];
    const rig = createRig({
      widths: { fetch: 2, upload: 2, path: 4 },
      logger: {
        ...SILENT,
        info: (obj) => {
          if ('event' in obj && obj.event === 'asset.fetches-paused') pauses.push(obj);
        },
      },
    });
    const names = ['a.png', 'b.png', 'c.png'];
    const contents = names.map((_, i) => bytes(80 + i, 44 + i));
    for (const [i, name] of names.entries()) rig.cloud.seed(name, contents[i] as Uint8Array);
    let calls = 0;
    rig.cloud.fetchGate = async (record) => {
      calls++;
      if (calls === 1) return { kind: 'throttled', retryAfterMs: 15_000 };
      if (calls === 2) {
        await yieldUntil(() => pauses.length > 0, 'the 15 s download pause never landed');
        return { kind: 'throttled', retryAfterMs: 1_000 };
      }
      const stored = rig.cloud.records.get(record.assetId);
      return stored === undefined
        ? { kind: 'gone' }
        : { kind: 'serve', bytes: stored.bytes, etag: stored.etag };
    };

    await rig.start();
    await rig.drain();
    expect(pauses[0]).toMatchObject({ retryAfterMs: 15_000 });
    expect(rig.cloud.fetches).toHaveLength(2);
    for (let waited = 0; waited < 14_000; waited += 2_000) {
      await elapse(2_000);
      await rig.tick();
      await rig.drain();
    }
    expect(rig.cloud.fetches).toHaveLength(2);

    await elapse(2_000);
    await rig.settle({ until: () => rig.files().length === names.length });

    expect(rig.files()).toEqual(names);
    expect(rig.cloud.fetches).toHaveLength(names.length + 2);
  });

  test('stale replaces wait out a refused download, and neither replaces nor downloads again until its Retry-After, then lands both cloud copies without another tick', async () => {
    useFakeClock();
    const rig = createRig({ widths: { fetch: 8, upload: 1, path: 4 } });
    const a = rig.seedSettled('a.png', bytes(10, 100));
    const b = rig.seedSettled('b.png', bytes(11, 104));
    const stale = rig.cloud.listing();
    rig.write('a.png', bytes(12, 108));
    rig.write('b.png', bytes(13, 112));
    const cloudA = bytes(14, 116);
    const cloudB = bytes(15, 120);
    rig.cloud.overwrite(a.assetId, cloudA);
    rig.cloud.overwrite(b.assetId, cloudB);
    let refusals = 0;
    rig.cloud.fetchGate = async (record) => {
      if (refusals === 0) {
        refusals++;
        return { kind: 'throttled', retryAfterMs: 15_000 };
      }
      const stored = rig.cloud.records.get(record.assetId);
      return stored === undefined
        ? { kind: 'gone' }
        : { kind: 'serve', bytes: stored.bytes, etag: stored.etag };
    };
    const replaced = () => rig.cloud.replaces.map(({ assetId }) => assetId).sort();

    rig.lane.touch([rel('a.png'), rel('b.png')]);
    await rig.settle({ listing: () => stale, until: () => rig.cloud.replaces.length >= 2 });
    for (let waited = 0; waited < 12_000; waited += 2_000) {
      await elapse(2_000);
      await rig.tick(() => stale);
      await rig.drain();
    }
    expect(replaced()).toEqual([a.assetId, b.assetId].sort());
    expect(rig.cloud.fetches).toHaveLength(1);
    expect(rig.files()).toEqual(['a.png', 'b.png']);

    for (let round = 0; round < 20 && rig.files().length < 4; round++) {
      await elapse(STABILITY_MS * 10);
      await rig.drain();
    }

    expect(rig.files()).toHaveLength(4);
    expect(hex(rig.read('a.png'))).toBe(hex(cloudA));
    expect(hex(rig.read('b.png'))).toBe(hex(cloudB));
  });

  test('uploads say they resumed once their own Retry-After drains, while downloads are still paused', async () => {
    useFakeClock();
    const rig = createRig();
    rig.cloud.seed('remote.png', bytes(30, 60));
    rig.cloud.fetchGate = async () => ({ kind: 'throttled', retryAfterMs: 600_000 });
    rig.write('photo.png', bytes(31, 64));
    rig.cloud.refuse(
      'photo.png',
      { kind: 'storage-full' },
      { kind: 'throttled', retryAfterMs: 5_000 },
    );

    await rig.start();
    await tickFor(rig, 30_000, 1_000);

    expect(rig.cloud.fetches).toHaveLength(1);
    expect(rig.cloud.uploads.map((u) => [u.name, u.outcome])).toEqual([
      ['photo.png', 'storage-full'],
      ['photo.png', 'throttled'],
      ['photo.png', 'stored'],
    ]);
    expect(rig.notices.map((n) => n.reason)).toEqual([
      'asset-storage-full',
      'asset-uploads-waiting',
      'asset-uploads-resumed',
    ]);
  });

  test('a download pause with more pending downloads than one tick admits stays quiet until its Retry-After, then they all land', async () => {
    useFakeClock();
    spanExporter.reset();
    const rig = createRig({
      widths: { fetch: 1, upload: 2, path: 4 },
      budget: {
        downloads: { count: 2, bytes: 1024 * 1024 },
        uploads: { count: 8, bytes: 1024 * 1024 },
        digests: { count: 64, bytes: 1024 * 1024 },
      },
    });
    const names = ['a.png', 'b.png', 'c.png', 'd.png', 'e.png', 'f.png'];
    const contents = names.map((_, i) => bytes(90 + i, 48 + i));
    for (const [i, name] of names.entries()) rig.cloud.seed(name, contents[i] as Uint8Array);
    let refusals = 0;
    rig.cloud.fetchGate = async (record) => {
      if (refusals === 0) {
        refusals++;
        return { kind: 'throttled', retryAfterMs: 15_000 };
      }
      const stored = rig.cloud.records.get(record.assetId);
      return stored === undefined
        ? { kind: 'gone' }
        : { kind: 'serve', bytes: stored.bytes, etag: stored.etag };
    };
    const ticks = () =>
      spanExporter.getFinishedSpans().filter((span) => span.name === 'daemon.asset.tick').length;

    await rig.start();
    await rig.drain();
    expect(rig.cloud.fetches).toHaveLength(1);
    const pausedAt = ticks();
    await elapse(14_000);
    await rig.drain();
    expect(rig.cloud.fetches).toHaveLength(1);
    expect(ticks() - pausedAt).toBeLessThanOrEqual(2);

    for (let round = 0; round < 40 && rig.files().length < names.length; round++) {
      await elapse(STABILITY_MS * 10);
      await rig.drain();
    }

    expect(rig.files()).toEqual(names);
    expect(names.map((name) => hex(rig.read(name)))).toEqual(contents.map(hex));
    expect(rig.cloud.fetches).toHaveLength(names.length + 1);
  });

  test.for([
    [0, 1_600],
    [1, 2_400],
  ] as const)(
    'a path backoff spreads its wait with the jitter the shared ladder carries (random %s)',
    async ([random, dueAfter]) => {
      useFakeClock();
      const rig = createRig({ random: () => random });
      const P = bytes(13, 100);
      rig.write('photo.png', P);
      rig.cloud.refuse('photo.png', { kind: 'transient' });

      await rig.start();
      await elapse(STABILITY_MS);
      await rig.tick();
      await rig.drain();
      const t0 = rig.cloud.uploads[0]?.at ?? Number.NaN;

      await elapse(1_700);
      await rig.tick();
      await rig.drain();
      expect(rig.cloud.uploads.length).toBe(dueAfter < 1_700 ? 2 : 1);

      await elapse(800);
      await rig.tick();
      await rig.drain();
      const [first, retry] = rig.cloud.uploads.map((u) => ({ at: u.at - t0, outcome: u.outcome }));
      expect(first).toEqual({ at: 0, outcome: 'transient' });
      expect(retry?.outcome).toBe('stored');
      expect(retry?.at).toBeGreaterThan(dueAfter);
      expect(retry?.at).toBeLessThanOrEqual(dueAfter + 100);
    },
  );

  test('a conditional attachment journal failure keeps the default retry debt and later uploads without another edit', async () => {
    useFakeClock();
    const failure = Object.assign(new Error('journal temporarily busy'), { code: 'SQLITE_BUSY' });
    const session = {
      exclusive: async () => {
        throw failure;
      },
    } as unknown as FolderSyncSession;
    let attempts = 0;
    const rig = createRig({
      publishGroup: async (members) => {
        if (++attempts === 1) return assets.publishGroup(members);
        for (const { input, options, resolve } of members)
          resolve(legacy.createUpload(input, options));
      },
    });
    const legacy = tappedHttp(rig.cloud, rig.tap);
    const assets = new FolderSyncAssets({
      channel: 'desktop_daemon',
      session,
      assertAdmitted: () => {},
      serverUrl: 'http://cloud.test/projects/p1',
      fetch: rig.cloud.fetch,
      logger: SILENT,
    });
    const data = bytes(13, 100);
    rig.write('photo.png', data);
    await rig.start();
    await elapse(STABILITY_MS);
    await rig.tick();
    await rig.drain();
    expect(attempts).toBe(1);
    expect(rig.custody.holds(WS)).toEqual([]);
    await elapse(1_999);
    await rig.drain();
    expect(attempts).toBe(1);
    await elapse(1);
    await rig.drain();
    expect(attempts).toBe(2);
    expect(rig.cloud.uploads.map((upload) => upload.outcome)).toEqual(['stored']);
    expect(rig.custody.settlements(WS).map((entry) => entry.sha256)).toEqual([sha256Bytes(data)]);
  });

  test('two transient refusals back the path off along the ladder silently', async () => {
    useFakeClock();
    const rig = createRig();
    const P = bytes(13, 100);
    rig.write('photo.png', P);
    rig.cloud.refuse('photo.png', { kind: 'transient' }, { kind: 'transient' });

    await rig.start();
    await elapse(STABILITY_MS);
    await rig.tick();
    await rig.drain();
    const t0 = rig.cloud.uploads[0]?.at ?? Number.NaN;
    await elapse(1_000);
    await rig.tick();
    await rig.drain();
    expect(rig.cloud.uploads.map((u) => [u.at - t0, u.outcome])).toEqual([[0, 'transient']]);

    await elapse(1_000);
    await rig.tick();
    await rig.drain();
    await elapse(5_000);
    await rig.tick();
    await rig.drain();
    expect(rig.cloud.uploads.map((u) => [u.at - t0, u.outcome])).toEqual([
      [0, 'transient'],
      [2_000, 'transient'],
    ]);

    await elapse(5_000);
    await rig.settle();
    expect(rig.cloud.uploads.map((u) => [u.at - t0, u.outcome])).toEqual([
      [0, 'transient'],
      [2_000, 'transient'],
      [12_000, 'stored'],
    ]);
    expect(rig.notices).toEqual([]);
    expect(rig.custody.holds(WS)).toEqual([]);
    expect(rig.custody.settlements(WS).map((s) => [s.relPath, s.sha256])).toEqual([
      ['photo.png', sha256Bytes(P)],
    ]);
  });

  test('telemetry stays inside the closed label and attribute sets', async () => {
    useFakeClock();
    const from = counterAdds.length;
    spanExporter.reset();
    const rig = createRig({ widths: { fetch: 8, upload: 2, path: 4 } });
    const R = bytes(14, 70);
    const M = bytes(15, 71);
    const M2 = bytes(16, 72);
    const L = bytes(17, 73);
    const D = bytes(18, 74);
    const S = bytes(19, 75);
    const S2 = bytes(20, 76);
    const S3 = bytes(21, 77);
    const BIG = bytes(22, 78);
    const remote = rig.cloud.seed('remote.png', R);
    rig.write('mint.png', M);
    rig.write('local.png', L);
    rig.write('doomed.png', D);
    rig.write('shared.png', S);
    rig.write('big.png', BIG);
    rig.cloud.refuse('big.png', { kind: 'too-large' });
    await rig.start();
    await rig.settle();
    const doomed = rig.cloud.byPath('doomed.png');
    const shared = rig.cloud.byPath('shared.png');
    if (doomed === null || shared === null) throw new Error('phase A did not mint');

    rig.write('mint.png', M2);
    rig.cloud.renameRecord(remote.assetId, 'moved.png');
    renameSync(join(rig.folder, 'local.png'), join(rig.folder, 'renamed.png'));
    rig.cloud.remove(doomed.assetId);
    rig.write('shared.png', S2);
    rig.cloud.overwrite(shared.assetId, S3);
    rig.lane.touch(['mint.png', 'local.png', 'renamed.png', 'shared.png'].map(rel));
    await rig.settle();

    expect(rig.files().filter((f) => !f.includes('sync-conflict'))).toEqual([
      'big.png',
      'mint.png',
      'moved.png',
      'renamed.png',
      'shared.png',
    ]);
    expect(hex(rig.read('shared.png'))).toBe(hex(S3));
    expect(
      rig.events
        .filter(
          (event) =>
            !event.kind.startsWith('upload-') &&
            event.kind !== 'drained' &&
            event.kind !== 'undrained',
        )
        .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
    ).toEqual([
      {
        kind: 'deleted',
        relPath: 'doomed.png',
        direction: 'remote',
        trashedPath: expect.stringMatching(/\/trash\/[0-9a-f-]+\/doomed\.png$/),
      },
      { kind: 'renamed', from: 'local.png', to: 'renamed.png', direction: 'local' },
      { kind: 'renamed', from: 'remote.png', to: 'moved.png', direction: 'remote' },
    ]);

    const adds = counterAdds.slice(from);
    const totals = new Map<string, number>();
    for (const add of adds) {
      const key = `${add.name}|${JSON.stringify(add.attrs)}`;
      totals.set(key, (totals.get(key) ?? 0) + add.value);
    }
    expect(Object.fromEntries([...totals].sort())).toEqual({
      'ok.daemon.asset.diverged_total|{"cause":"download"}': 1,
      'ok.daemon.asset.failure_notices_total|{"transition":"raised","reason":"too-large"}': 1,
      'ok.daemon.asset.fetched_total|{}': 2,
      'ok.daemon.asset.materialized_total|{}': 2,
      'ok.daemon.asset.refused_total|{"reason":"too-large","root":"folder"}': 1,
      'ok.daemon.asset.renamed_total|{"direction":"local"}': 1,
      'ok.daemon.asset.renamed_total|{"direction":"remote"}': 1,
      'ok.daemon.asset.replaced_total|{}': 1,
      'ok.daemon.asset.trashed_bytes_total|{}': D.byteLength,
      'ok.daemon.asset.trashed_total|{}': 1,
      'ok.daemon.asset.upload_states_total|{"state":"held"}': 1,
      'ok.daemon.asset.upload_states_total|{"state":"settling"}': 8,
      'ok.daemon.asset.staged_total|{"root":"folder"}': 6,
      'ok.daemon.asset.uploaded_total|{"root":"folder","answer":"completed"}': 5,
    });
    const allowed: Record<string, readonly string[]> = {
      direction: ['local', 'remote'],
      cause: ['download', 'replace-stale', 'materialize-occupied', 'rate-limited', 'storage-full'],
      transition: ['raised', 'resolved'],
      state: ['settling', 'waiting-for-connection', 'retrying', 'leg-paused', 'held', 'gone'],
      root: ['folder'],
      answer: ['completed'],
      reason: [
        'too-large',
        'unsupported-file',
        'name-refused',
        'cloud-copy-damaged',
        'cloud-removed-by-member',
        'cloud-folder-deleted',
      ],
    };
    for (const add of adds) {
      expect(add.name.startsWith('ok.daemon.asset.'), add.name).toBe(true);
      for (const [key, value] of Object.entries(add.attrs)) {
        expect(Object.keys(allowed), `${add.name} attribute ${key}`).toContain(key);
        expect(allowed[key], `${add.name} ${key}=${String(value)}`).toContain(value);
      }
    }

    const spans = spanExporter.getFinishedSpans();
    const ops = spans.filter((s) => s.name === 'daemon.asset.op');
    const ticks = spans.filter((s) => s.name === 'daemon.asset.tick');
    expect(ops.length).toBeGreaterThan(0);
    expect(ticks.length).toBeGreaterThan(0);
    for (const span of ops) {
      expect(ASSET_ACTION_KINDS).toContain(span.attributes['asset.op']);
      expect(ASSET_OP_OUTCOMES).toContain(span.attributes['asset.outcome']);
      expect(Object.keys(span.attributes).sort()).toEqual(['asset.op', 'asset.outcome']);
    }
    for (const span of ticks) {
      expect(Object.keys(span.attributes).sort()).toEqual([
        'asset.deferred',
        'asset.launched',
        'asset.scope',
        'asset.steps',
      ]);
      for (const value of Object.values(span.attributes)) expect(typeof value).toBe('number');
    }
    expect([...new Set(ops.map((s) => String(s.attributes['asset.op'])))].sort()).toEqual([
      'diverge',
      'materialize',
      'mint',
      'move-local',
      'rename-remote',
      'replace',
      'trash-local',
      'upload-complete',
      'upload-create',
      'upload-part',
    ]);
    const values = [
      ...adds.flatMap((add) => Object.values(add.attrs)),
      ...spans.flatMap((span) => Object.values(span.attributes)),
    ];
    for (const value of values) {
      if (typeof value !== 'string') continue;
      expect(value.includes('/'), value).toBe(false);
      expect(SHA256_HEX.test(value), value).toBe(false);
      expect(UUID.test(value), value).toBe(false);
    }
  });

  async function mintWithoutRelisting(rig: Rig, relPath: string, data: Uint8Array): Promise<void> {
    rig.write(relPath, data);
    rig.lane.touch([rel(relPath)]);
    await elapse(STABILITY_MS);
    await rig.tick();
    await elapse(STABILITY_MS);
    await rig.tick();
    await rig.drain();
    for (let kicked = 0; kicked < 20 && rig.cloud.byPath(relPath) === null; kicked++) {
      await elapse(1);
      await rig.drain();
    }
    if (rig.cloud.byPath(relPath) === null) throw new Error(`${relPath} did not mint`);
  }

  test.each([
    [
      'the listing that arrived',
      (rig: Rig) => {
        const readEpoch = rig.lane.cloudEpoch;
        return rig.lane.tick(rig.cloud.listing(), readEpoch);
      },
    ],
    ['a failed listing', (rig: Rig) => rig.lane.tick(null)],
    ['no listing at all', async () => {}],
  ])(
    'a kicked tick queued behind %s never plans a just-minted asset against the manifest the timer saw',
    async (_label, reconcile) => {
      useFakeClock();
      const rig = createRig();
      const A = bytes(33, 50);
      const B = bytes(34, 60);
      await rig.tick();
      await mintWithoutRelisting(rig, 'a.png', A);
      expect(rig.custody.settlements(WS).map((s) => s.relPath)).toEqual(['a.png']);

      rig.write('b.png', B);
      rig.lane.touch([rel('b.png')]);
      const { promise: listing, resolve: listed } = Promise.withResolvers<void>();
      const queued = rig.schedule(async () => {
        await listing;
        await reconcile(rig);
      });
      await elapse(STABILITY_MS);
      listed();
      await queued;
      await rig.drain();

      expect(rig.files()).toEqual(['a.png', 'b.png']);
      expect(hex(rig.read('a.png'))).toBe(hex(A));
      expect(rig.notices).toEqual([]);
      expect(rig.events.filter((e) => e.kind === 'deleted')).toEqual([]);
      expect(rig.cloud.deletes).toEqual([]);
      expect(rig.custody.settlements(WS).map((s) => [s.relPath, s.sha256])).toEqual([
        ['a.png', sha256Bytes(A)],
      ]);
    },
  );

  test('a tick on a listing read before a cloud change the lane was told about keeps the settled file that listing lacks', async () => {
    useFakeClock();
    const rig = createRig();
    const K = bytes(35, 70);
    const kept = rig.seedSettled('kept.png', K);
    await rig.tick();
    await rig.drain();
    expect(rig.files()).toEqual(['kept.png']);

    const readEpoch = rig.lane.cloudEpoch;
    const readBefore = rig.cloud.listing().filter((record) => record.assetId !== kept.assetId);
    expect(readBefore).toEqual([]);
    rig.lane.noteCloudChange(kept.assetId);
    await rig.schedule(() => rig.lane.tick(readBefore, readEpoch, rig.cloud.listedUploads()));
    await rig.drain();

    expect(rig.files()).toEqual(['kept.png']);
    expect(hex(rig.read('kept.png'))).toBe(hex(K));
    expect(rig.events.filter((e) => e.kind === 'deleted')).toEqual([]);
    expect(rig.custody.settlements(WS).map((s) => [s.relPath, s.sha256])).toEqual([
      ['kept.png', sha256Bytes(K)],
    ]);
  });

  test('a tick on a listing read after that cloud change trashes the settled file the cloud no longer lists', async () => {
    useFakeClock();
    const rig = createRig();
    const G = bytes(36, 70);
    const gone = rig.seedSettled('gone.png', G);
    await rig.tick();
    await rig.drain();
    expect(rig.files()).toEqual(['gone.png']);

    rig.cloud.remove(gone.assetId);
    rig.lane.noteCloudChange(gone.assetId);
    const readEpoch = rig.lane.cloudEpoch;
    const readAfter = rig.cloud.listing();
    expect(readAfter).toEqual([]);
    await rig.schedule(() => rig.lane.tick(readAfter, readEpoch, rig.cloud.listedUploads()));
    await rig.drain();

    expect(rig.files()).toEqual([]);
    expect(rig.events.filter((e) => e.kind === 'deleted')).toEqual([
      {
        kind: 'deleted',
        relPath: 'gone.png',
        direction: 'remote',
        trashedPath: expect.stringMatching(/\/trash\/[0-9a-f-]+\/gone\.png$/),
      },
    ]);
  });

  async function closeUploadsFor(rig: Rig, windowMs: number): Promise<void> {
    rig.write('other.png', bytes(35, 30));
    rig.cloud.refuse('other.png', { kind: 'throttled', retryAfterMs: windowMs });
    await rig.start();
    await elapse(STABILITY_MS);
    await rig.tick();
    await rig.drain();
    expect(rig.notices.map((n) => n.reason)).toEqual(['asset-uploads-waiting']);
  }

  async function moveWithEditWhileClosed(rig: Rig): Promise<{
    readonly record: CloudRecord;
    readonly settledHints: StatHints;
    readonly edited: Uint8Array;
  }> {
    const A = bytes(36, 50);
    const edited = bytes(37, 60);
    const record = rig.seedSettled('a.png', A);
    const settledHints = rig.hintsOf('a.png');
    await closeUploadsFor(rig, 30_000);

    rig.write('a.png', edited);
    rig.cloud.renameRecord(record.assetId, 'b.png');
    rig.lane.touch([rel('a.png')]);
    await elapse(STABILITY_MS);
    await rig.tick();
    await elapse(STABILITY_MS);
    await rig.tick();
    await rig.drain();

    expect(rig.files()).toEqual(['b.png', 'other.png']);
    expect(hex(rig.read('b.png'))).toBe(hex(edited));
    expect(rig.cloud.replaces).toEqual([]);
    expect(rig.custody.settlements(WS)).toEqual([
      {
        assetId: record.assetId,
        relPath: 'b.png',
        relPathFold: 'b.png',
        sha256: sha256Bytes(A),
        byteLength: 50,
        hints: settledHints,
        seq: 2,
      },
    ]);
    return { record, settledHints, edited };
  }

  test('a cloud rename of a locally edited file while uploads are closed moves the file and keeps the settlement at the last upload, so the edit replaces the record once uploads reopen', async () => {
    useFakeClock();
    const rig = createRig();
    const { record, edited } = await moveWithEditWhileClosed(rig);

    await elapse(30_000);
    await rig.settle();

    expect(rig.cloud.replaces).toEqual([{ assetId: record.assetId, outcome: 'replaced' }]);
    expect(rig.cloud.pathsToSha()).toMatchObject({ 'b.png': sha256Bytes(edited) });
    expect(rig.custody.settlements(WS).map((s) => [s.relPath, s.sha256, s.hints])).toEqual([
      ['b.png', sha256Bytes(edited), rig.hintsOf('b.png')],
      ['other.png', sha256Bytes(bytes(35, 30)), rig.hintsOf('other.png')],
    ]);
    expect(rig.files()).toEqual(['b.png', 'other.png']);
  });

  test('a cloud replace that lands after such a move diverges the edit into a sibling instead of overwriting it', async () => {
    useFakeClock();
    const rig = createRig();
    const { record, edited } = await moveWithEditWhileClosed(rig);
    const theirs = bytes(38, 70);
    rig.cloud.overwrite(record.assetId, theirs);

    await rig.settle({ until: () => rig.files().length === 3 });

    const sibling = rig.files().find((f) => f.startsWith('b.png.sync-conflict-'));
    expect(sibling).toMatch(/^b\.png\.sync-conflict-\d{8}-\d{6}-ab12cd34$/);
    expect(rig.files()).toEqual(['b.png', sibling, 'other.png']);
    expect(hex(rig.read('b.png'))).toBe(hex(theirs));
    expect(hex(rig.read(sibling ?? ''))).toBe(hex(edited));
    expect(rig.custody.divergences(WS)).toEqual([]);
    expect(rig.custody.settlements(WS).map((s) => [s.relPath, s.sha256])).toEqual([
      ['b.png', sha256Bytes(theirs)],
    ]);
    expect(rig.notices.map((n) => [n.reason, n.relPath, n.detail])).toEqual([
      ['asset-uploads-waiting', 'other.png', '30s'],
      ['asset-kept-both', 'b.png', sibling],
    ]);
  });

  test('a divergence row spans the sibling move to the landing: a crash between replays the materialize, and after landing a local delete tombstones the record', async () => {
    useFakeClock();
    const rig = createRig();
    const A = bytes(39, 50);
    const mine = bytes(40, 60);
    const theirs = bytes(41, 70);
    const record = rig.seedSettled('photo.png', A);
    rig.write('photo.png', mine);
    rig.cloud.overwrite(record.assetId, theirs);
    rig.tap.failNext.set('link', 1);
    rig.lane.touch([rel('photo.png')]);

    await rig.settle({ until: () => rig.custody.divergences(WS).length === 1 });
    const sibling = rig.files().find((f) => f.startsWith('photo.png.sync-conflict-')) ?? '';
    expect(sibling).toMatch(/^photo\.png\.sync-conflict-\d{8}-\d{6}-ab12cd34$/);
    expect(rig.files()).toEqual([sibling]);
    expect(hex(rig.read(sibling))).toBe(hex(mine));
    expect(rig.custody.settlements(WS).map((s) => [s.relPath, s.sha256])).toEqual([
      ['photo.png', sha256Bytes(A)],
    ]);

    await rig.settle();
    expect(rig.files()).toEqual(['photo.png', sibling]);
    expect(hex(rig.read('photo.png'))).toBe(hex(theirs));
    expect(rig.custody.divergences(WS)).toEqual([]);
    expect(rig.cloud.pathsToSha()).toEqual({
      'photo.png': sha256Bytes(theirs),
      [sibling]: sha256Bytes(mine),
    });
    expect(rig.custody.settlements(WS).map((s) => [s.relPath, s.sha256, s.hints])).toEqual([
      ['photo.png', sha256Bytes(theirs), rig.hintsOf('photo.png')],
      [sibling, sha256Bytes(mine), rig.hintsOf(sibling)],
    ]);
    expect(rig.notices).toEqual([
      { reason: 'asset-kept-both', relPath: 'photo.png', detail: sibling },
    ]);
    expect(rig.cloud.fetches.map((f) => f.sha256)).toEqual([
      sha256Bytes(theirs),
      sha256Bytes(theirs),
    ]);

    rmSync(join(rig.folder, 'photo.png'));
    rig.lane.touch([rel('photo.png')]);
    await elapse(PAIR_WINDOW_MS);
    await rig.settle();

    expect(rig.cloud.deletes).toEqual(['photo.png']);
    expect(rig.cloud.pathsToSha()).toEqual({ [sibling]: sha256Bytes(mine) });
    expect(rig.files()).toEqual([sibling]);
    expect(rig.custody.settlements(WS).map((s) => s.relPath)).toEqual([sibling]);
    expect(rig.cloud.fetches).toHaveLength(2);
    expect(rig.events.filter((e) => e.kind === 'deleted')).toEqual([
      { kind: 'deleted', relPath: 'photo.png', direction: 'local', trashedPath: null },
    ]);
  });

  test('a crash between the divergence bytes landing and their settlement closes the row on the next tick, so a later local delete tombstones the record', async () => {
    useFakeClock();
    const rig = createRig({
      fs: {
        ...defaultAssetLaneFs,
        async link(from, to) {
          await defaultAssetLaneFs.link(from, to);
          if (basename(to) === 'photo.png' && basename(from).includes('.tmp.')) {
            throw new Error('injected crash after the bytes landed');
          }
        },
      },
    });
    const A = bytes(42, 50);
    const mine = bytes(43, 60);
    const theirs = bytes(44, 70);
    const record = rig.seedSettled('photo.png', A);
    rig.write('photo.png', mine);
    rig.cloud.overwrite(record.assetId, theirs);
    rig.lane.touch([rel('photo.png')]);

    await rig.settle({ until: () => hex(rig.read('photo.png')) === hex(theirs) });
    expect(rig.custody.settlements(WS).map((s) => [s.relPath, s.sha256])).toEqual([
      ['photo.png', sha256Bytes(A)],
    ]);
    expect(rig.custody.divergences(WS)).toHaveLength(1);

    await rig.settle();
    const sibling = rig.files().find((f) => f.startsWith('photo.png.sync-conflict-')) ?? '';
    expect(rig.custody.divergences(WS)).toEqual([]);
    expect(rig.custody.settlements(WS).map((s) => [s.relPath, s.sha256])).toEqual([
      ['photo.png', sha256Bytes(theirs)],
      [sibling, sha256Bytes(mine)],
    ]);

    rmSync(join(rig.folder, 'photo.png'));
    rig.lane.touch([rel('photo.png')]);
    await elapse(PAIR_WINDOW_MS);
    await rig.settle();

    expect(rig.cloud.deletes).toEqual(['photo.png']);
    expect(rig.files()).toEqual([sibling]);
    expect(rig.cloud.fetches.map((f) => f.sha256)).toEqual([sha256Bytes(theirs)]);
  });

  test('a rename a momentary file lock refuses climbs the whole ladder, per incident', async () => {
    useFakeClock();
    const locked = new Error(
      "EBUSY: resource busy or locked, rename 'photo.png'",
    ) as NodeJS.ErrnoException;
    locked.code = 'EBUSY';
    let renames = 0;
    const fs: AssetLaneFs = {
      ...defaultAssetLaneFs,
      rename: async () => {
        renames++;
        throw locked;
      },
    };
    const rig = createRig({ fs });
    const P = bytes(25, 68);
    const record = rig.seedSettled('photo.png', P);
    rig.cloud.renameRecord(record.assetId, 'banner.png');

    await rig.start();
    await rig.drain();
    expect(renames).toBe(1);
    expect(rig.custody.holds(WS)).toEqual([]);

    for (const [rung, wait] of LADDER_MS.entries()) {
      await elapse(wait);
      await rig.tick();
      await rig.drain();
      expect([rung, renames]).toEqual([rung, rung + 2]);
      expect([rung, rig.custody.holds(WS).map((hold) => hold.reason)]).toEqual([
        rung,
        rung === LADDER_MS.length - 1 ? ['permission'] : [],
      ]);
    }
    expect(renames).toBe(LADDER_MS.length + 1);
    expect(rig.surface.projected).toEqual([
      [`asset:${record.assetId}`, 'permission', 'banner.png'],
    ]);
  });

  test('a lock that clears on its own retires the rung, so a later lock climbs again', async () => {
    useFakeClock();
    const locked = new Error(
      "EBUSY: resource busy or locked, rename 'photo.png'",
    ) as NodeJS.ErrnoException;
    locked.code = 'EBUSY';
    let lock = true;
    let renames = 0;
    const fs: AssetLaneFs = {
      ...defaultAssetLaneFs,
      rename: async (from, to) => {
        renames++;
        if (lock) throw locked;
        return defaultAssetLaneFs.rename(from, to);
      },
    };
    const rig = createRig({ fs });
    const record = rig.seedSettled('photo.png', bytes(27, 68));
    rig.cloud.renameRecord(record.assetId, 'banner.png');

    await rig.start();
    await rig.drain();
    for (const wait of LADDER_MS.slice(0, -1)) {
      await elapse(wait);
      await rig.tick();
      await rig.drain();
    }
    expect(renames).toBe(LADDER_MS.length);
    expect(rig.custody.holds(WS)).toEqual([]);

    lock = false;
    await elapse(LADDER_MS[LADDER_MS.length - 1] ?? 0);
    await rig.tick();
    await rig.drain();
    expect(rig.files()).toEqual(['banner.png']);
    expect(rig.custody.holds(WS)).toEqual([]);

    lock = true;
    rig.cloud.renameRecord(record.assetId, 'poster.png');
    const settledAt = renames;
    await elapse(LADDER_MS[LADDER_MS.length - 1] ?? 0);
    await rig.tick();
    await rig.drain();
    expect(renames).toBe(settledAt + 1);
    expect(rig.custody.holds(WS)).toEqual([]);
  });

  test('a file edited while its recorded bytes are being checked before the create uploads as edited and is never held as damaged', async () => {
    useFakeClock();
    const edited = bytes(53, 96);
    let reads = 0;
    const fs: AssetLaneFs = {
      ...defaultAssetLaneFs,
      readRange: async (abs, start, length) => {
        reads++;
        if (reads === 2) writeFileSync(abs, edited);
        return defaultAssetLaneFs.readRange(abs, start, length);
      },
    };
    const rig = createRig({ fs });
    rig.write('photo.png', bytes(52, 72));

    await rig.start();
    await elapse(STABILITY_MS);
    await rig.settle({ until: () => reads >= 2 });

    expect(rig.custody.holds(WS)).toEqual([]);
    expect(rig.cloud.uploads).toEqual([]);

    await rig.settle({ until: () => rig.cloud.uploads.length > 0 });
    expect(rig.cloud.uploads.map((upload) => hex(upload.bytes))).toEqual([hex(edited)]);
    expect(rig.custody.holds(WS)).toEqual([]);
  });

  test('a file a document mapping takes over while it waits to settle is never uploaded and its upload status ends', async () => {
    useFakeClock();
    const documents = new Set<PathFold>();
    const rig = createRig({ docClaimed: () => documents });
    const control = bytes(55, 64);
    rig.write('app.ts', bytes(54, 64));
    rig.write('control.bin', control);
    await rig.start();
    const statusesOf = (relPath: string) =>
      rig.events.flatMap((event) =>
        event.kind === 'upload-status' && event.relPath === relPath ? [event.status.kind] : [],
      );
    expect(statusesOf('app.ts')).toContain('settling');

    documents.add(pathFold(rel('app.ts')));
    await elapse(STABILITY_MS);
    await rig.settle({ until: () => rig.cloud.uploads.length > 0 });
    await rig.settle();

    expect(rig.cloud.uploads.map((upload) => [upload.name, hex(upload.bytes)])).toEqual([
      ['control.bin', hex(control)],
    ]);
    expect(rig.custody.uploads(WS).map((row) => row.relPath)).toEqual([]);
    expect(rig.lane.localCopy(rel('app.ts'))).toBeNull();
    expect(statusesOf('app.ts').at(-1)).toBe('gone');
  });

  test('an upload read refused by a lock climbs, and a landed upload retires it', async () => {
    useFakeClock();
    const locked = new Error(
      "EBUSY: resource busy or locked, open 'photo.png'",
    ) as NodeJS.ErrnoException;
    locked.code = 'EBUSY';
    let lock = true;
    let reads = 0;
    let renames = 0;
    const fs: AssetLaneFs = {
      ...defaultAssetLaneFs,
      readRange: async (abs, start, length) => {
        reads++;
        if (reads === 1 || !lock) return defaultAssetLaneFs.readRange(abs, start, length);
        throw locked;
      },
      rename: async (from, to) => {
        renames++;
        if (!lock) return defaultAssetLaneFs.rename(from, to);
        throw locked;
      },
    };
    const rig = createRig({ fs });
    const record = rig.seedSettled('photo.png', bytes(33, 64));
    rig.write('photo.png', bytes(34, 68));

    await rig.start();
    await rig.drain();
    await rig.settle({ until: () => reads > 1 });
    expect(reads).toBeGreaterThan(1);
    expect(rig.cloud.replaces).toEqual([]);
    expect(rig.custody.holds(WS)).toEqual([]);

    for (const wait of LADDER_MS.slice(0, -1)) {
      await elapse(wait);
      await rig.tick();
      await rig.drain();
    }
    expect(rig.custody.holds(WS)).toEqual([]);

    lock = false;
    await elapse(LADDER_MS[LADDER_MS.length - 1] ?? 0);
    await rig.settle({ until: () => rig.cloud.replaces.length > 0 });
    expect(rig.cloud.replaces.map((replace) => replace.outcome)).toEqual(['replaced']);
    expect(rig.custody.holds(WS)).toEqual([]);

    lock = true;
    rig.cloud.renameRecord(record.assetId, 'banner.png');
    const movesBefore = renames;
    await elapse(LADDER_MS[LADDER_MS.length - 1] ?? 0);
    await rig.tick();
    await rig.drain();
    expect(renames).toBe(movesBefore + 1);
    expect(rig.custody.holds(WS)).toEqual([]);
  });

  test('a new file whose upload read a lock refuses climbs, and a read that lands retires it even when the cloud refuses', async () => {
    useFakeClock();
    const locked = new Error(
      "EBUSY: resource busy or locked, open 'photo.png'",
    ) as NodeJS.ErrnoException;
    locked.code = 'EBUSY';
    let lock = true;
    let reads = 0;
    const fs: AssetLaneFs = {
      ...defaultAssetLaneFs,
      readRange: async (abs, start, length) => {
        reads++;
        if (reads === 1 || !lock) return defaultAssetLaneFs.readRange(abs, start, length);
        throw locked;
      },
    };
    const rig = createRig({ fs });
    rig.write('photo.png', bytes(41, 72));

    await rig.start();
    await elapse(STABILITY_MS);
    await rig.tick();
    await rig.drain();
    await rig.settle({ until: () => reads > 1 });
    expect(reads).toBe(2);

    for (const [rung, wait] of LADDER_MS.slice(0, -1).entries()) {
      await elapse(wait);
      await rig.tick();
      await rig.drain();
      expect([rung, reads, rig.custody.holds(WS)]).toEqual([rung, rung + 3, []]);
    }
    expect(rig.cloud.uploads).toEqual([]);

    lock = false;
    rig.cloud.refusePart('photo.png', { kind: 'transient' });
    await elapse(LADDER_MS[LADDER_MS.length - 1] ?? 0);
    await rig.settle({ until: () => rig.cloud.uploads.length > 0 });
    expect(rig.cloud.uploads.map((upload) => upload.outcome)).toEqual(['transient']);
    expect(rig.custody.holds(WS)).toEqual([]);

    lock = true;
    const readsBefore = reads;
    const retryMs = LADDER_MS[0] ?? 0;
    await elapse(retryMs);
    await rig.drain();
    expect(reads).toBe(readsBefore + 1);
    await elapse((LADDER_MS[LADDER_MS.length - 1] ?? 0) - retryMs);
    await rig.tick();
    await rig.drain();
    expect(reads).toBe(readsBefore + 2);
    expect(rig.cloud.uploads).toHaveLength(1);
    expect(rig.custody.holds(WS)).toEqual([]);
  });

  test('a settled file whose replace read a lock refuses climbs, and a read that lands retires it even when the cloud refuses', async () => {
    useFakeClock();
    const locked = new Error(
      "EBUSY: resource busy or locked, open 'photo.png'",
    ) as NodeJS.ErrnoException;
    locked.code = 'EBUSY';
    let lock = true;
    let reads = 0;
    const fs: AssetLaneFs = {
      ...defaultAssetLaneFs,
      readRange: async (abs, start, length) => {
        reads++;
        if (reads === 1 || !lock) return defaultAssetLaneFs.readRange(abs, start, length);
        throw locked;
      },
    };
    const rig = createRig({ fs });
    const record = rig.seedSettled('photo.png', bytes(45, 64));
    rig.write('photo.png', bytes(46, 68));

    await rig.start();
    await rig.drain();
    await rig.settle({ until: () => reads > 1 });
    expect(reads).toBe(2);

    for (const [rung, wait] of LADDER_MS.slice(0, -1).entries()) {
      await elapse(wait);
      await rig.tick();
      await rig.drain();
      expect([rung, reads, rig.custody.holds(WS)]).toEqual([rung, rung + 3, []]);
    }
    expect(rig.cloud.replaces).toEqual([]);

    lock = false;
    rig.cloud.refusePart(record.assetId, { kind: 'transient' });
    await elapse(LADDER_MS[LADDER_MS.length - 1] ?? 0);
    await rig.settle({ until: () => rig.cloud.replaces.length > 0 });
    expect(rig.cloud.replaces.map((replace) => replace.outcome)).toEqual(['transient']);
    expect(rig.custody.holds(WS)).toEqual([]);

    lock = true;
    const readsBefore = reads;
    const retryMs = LADDER_MS[0] ?? 0;
    await elapse(retryMs);
    await rig.drain();
    expect(reads).toBe(readsBefore + 1);
    await elapse((LADDER_MS[LADDER_MS.length - 1] ?? 0) - retryMs);
    await rig.tick();
    await rig.drain();
    expect(reads).toBe(readsBefore + 2);
    expect(rig.cloud.replaces).toHaveLength(1);
    expect(rig.custody.holds(WS)).toEqual([]);
  });

  test('a retry wait set while an earlier wake is pending still wakes the lane when it falls due', async () => {
    useFakeClock();
    const rig = createRig();
    rig.write('photo.png', bytes(47, 72));
    rig.cloud.refusePart('photo.png', { kind: 'transient' });
    rig.tap.onHit = (op, count) => {
      if (op === 'sendPart' && count === 1) rig.lane.touch([rel('elsewhere.png')]);
    };

    await rig.start();
    await elapse(STABILITY_MS);
    await rig.tick();
    await rig.drain();
    await rig.settle({ until: () => rig.cloud.uploads.length > 0 });
    expect(rig.cloud.uploads.map((upload) => upload.outcome)).toEqual(['transient']);
    expect(rig.tap.count('sendPart')).toBe(1);

    await elapse(LADDER_MS[0] ?? 0);
    await rig.drain();
    expect(rig.tap.count('sendPart')).toBe(2);
  });

  test('a lock that clears on one asset leaves another asset climbing its own ladder', async () => {
    useFakeClock();
    const locked = new Error(
      "EBUSY: resource busy or locked, rename 'a.png'",
    ) as NodeJS.ErrnoException;
    locked.code = 'EBUSY';
    let tick = 0;
    const fs: AssetLaneFs = {
      ...defaultAssetLaneFs,
      rename: async (from, to) => {
        if (from.endsWith('a.png') || tick < 2) throw locked;
        return defaultAssetLaneFs.rename(from, to);
      },
    };
    const rig = createRig({ fs });
    const a = rig.seedSettled('a.png', bytes(43, 60));
    const b = rig.seedSettled('b.png', bytes(44, 60));
    rig.cloud.renameRecord(a.assetId, 'a2.png');
    rig.cloud.renameRecord(b.assetId, 'b2.png');

    await rig.start();
    await rig.drain();
    for (const [rung, wait] of LADDER_MS.entries()) {
      tick = rung + 1;
      await elapse(wait);
      await rig.tick();
      await rig.drain();
      expect([rung, rig.custody.holds(WS).map((hold) => hold.subject)]).toEqual([
        rung,
        rung === LADDER_MS.length - 1 ? [{ kind: 'asset', assetId: a.assetId }] : [],
      ]);
    }
    expect(rig.files().sort()).toEqual(['a.png', 'b2.png']);
  });

  test('a fetch that settles nothing does not retire a lock climb on the same asset', async () => {
    useFakeClock();
    const locked = new Error(
      "EBUSY: resource busy or locked, open 'photo.png'",
    ) as NodeJS.ErrnoException;
    locked.code = 'EBUSY';
    let writes = 0;
    const fs: AssetLaneFs = {
      ...defaultAssetLaneFs,
      writeChunks: async () => {
        writes++;
        throw locked;
      },
    };
    const rig = createRig({ fs });
    const P = bytes(31, 96);
    const record = rig.cloud.seed('photo.png', P);
    let serveBytes = true;
    rig.cloud.fetchGate = async () =>
      serveBytes
        ? { kind: 'serve', bytes: P, etag: wholeFileEtag(sha256Bytes(P)) }
        : { kind: 'transient' };

    await rig.start();
    await rig.drain();
    expect(writes).toBe(1);
    expect(rig.custody.holds(WS)).toEqual([]);

    const top = LADDER_MS[LADDER_MS.length - 1] ?? 0;
    for (let round = 0; round < LADDER_MS.length; round++) {
      serveBytes = false;
      await elapse(top);
      await rig.tick();
      await rig.drain();
      serveBytes = true;
      await elapse(top);
      await rig.tick();
      await rig.drain();
    }

    expect(writes).toBeGreaterThan(LADDER_MS.length);
    expect(rig.custody.holds(WS).map((hold) => hold.reason)).toEqual(['permission']);
    expect(rig.surface.projected).toEqual([[`asset:${record.assetId}`, 'permission', 'photo.png']]);
  });

  test('a rung accumulated by an unrelated network retry does not shorten a lock climb', async () => {
    useFakeClock();
    const locked = new Error(
      "EBUSY: resource busy or locked, rename 'photo.png'",
    ) as NodeJS.ErrnoException;
    locked.code = 'EBUSY';
    let lock = false;
    let renames = 0;
    const fs: AssetLaneFs = {
      ...defaultAssetLaneFs,
      rename: async (from, to) => {
        renames++;
        if (lock) throw locked;
        return defaultAssetLaneFs.rename(from, to);
      },
    };
    const rig = createRig({ fs });
    const record = rig.seedSettled('photo.png', bytes(28, 68));
    const next = bytes(29, 72);
    rig.cloud.fetchGate = async () => ({ kind: 'transient' });
    rig.cloud.overwrite(record.assetId, next);

    await rig.start();
    await rig.drain();
    for (const wait of LADDER_MS) {
      await elapse(wait * 2);
      await rig.tick();
      await rig.drain();
    }
    expect(rig.cloud.fetches.length).toBeGreaterThan(LADDER_MS.length);

    rig.cloud.fetchGate = null;
    await elapse(LADDER_MS[LADDER_MS.length - 1] * 2);
    await rig.settle({ until: () => hex(rig.read('photo.png')) === hex(next) });
    expect(hex(rig.read('photo.png'))).toBe(hex(next));
    expect(rig.custody.holds(WS)).toEqual([]);

    lock = true;
    rig.cloud.renameRecord(record.assetId, 'banner.png');
    await rig.settle({ until: () => renames > 0 });
    expect(renames).toBeGreaterThanOrEqual(1);
    expect(rig.custody.holds(WS)).toEqual([]);

    await elapse(LADDER_MS[0] ?? 0);
    await rig.tick();
    await rig.drain();
    expect(rig.custody.holds(WS)).toEqual([]);
  });

  test('retry clears the wait armed beside the hold, so the next kick uploads', async () => {
    useFakeClock();
    const rig = createRig({ limits: { ...CLOUD_UPLOAD_LIMITS, maxSize: 100 } });
    const P = bytes(26, 80);
    rig.write('photo.png', P);
    rig.cloud.refuse('photo.png', { kind: 'transient' });

    await rig.start();
    await elapse(STABILITY_MS);
    await rig.tick();
    await rig.drain();
    expect(rig.cloud.uploads.map((upload) => upload.outcome)).toEqual(['transient']);

    rig.write('photo.png', bytes(26, 120));
    await rig.settle({ until: () => rig.custody.holds(WS).length > 0 });
    expect(rig.custody.holds(WS).map((hold) => hold.reason)).toEqual(['too-large']);

    const held = rig.custody.holds(WS)[0];
    rig.write('photo.png', P);
    await rig.lane.retry(
      assetStuckSubject(held?.subject ?? { kind: 'path', fold: pathFold(rel('photo.png')) }),
    );
    await rig.tick();
    await rig.drain();
    expect(rig.custody.holds(WS)).toEqual([]);
    expect(rig.cloud.uploads.map((upload) => upload.outcome)).toEqual(['transient']);

    await elapse(STABILITY_MS);
    await rig.drain();

    expect(rig.custody.holds(WS)).toEqual([]);
    expect(rig.cloud.uploads.map((upload) => upload.outcome)).toEqual(['transient', 'stored']);
  });

  test('a rename the filesystem refuses becomes a durable hold instead of a silent retry loop', async () => {
    const denied = new Error(
      "EACCES: permission denied, rename 'photo.png'",
    ) as NodeJS.ErrnoException;
    denied.code = 'EACCES';
    let renames = 0;
    const fs: AssetLaneFs = {
      ...defaultAssetLaneFs,
      rename: async () => {
        renames++;
        throw denied;
      },
    };
    const rig = createRig({ fs });
    const P = bytes(21, 64);
    const record = rig.seedSettled('photo.png', P);
    rig.cloud.renameRecord(record.assetId, 'banner.png');

    await rig.start();
    await rig.drain();
    await rig.tick();
    await rig.drain();

    expect(renames).toBe(1);
    expect(rig.files()).toEqual(['photo.png']);
    expect(rig.custody.holds(WS)).toEqual([
      {
        subject: { kind: 'asset', assetId: record.assetId },
        relPath: 'banner.png',
        reason: 'permission',
        fingerprint: { kind: 'name', path: 'banner.png' },
        firstSeenMs: expect.any(Number),
      },
    ]);
    expect(rig.surface.projected).toEqual([
      [`asset:${record.assetId}`, 'permission', 'banner.png'],
    ]);
  });

  test('a rename cycle member with an unuploaded edit keeps the edit through the park: a redownload at the parked origin never sweeps the parked file', async () => {
    useFakeClock();
    const rig = createRig();
    const A0 = bytes(45, 40);
    const B0 = bytes(46, 44);
    const C0 = bytes(47, 48);
    const C1 = bytes(48, 52);
    const edit = bytes(49, 56);
    const a = rig.seedSettled('a.png', A0);
    const b = rig.seedSettled('b.png', B0);
    const c = rig.seedSettled('c.png', C0);
    rig.write('a.png', edit);
    rig.cloud.renameRecord(a.assetId, 'b.png');
    rig.cloud.renameRecord(b.assetId, 'c.png');
    rig.cloud.renameRecord(c.assetId, 'a.png');
    rig.cloud.overwrite(c.assetId, C1);
    const parked = join(rig.folder, parkingPath(rel('a.png'), a.assetId));
    const stale = new Date(Date.now() - 3_600_000);
    rig.cloud.fetchGate = async (record) => {
      if (existsSync(parked)) utimesSync(parked, stale, stale);
      const stored = rig.cloud.records.get(record.assetId);
      return stored === undefined
        ? { kind: 'gone' }
        : { kind: 'serve', bytes: stored.bytes, etag: stored.etag };
    };

    const editHeldAt = (): string[] =>
      rig.files().filter((name) => hex(rig.read(name)) === hex(edit));
    const editHome = (): string[] => (existsSync(parked) ? [basename(parked)] : ['b.png']);

    await rig.start();
    await elapse(STABILITY_MS);
    await yieldUntil(
      () => rig.cloud.fetches.length > 0,
      'the cycle never launched its first fetch',
    );
    await rig.drain();
    expect(rig.files()).toHaveLength(3);
    expect(rig.files()).toContain('a.png');
    expect(editHeldAt()).toEqual(editHome());

    await rig.tick();
    await rig.drain();
    expect(hex(rig.read('a.png'))).toBe(hex(C1));
    expect(editHeldAt()).toEqual(editHome());

    await rig.settle();

    expect(rig.files()).toEqual(['a.png', 'b.png', 'c.png']);
    expect(hex(rig.read('b.png'))).toBe(hex(edit));
    expect(hex(rig.read('a.png'))).toBe(hex(C1));
    expect(hex(rig.read('c.png'))).toBe(hex(B0));
    expect(rig.cloud.replaces).toEqual([{ assetId: a.assetId, outcome: 'replaced' }]);
    expect(rig.cloud.pathsToSha()).toEqual({
      'a.png': sha256Bytes(C1),
      'b.png': sha256Bytes(edit),
      'c.png': sha256Bytes(B0),
    });
    expect(rig.custody.settlements(WS).map((s) => [s.assetId, s.relPath, s.sha256])).toEqual([
      [a.assetId, 'b.png', sha256Bytes(edit)],
      [b.assetId, 'c.png', sha256Bytes(B0)],
      [c.assetId, 'a.png', sha256Bytes(C1)],
    ]);
    expect(rig.notices).toEqual([]);
  });

  test('the rig drain outwaits a transfer held longer than any number of event-loop turns', async () => {
    const rig = createRig();
    const HELD = bytes(52, 48);
    rig.write('held.png', HELD);
    rig.cloud.uploadGate = async ({ name }) => {
      if (name === 'held.png') await elapse(250);
    };

    await rig.start();
    await rig.settle();

    expect(rig.lane.inFlight).toBe(0);
    expect(rig.cloud.uploads.map((u) => [u.name, u.outcome])).toEqual([['held.png', 'stored']]);
  });

  test('a user file whose name merely looks parked mints under its literal name, so its bytes never race the real x.png for that cloud name', async () => {
    const rig = createRig();
    const PARK_SHAPED = 'x.sync-park-deadbeef.png';
    const X = bytes(50, 40);
    const P = bytes(51, 44);
    rig.write('x.png', X);
    rig.write(PARK_SHAPED, P);
    rig.cloud.uploadGate = async ({ name, bytes: data }) => {
      if (name === 'x.png' && data.byteLength === X.byteLength) await elapse(30);
    };

    await rig.start();
    await rig.settle();

    expect(rig.files()).toEqual(['x.png', PARK_SHAPED]);
    expect(hex(rig.read('x.png'))).toBe(hex(X));
    expect(hex(rig.read(PARK_SHAPED))).toBe(hex(P));
    expect(rig.cloud.uploads.map((u) => [u.name, u.outcome]).sort()).toEqual([
      ['x.png', 'stored'],
      [PARK_SHAPED, 'stored'],
    ]);
    expect(rig.cloud.pathsToSha()).toEqual({
      'x.png': sha256Bytes(X),
      [PARK_SHAPED]: sha256Bytes(P),
    });
    expect(rig.cloud.renames).toEqual([]);
    expect(
      rig.custody
        .settlements(WS)
        .map((s) => [s.relPath, s.sha256])
        .sort(),
    ).toEqual([
      ['x.png', sha256Bytes(X)],
      [PARK_SHAPED, sha256Bytes(P)],
    ]);
    expect(rig.events.filter((event) => event.kind === 'renamed')).toEqual([]);
    expect(rig.notices).toEqual([]);
  });

  test('a user file whose name merely looks parked is trashed under its literal name once its record is deleted', async () => {
    const rig = createRig();
    const PARK_SHAPED = 'x.sync-park-deadbeef.png';
    const record = rig.seedSettled(PARK_SHAPED, bytes(52, 40));
    rig.cloud.remove(record.assetId);

    await rig.start();
    await rig.settle();

    expect(rig.files()).toEqual([]);
    expect(rig.notices).toEqual([
      {
        reason: 'asset-trashed',
        relPath: PARK_SHAPED,
        detail: expect.stringMatching(/\/trash\/[0-9a-f-]+\/x\.sync-park-deadbeef\.png$/),
      },
    ]);
  });

  test('a cloud name-taken on a local rename opens one name hold on the target with one notice, released once the file moves on', async () => {
    useFakeClock();
    const rig = createRig();
    const A = bytes(42, 50);
    const Y = bytes(43, 55);
    const record = rig.seedSettled('a.png', A);
    const stale = rig.cloud.listing();
    rig.cloud.seed('b.png', Y);
    renameSync(join(rig.folder, 'a.png'), join(rig.folder, 'b.png'));
    rig.lane.touch([rel('a.png'), rel('b.png')]);

    await rig.settle({ listing: () => stale });
    for (let i = 0; i < 5; i++) {
      await elapse(STABILITY_MS);
      await rig.tick(() => stale);
      await rig.drain();
    }

    expect(rig.cloud.renames).toEqual([{ from: 'a.png', to: 'b.png' }]);
    expect(rig.cloud.uploads).toEqual([]);
    expect(rig.custody.holds(WS)).toEqual([
      {
        subject: { kind: 'path', fold: 'b.png' },
        relPath: 'b.png',
        reason: 'name-refused',
        fingerprint: { kind: 'name', path: 'b.png' },
        firstSeenMs: expect.any(Number),
      },
    ]);
    expect(rig.surface.projected).toEqual([['asset:b.png', 'name-refused', 'b.png']]);
    expect(rig.notices).toEqual([
      { reason: 'asset-rename-target-occupied', relPath: 'b.png', detail: 'a.png' },
    ]);
    expect(rig.custody.settlements(WS).map((s) => [s.assetId, s.relPath])).toEqual([
      [record.assetId, 'a.png'],
    ]);

    renameSync(join(rig.folder, 'b.png'), join(rig.folder, 'c.png'));
    rig.lane.touch([rel('b.png'), rel('c.png')]);
    await rig.settle();

    expect(rig.custody.holds(WS)).toEqual([]);
    expect(rig.surface.projected).toEqual([]);
    expect(rig.cloud.renames).toEqual([
      { from: 'a.png', to: 'b.png' },
      { from: 'a.png', to: 'c.png' },
    ]);
    expect(rig.cloud.uploads).toEqual([]);
    expect(rig.cloud.pathsToSha()).toEqual({ 'b.png': sha256Bytes(Y), 'c.png': sha256Bytes(A) });
    expect(rig.files()).toEqual(['b.png', 'c.png']);
    expect(hex(rig.read('b.png'))).toBe(hex(Y));
    expect(hex(rig.read('c.png'))).toBe(hex(A));
    expect(rig.custody.settlements(WS).map((s) => [s.assetId, s.relPath])).toEqual([
      [record.assetId, 'c.png'],
      ['00000000-0000-4000-8000-000000000002', 'b.png'],
    ]);
    expect(rig.notices).toHaveLength(1);
    expect(rig.events.filter((e) => e.kind === 'renamed')).toEqual([
      { kind: 'renamed', from: 'a.png', to: 'c.png', direction: 'local' },
    ]);
  });

  test('a re-download and a divergence keep the file mode and stage it readable by its owner only; a materialize creates with the default', async () => {
    useFakeClock();
    const rig = createRig();
    const modeOf = (relPath: string): number => lstatSync(join(rig.folder, relPath)).mode & 0o777;
    const stagedModes: number[] = [];
    rig.tap.onHit = (op) => {
      if (op !== 'chmod') return;
      for (const name of readdirSync(rig.folder)) {
        const restricted = name.startsWith('secret.png') || name.startsWith('draft.png');
        if (restricted && ATOMIC_TEMP_PATH_RE.test(name)) stagedModes.push(modeOf(name));
      }
    };
    const A = bytes(44, 50);
    const A2 = bytes(45, 52);
    const D = bytes(46, 54);
    const mine = bytes(47, 56);
    const theirs = bytes(48, 58);
    const F = bytes(49, 60);
    const secret = rig.seedSettled('secret.png', A);
    chmodSync(join(rig.folder, 'secret.png'), 0o600);
    const draft = rig.seedSettled('draft.png', D);
    chmodSync(join(rig.folder, 'draft.png'), 0o600);
    rig.write('draft.png', mine);
    expect([modeOf('secret.png'), modeOf('draft.png')]).toEqual([0o600, 0o600]);
    rig.cloud.overwrite(secret.assetId, A2);
    rig.cloud.overwrite(draft.assetId, theirs);
    rig.cloud.seed('fresh.png', F);

    await rig.start();
    await rig.settle();

    const sibling = rig.files().find((f) => f.startsWith('draft.png.sync-conflict-')) ?? '';
    expect(rig.files()).toEqual(['draft.png', sibling, 'fresh.png', 'secret.png']);
    expect(hex(rig.read('secret.png'))).toBe(hex(A2));
    expect(hex(rig.read('draft.png'))).toBe(hex(theirs));
    expect(hex(rig.read(sibling))).toBe(hex(mine));
    expect(modeOf('secret.png')).toBe(0o600);
    expect(modeOf('draft.png')).toBe(0o600);
    expect(modeOf(sibling)).toBe(0o600);
    expect(stagedModes.length).toBeGreaterThan(0);
    expect(stagedModes.filter((mode) => (mode & 0o077) !== 0)).toEqual([]);
    writeFileSync(join(rig.folder, 'default-mode.probe'), '', { mode: 0o644 });
    expect(modeOf('fresh.png')).toBe(modeOf('default-mode.probe'));
  });

  test('a record that carries the executable bit sets or clears it on a materialize, a re-download and a divergence', async () => {
    const umask = process.umask(0o022);
    onTestFinished(() => {
      process.umask(umask);
    });
    useFakeClock();
    const rig = createRig();
    const modeOf = (relPath: string): number => lstatSync(join(rig.folder, relPath)).mode & 0o777;
    const tool = rig.seedSettled('tool.png', bytes(60, 50));
    chmodSync(join(rig.folder, 'tool.png'), 0o600);
    const script = rig.seedSettled('script.png', bytes(61, 52));
    chmodSync(join(rig.folder, 'script.png'), 0o755);
    const mine = bytes(62, 54);
    rig.write('script.png', mine);
    const kept = rig.seedSettled('kept.png', bytes(63, 56));
    chmodSync(join(rig.folder, 'kept.png'), 0o700);
    rig.cloud.overwrite(tool.assetId, bytes(64, 58));
    rig.cloud.markExecutable(tool.assetId, true);
    rig.cloud.overwrite(script.assetId, bytes(65, 60));
    rig.cloud.markExecutable(script.assetId, false);
    rig.cloud.overwrite(kept.assetId, bytes(66, 62));
    rig.cloud.markExecutable(rig.cloud.seed('fresh.png', bytes(67, 64)).assetId, true);
    rig.cloud.markExecutable(rig.cloud.seed('plain.png', bytes(68, 66)).assetId, false);

    await rig.start();
    await rig.settle();

    const sibling = rig.files().find((f) => f.startsWith('script.png.sync-conflict-')) ?? '';
    expect(rig.files()).toEqual([
      'fresh.png',
      'kept.png',
      'plain.png',
      'script.png',
      sibling,
      'tool.png',
    ]);
    expect(hex(rig.read('tool.png'))).toBe(hex(bytes(64, 58)));
    expect(hex(rig.read('script.png'))).toBe(hex(bytes(65, 60)));
    expect(hex(rig.read(sibling))).toBe(hex(mine));
    expect(modeOf('tool.png')).toBe(0o700);
    expect(modeOf('script.png')).toBe(0o644);
    expect(modeOf(sibling)).toBe(0o755);
    expect(modeOf('kept.png')).toBe(0o700);
    expect(modeOf('fresh.png')).toBe(0o755);
    writeFileSync(join(rig.folder, 'default-mode.probe'), '', { mode: 0o644 });
    expect(modeOf('plain.png')).toBe(modeOf('default-mode.probe'));
  });

  test('a watcher touch after the lane wrote a file is an echo: no read, no upload', async () => {
    useFakeClock();
    const rig = createRig();
    const A = bytes(23, 50);
    const record = rig.cloud.seed('a.png', A);
    await rig.start();
    await rig.settle();
    const settled = rig.custody.settlements(WS);
    expect(settled).toEqual([
      {
        assetId: record.assetId,
        relPath: 'a.png',
        relPathFold: 'a.png',
        sha256: sha256Bytes(A),
        byteLength: 50,
        hints: rig.hintsOf('a.png'),
        seq: 2,
      },
    ]);

    rig.lane.touch([rel('a.png')]);
    await rig.settle();

    expect(rig.tap.count('readRange')).toBe(0);
    expect(rig.cloud.uploads).toEqual([]);
    expect(rig.custody.settlements(WS)).toEqual(settled);
    expect(hex(rig.read('a.png'))).toBe(hex(A));
  });

  test('a symlink in the folder is never read and never minted', async () => {
    useFakeClock();
    const rig = createRig();
    const R = bytes(24, 60);
    rig.write('real.png', R);
    symlinkSync(join(rig.folder, 'real.png'), join(rig.folder, 'link.png'));

    await rig.start();
    await rig.settle();

    expect(rig.files()).toEqual(['link.png', 'real.png']);
    expect(rig.tap.reads).toEqual(['real.png', 'real.png', 'real.png']);
    expect(rig.cloud.uploads.map((u) => [u.name, u.outcome])).toEqual([['real.png', 'stored']]);
    expect(rig.custody.settlements(WS).map((s) => s.relPath)).toEqual(['real.png']);
  });

  test('stop() aborts an in-flight fetch and leaves no claim behind', async () => {
    useFakeClock();
    const rig = createRig();
    const reasons: string[] = [];
    rig.cloud.fetchGate = (_record, signal) =>
      new Promise((_resolve, reject) => {
        signal?.addEventListener(
          'abort',
          () => {
            reasons.push(String((signal.reason as Error).message));
            reject(signal.reason);
          },
          { once: true },
        );
      });
    rig.cloud.seed('a.png', bytes(25, 40));

    await rig.start();
    expect(rig.lane.inFlight).toBe(1);
    await rig.lane.stop();

    expect(reasons).toEqual(['asset lane stopped']);
    expect(rig.lane.inFlight).toBe(0);
    expect(rig.custody.settlements(WS)).toEqual([]);
    expect(rig.files()).toEqual([]);
  });

  test('a reversed attachment deletion is explained once after an interrupted landing retries', async () => {
    useFakeClock();
    const rig = createRig();
    const original = bytes(117, 45);
    const replacement = bytes(118, 55);
    const record = rig.seedSettled('photo.png', original);
    rmSync(join(rig.folder, 'photo.png'));
    rig.cloud.overwrite(record.assetId, replacement);
    rig.tap.failNext.set('link', 1);

    await rig.start();
    await rig.settle({ until: () => rig.tap.failNext.get('link') === 0 });

    expect(rig.files()).toEqual([]);
    expect(rig.custody.byAssetId(WS, record.assetId)?.hints).toBeNull();
    expect(rig.notices).toEqual([]);

    await rig.settle();

    expect(rig.files()).toEqual(['photo.png']);
    expect(hex(rig.read('photo.png'))).toBe(hex(replacement));
    expect(rig.custody.byAssetId(WS, record.assetId)?.hints).toEqual(rig.hintsOf('photo.png'));
    expect(rig.notices).toEqual([
      { reason: 'asset-delete-lost-to-change', relPath: 'photo.png', detail: null },
    ]);
  });

  test.each(['a name refusal', 'a cloud rename after its claim'] as const)(
    'an interrupted attachment restore explains both names after %s',
    async (interruption) => {
      useFakeClock();
      const rig = createRig();
      const record = rig.seedSettled('photo.png', bytes(136, 45));
      const replacement = bytes(137, 55);
      rmSync(join(rig.folder, 'photo.png'));
      rig.cloud.overwrite(record.assetId, replacement);
      let refused = false;
      if (interruption === 'a name refusal') {
        rig.cloud.renameRecord(record.assetId, 'renamed.png');
        rig.tap.onHit = (op) => {
          if (op === 'link' && !refused) {
            refused = true;
            throw Object.assign(new Error('injected long attachment name'), {
              code: 'ENAMETOOLONG',
            });
          }
        };
      } else {
        rig.tap.failNext.set('link', 1);
      }

      await rig.start();
      await rig.settle({
        until: () => refused || rig.tap.failNext.get('link') === 0,
      });
      rig.tap.onHit = null;
      expect(rig.files()).toEqual([]);
      expect(rig.notices).toEqual([]);
      if (interruption === 'a name refusal') {
        expect(refused).toBe(true);
        expect(rig.custody.byAssetId(WS, record.assetId)).toBeNull();
        expect(rig.custody.holds(WS).map((hold) => [hold.subject, hold.reason])).toEqual([
          [{ kind: 'asset', assetId: record.assetId }, 'name-refused'],
        ]);
      } else {
        expect(rig.tap.failNext.get('link')).toBe(0);
        expect(rig.custody.byAssetId(WS, record.assetId)?.hints).toBeNull();
      }
      rig.cloud.renameRecord(record.assetId, 'valid.png');

      await rig.settle();

      expect(rig.files()).toEqual(['valid.png']);
      expect(hex(rig.read('valid.png'))).toBe(hex(replacement));
      expect(rig.cloud.pathsToSha()).toEqual({ 'valid.png': sha256Bytes(replacement) });
      expect(rig.custody.byAssetId(WS, record.assetId)?.relPath).toBe('valid.png');
      expect(rig.custody.byAssetId(WS, record.assetId)?.hints).toEqual(rig.hintsOf('valid.png'));
      expect(rig.custody.uploads(WS)).toEqual([]);
      expect(rig.custody.holds(WS)).toEqual([]);
      expect(rig.notices).toEqual([
        { reason: 'asset-delete-lost-to-change', relPath: 'valid.png', detail: 'photo.png' },
      ]);
    },
  );

  test.each(['another tick', 'a transient fetch', 'Retry', 'a removed Cloud record'] as const)(
    'a name-refused attachment restore keeps the right explanation through %s',
    async (interruption) => {
      useFakeClock();
      const rig = createRig();
      const record = rig.seedSettled('photo.png', bytes(138, 45));
      const replacement = bytes(139, 55);
      rmSync(join(rig.folder, 'photo.png'));
      rig.cloud.overwrite(record.assetId, replacement);
      rig.cloud.renameRecord(record.assetId, 'renamed.png');
      let refused = false;
      rig.tap.onHit = (op) => {
        if (op === 'link' && !refused) {
          refused = true;
          throw Object.assign(new Error('injected long attachment name'), {
            code: 'ENAMETOOLONG',
          });
        }
      };
      await rig.start();
      await rig.settle({ until: () => refused });
      rig.tap.onHit = null;
      expect(refused).toBe(true);
      expect(rig.custody.byAssetId(WS, record.assetId)).toBeNull();
      expect(rig.custody.holds(WS).map((hold) => hold.reason)).toEqual(['name-refused']);
      expect(rig.files()).toEqual([]);
      expect(rig.notices).toEqual([]);

      const finalPath = interruption === 'Retry' ? 'renamed.png' : 'valid.png';
      if (interruption === 'Retry')
        await rig.lane.retry(assetStuckSubject({ kind: 'asset', assetId: record.assetId }));
      else rig.cloud.renameRecord(record.assetId, finalPath);
      if (interruption === 'a transient fetch') {
        let misses = 0;
        rig.cloud.fetchGate = async () => {
          misses++;
          return { kind: 'transient' };
        };
        await rig.tick();
        await rig.drain();
        expect(misses).toBe(1);
        rig.cloud.fetchGate = null;
        await elapse(LADDER_MS[0] * 2);
      } else {
        const entered = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const etag = wholeFileEtag(sha256Bytes(replacement));
        rig.cloud.fetchGate = async () => {
          entered.resolve();
          await release.promise;
          return { kind: 'serve', bytes: replacement, etag };
        };
        try {
          await rig.tick();
          await entered.promise;
          expect(rig.lane.inFlight).toBe(1);
          expect(rig.custody.byAssetId(WS, record.assetId)).toBeNull();
          expect(rig.custody.holds(WS)).toEqual([]);
          if (interruption === 'a removed Cloud record') rig.cloud.remove(record.assetId);
          await rig.tick();
        } finally {
          release.resolve();
          rig.cloud.fetchGate = null;
          await rig.drain();
        }
      }
      await rig.settle();

      expect(rig.custody.uploads(WS)).toEqual([]);
      expect(rig.custody.holds(WS)).toEqual([]);
      if (interruption === 'a removed Cloud record') {
        expect(rig.files()).toEqual([]);
        expect(rig.cloud.pathsToSha()).toEqual({});
        expect(rig.custody.byAssetId(WS, record.assetId)).toBeNull();
        expect(
          rig.notices.filter((notice) => notice.reason === 'asset-delete-lost-to-change'),
        ).toEqual([]);
      } else {
        expect(rig.files()).toEqual([finalPath]);
        expect(hex(rig.read(finalPath))).toBe(hex(replacement));
        expect(rig.cloud.pathsToSha()).toEqual({ [finalPath]: sha256Bytes(replacement) });
        expect(rig.custody.byAssetId(WS, record.assetId)?.relPath).toBe(finalPath);
        expect(rig.custody.byAssetId(WS, record.assetId)?.hints).toEqual(rig.hintsOf(finalPath));
        expect(rig.notices).toEqual([
          { reason: 'asset-delete-lost-to-change', relPath: finalPath, detail: 'photo.png' },
        ]);
      }
    },
  );

  test.each([
    ['Unicode normalization', 'cafe\u0301.png', 'café.png', false],
    ['recorded cloud spelling', 'Photo.png', 'photo.png', true],
  ] as const)(
    'an attachment replacement with %s does not invent a cloud rename',
    async (_label, localPath, cloudPath, recordedSpelling) => {
      useFakeClock();
      const rig = createRig();
      const original = bytes(121, 47);
      const replacement = bytes(122, 59);
      const record = rig.seedSettled(localPath, original);
      if (recordedSpelling) {
        rig.custody.settle(WS, {
          assetId: record.assetId,
          relPath: rel(localPath),
          cloudPath: rel(cloudPath),
          sha256: sha256Bytes(original),
          byteLength: original.byteLength,
          hints: rig.hintsOf(localPath),
        });
      }
      rmSync(join(rig.folder, localPath));
      rig.cloud.renameRecord(record.assetId, cloudPath);
      rig.cloud.overwrite(record.assetId, replacement);

      await rig.start();
      await rig.drain();
      await elapse(PAIR_WINDOW_MS);
      rig.lane.observeWalk([]);
      await rig.settle();

      expect(rig.files()).toEqual([cloudPath]);
      expect(hex(rig.read(cloudPath))).toBe(hex(replacement));
      expect(rig.custody.byAssetId(WS, record.assetId)?.relPath).toBe(cloudPath);
      expect(rig.notices).toEqual([
        { reason: 'asset-delete-lost-to-change', relPath: cloudPath, detail: null },
      ]);
    },
  );

  test.each([
    ['a recorded cloud spelling', 'Photo.png', 'photo.png', 'Photo.png', false],
    [
      'a case-distinct cloud spelling with normalization-equivalent delivery names',
      'cafe\u0301.png',
      'Café.png',
      'café.png',
      false,
    ],
    ['an interrupted rename back', 'photo.png', null, 'renamed.png', true],
  ] as const)(
    'a restored attachment uses one name after %s',
    async (_label, deletedPath, priorCloudPath, firstCloudPath, interrupted) => {
      useFakeClock();
      const rig = createRig();
      const original = bytes(130, 47);
      const replacement = bytes(131, 59);
      const record = rig.seedSettled(deletedPath, original);
      if (priorCloudPath !== null) {
        rig.cloud.renameRecord(record.assetId, priorCloudPath);
        rig.custody.settle(WS, {
          assetId: record.assetId,
          relPath: rel(deletedPath),
          cloudPath: rel(priorCloudPath),
          sha256: sha256Bytes(original),
          byteLength: original.byteLength,
          hints: rig.hintsOf(deletedPath),
        });
      }
      rmSync(join(rig.folder, deletedPath));
      rig.cloud.renameRecord(record.assetId, firstCloudPath);
      rig.cloud.overwrite(record.assetId, replacement);
      if (interrupted) rig.tap.failNext.set('link', 1);

      await rig.start();
      if (interrupted) {
        await rig.settle({ until: () => rig.tap.failNext.get('link') === 0 });
        expect(rig.files()).toEqual([]);
        expect(rig.custody.byAssetId(WS, record.assetId)?.hints).toBeNull();
        expect(rig.notices).toEqual([]);
        rig.cloud.renameRecord(record.assetId, deletedPath);
      }
      await rig.settle();

      const finalPath = interrupted ? deletedPath : firstCloudPath;
      expect(rig.files()).toEqual([finalPath]);
      expect(hex(rig.read(finalPath))).toBe(hex(replacement));
      expect(rig.cloud.pathsToSha()).toEqual({ [finalPath]: sha256Bytes(replacement) });
      expect(rig.custody.byAssetId(WS, record.assetId)?.relPath).toBe(finalPath);
      expect(rig.notices).toEqual([
        { reason: 'asset-delete-lost-to-change', relPath: finalPath, detail: null },
      ]);
    },
  );

  test('a file the person recreates during a failed restore is adopted without a daemon restore notice', async () => {
    useFakeClock();
    const rig = createRig();
    const record = rig.seedSettled('photo.png', bytes(123, 45));
    const replacement = bytes(124, 55);
    rmSync(join(rig.folder, 'photo.png'));
    rig.cloud.overwrite(record.assetId, replacement);
    rig.tap.failNext.set('link', 1);

    await rig.start();
    await rig.settle({ until: () => rig.tap.failNext.get('link') === 0 });
    expect(rig.files()).toEqual([]);
    expect(rig.custody.byAssetId(WS, record.assetId)?.hints).toBeNull();
    expect(rig.notices).toEqual([]);
    rig.write('photo.png', replacement);

    await rig.settle();

    expect(hex(rig.read('photo.png'))).toBe(hex(replacement));
    expect(rig.custody.byAssetId(WS, record.assetId)?.hints).toEqual(rig.hintsOf('photo.png'));
    expect(rig.notices).toEqual([]);
  });

  test('an adopted restore does not leak its explanation into a later interrupted edit conflict', async () => {
    useFakeClock();
    const rig = createRig();
    const record = rig.seedSettled('photo.png', bytes(132, 45));
    const adopted = bytes(133, 55);
    const localEdit = bytes(134, 65);
    const cloudEdit = bytes(135, 75);
    rmSync(join(rig.folder, 'photo.png'));
    rig.cloud.overwrite(record.assetId, adopted);
    rig.tap.failNext.set('link', 1);

    await rig.start();
    await rig.settle({ until: () => rig.tap.failNext.get('link') === 0 });
    expect(rig.files()).toEqual([]);
    expect(rig.custody.byAssetId(WS, record.assetId)?.hints).toBeNull();
    rig.write('photo.png', adopted);
    await rig.settle();
    expect(rig.custody.byAssetId(WS, record.assetId)?.hints).toEqual(rig.hintsOf('photo.png'));
    expect(rig.notices).toEqual([]);

    rig.write('photo.png', localEdit);
    rig.cloud.overwrite(record.assetId, cloudEdit);
    rig.tap.failNext.set('link', 1);
    rig.lane.touch([rel('photo.png')]);
    await rig.settle({ until: () => rig.tap.failNext.get('link') === 0 });
    await rig.settle();

    const sibling = rig.files().find((path) => path.startsWith('photo.png.sync-conflict-')) ?? '';
    expect(sibling).not.toBe('');
    expect(rig.files()).toEqual([sibling, 'photo.png'].sort());
    expect(hex(rig.read('photo.png'))).toBe(hex(cloudEdit));
    expect(hex(rig.read(sibling))).toBe(hex(localEdit));
    expect(rig.cloud.pathsToSha()).toEqual({
      'photo.png': sha256Bytes(cloudEdit),
      [sibling]: sha256Bytes(localEdit),
    });
    expect(rig.custody.byAssetId(WS, record.assetId)?.relPath).toBe('photo.png');
    expect(rig.custody.uploads(WS)).toEqual([]);
    expect(rig.custody.holds(WS)).toEqual([]);
    expect(rig.custody.divergences(WS)).toEqual([]);
    expect(rig.notices).toEqual([
      { reason: 'asset-kept-both', relPath: 'photo.png', detail: sibling },
    ]);
  });

  test('an interrupted restore that later displaces a local file keeps only the kept-both explanation', async () => {
    useFakeClock();
    const rig = createRig();
    const record = rig.seedSettled('photo.png', bytes(125, 45));
    const replacement = bytes(126, 55);
    const localBytes = bytes(127, 65);
    rmSync(join(rig.folder, 'photo.png'));
    rig.cloud.overwrite(record.assetId, replacement);
    rig.tap.failNext.set('link', 1);

    await rig.start();
    await rig.settle({ until: () => rig.tap.failNext.get('link') === 0 });
    expect(rig.files()).toEqual([]);
    expect(rig.custody.byAssetId(WS, record.assetId)?.hints).toBeNull();
    expect(rig.notices).toEqual([]);
    rig.write('photo.png', localBytes);

    await rig.settle();

    const sibling = rig.files().find((path) => path.startsWith('photo.png.sync-conflict-')) ?? '';
    expect(sibling).not.toBe('');
    expect(rig.files()).toEqual([sibling, 'photo.png'].sort());
    expect(hex(rig.read('photo.png'))).toBe(hex(replacement));
    expect(hex(rig.read(sibling))).toBe(hex(localBytes));
    expect(rig.cloud.pathsToSha()).toEqual({
      'photo.png': sha256Bytes(replacement),
      [sibling]: sha256Bytes(localBytes),
    });
    expect(rig.custody.byAssetId(WS, record.assetId)?.relPath).toBe('photo.png');
    expect(rig.custody.uploads(WS)).toEqual([]);
    expect(rig.custody.holds(WS)).toEqual([]);
    expect(rig.custody.pendingLinkFixes(WS)).toEqual([]);
    expect(rig.custody.pendingLinkRemovals(WS)).toEqual([]);
    expect(rig.custody.divergences(WS)).toEqual([]);
    expect(rig.notices).toEqual([
      { reason: 'asset-kept-both', relPath: 'photo.png', detail: sibling },
    ]);
  });

  test('a restored attachment that displaces a local file keeps the notice naming its preserved sibling', async () => {
    useFakeClock();
    const rig = createRig();
    const cloudBytes = bytes(119, 81);
    const localBytes = bytes(120, 93);
    const record = rig.seedSettled('image.png', cloudBytes);
    rig.write('theirs.png', localBytes);
    expect(rig.hintsOf('theirs.png').ino).not.toBe(rig.hintsOf('image.png').ino);
    rmSync(join(rig.folder, 'image.png'));
    rig.cloud.renameRecord(record.assetId, 'theirs.png');

    await rig.start();
    await rig.settle();

    const sibling = rig.files().find((path) => path.startsWith('theirs.png.sync-conflict-')) ?? '';
    expect(sibling).not.toBe('');
    expect(rig.files()).toEqual([sibling, 'theirs.png'].sort());
    expect(hex(rig.read('theirs.png'))).toBe(hex(cloudBytes));
    expect(hex(rig.read(sibling))).toBe(hex(localBytes));
    expect(rig.cloud.pathsToSha()).toEqual({
      'theirs.png': sha256Bytes(cloudBytes),
      [sibling]: sha256Bytes(localBytes),
    });
    expect(rig.custody.byAssetId(WS, record.assetId)?.relPath).toBe('theirs.png');
    expect(rig.custody.uploads(WS)).toEqual([]);
    expect(rig.custody.holds(WS)).toEqual([]);
    expect(rig.custody.pendingLinkFixes(WS)).toEqual([]);
    expect(rig.custody.pendingLinkRemovals(WS)).toEqual([]);
    expect(rig.custody.divergences(WS)).toEqual([]);
    expect(rig.notices).toEqual([
      { reason: 'asset-kept-both', relPath: 'theirs.png', detail: sibling },
    ]);
  });

  test('a materialize claims custody before the write and confirms on the retry', async () => {
    useFakeClock();
    const rig = createRig();
    const A = bytes(26, 45);
    const record = rig.cloud.seed('a.png', A);
    rig.tap.failNext.set('link', 1);

    await rig.start();
    await rig.drainTransfers();

    expect(rig.custody.settlements(WS)).toEqual([
      {
        assetId: record.assetId,
        relPath: 'a.png',
        relPathFold: 'a.png',
        sha256: sha256Bytes(A),
        byteLength: 45,
        hints: null,
        seq: 1,
      },
    ]);
    expect(rig.files()).toEqual([]);

    await rig.settle();
    expect(rig.files()).toEqual(['a.png']);
    expect(hex(rig.read('a.png'))).toBe(hex(A));
    expect(rig.custody.settlements(WS)).toEqual([
      {
        assetId: record.assetId,
        relPath: 'a.png',
        relPathFold: 'a.png',
        sha256: sha256Bytes(A),
        byteLength: 45,
        hints: rig.hintsOf('a.png'),
        seq: 2,
      },
    ]);
  });

  test('the same bytes under another name become their own record: dedup answers only the exact name', async () => {
    useFakeClock();
    const rig = createRig();
    const P = bytes(27, 80);
    rig.write('photo.png', P);
    await rig.start();
    await rig.settle();
    const photo = rig.cloud.byPath('photo.png');
    if (photo === null) throw new Error('photo.png did not mint');

    copyFileSync(join(rig.folder, 'photo.png'), join(rig.folder, 'banner.png'));
    rig.lane.touch([rel('banner.png')]);
    await rig.settle();

    const banner = rig.cloud.byPath('banner.png');
    expect(rig.files()).toEqual(['banner.png', 'photo.png']);
    expect(rig.cloud.uploads.map((u) => [u.name, u.outcome])).toEqual([
      ['photo.png', 'stored'],
      ['banner.png', 'stored'],
    ]);
    expect(rig.cloud.renames).toEqual([]);
    expect(rig.cloud.pathsToSha()).toEqual({
      'banner.png': sha256Bytes(P),
      'photo.png': sha256Bytes(P),
    });
    expect(rig.custody.settlements(WS).map((s) => [s.assetId, s.relPath])).toEqual([
      [photo.assetId, 'photo.png'],
      [banner?.assetId, 'banner.png'],
    ]);
    expect(legacyAliasPaths(rig.custodyPath)).toEqual([]);
    expect(rig.notices).toEqual([]);
  });

  test('a legacy alias row is inert: the aliased file mints as its own record and deleting the original only tombstones the original', async () => {
    useFakeClock();
    const rig = createRig();
    const P = bytes(29, 80);
    const photo = rig.seedSettled('photo.png', P);
    copyFileSync(join(rig.folder, 'photo.png'), join(rig.folder, 'banner.png'));
    seedLegacyAlias(rig.custodyPath, {
      relPath: 'banner.png',
      assetId: photo.assetId,
      sha256: sha256Bytes(P),
      hints: rig.hintsOf('banner.png'),
    });

    await rig.start();
    await rig.settle();

    const banner = rig.cloud.byPath('banner.png');
    expect(banner).not.toBeNull();
    expect(banner?.assetId).not.toBe(photo.assetId);
    expect(rig.cloud.uploads.map((u) => [u.name, u.outcome])).toEqual([['banner.png', 'stored']]);
    expect(rig.custody.settlements(WS).map((s) => [s.assetId, s.relPath])).toEqual([
      [photo.assetId, 'photo.png'],
      [banner?.assetId, 'banner.png'],
    ]);

    rmSync(join(rig.folder, 'photo.png'));
    rig.lane.touch([rel('photo.png')]);
    await elapse(PAIR_WINDOW_MS);
    await rig.settle();

    expect(rig.cloud.deletes).toEqual(['photo.png']);
    expect(rig.cloud.renames).toEqual([]);
    expect(rig.cloud.pathsToSha()).toEqual({ 'banner.png': sha256Bytes(P) });
    expect(rig.cloud.byPath('banner.png')?.assetId).toBe(banner?.assetId);
    expect(rig.custody.settlements(WS).map((s) => s.relPath)).toEqual(['banner.png']);
    expect(legacyAliasPaths(rig.custodyPath)).toEqual(['banner.png']);
  });

  test.each(['observed replacement', 'changed preflight'] as const)(
    'retiring an unsent upload automatically uploads its replacement without another listing (%s)',
    async (mode) => {
      useFakeClock();
      const original = bytes(27, 80);
      const replacement = bytes(28, 96);
      let probes = 0;
      const preflightReached = Promise.withResolvers<void>();
      const preflightRelease = Promise.withResolvers<void>();
      const rig: Rig = createRig({
        fs: {
          ...defaultAssetLaneFs,
          async lstat(absPath) {
            if (basename(absPath) === 'photo.png') {
              probes++;
              if (mode === 'changed preflight' && probes === 2) {
                rig.write('photo.png', replacement);
                preflightReached.resolve();
                await preflightRelease.promise;
              }
            }
            return defaultAssetLaneFs.lstat(absPath);
          },
        },
      });
      rig.write('photo.png', original);
      const stale = rig.custody.openUpload(WS, {
        relPath: rel('photo.png'),
        cloudName: rel('photo.png'),
        intent: { kind: 'mint', supersedes: null },
        idempotencyKey: 'stale-unsent-upload',
        sha256: sha256Bytes(original),
        hints: rig.hintsOf('photo.png'),
        createdMs: Date.now(),
      });
      if (mode === 'observed replacement') rig.write('photo.png', replacement);
      const firstTick = rig.tick();
      try {
        if (mode === 'changed preflight') {
          await preflightReached.promise;
          await elapse(2_000);
          await elapse(STABILITY_MS);
          preflightRelease.resolve();
        }
        await firstTick;
      } finally {
        preflightRelease.resolve();
      }
      await elapse(STABILITY_MS);
      await rig.drain();
      expect(rig.custody.uploadAt(WS, stale.relPathFold)?.idempotencyKey).not.toBe(
        stale.idempotencyKey,
      );
      expect(rig.tap.count('createUpload')).toBe(0);
      const listings = rig.tap.count('pageNames');
      await elapse(2_000);
      await rig.drain();
      await elapse(STABILITY_MS);
      await rig.drain();
      expect(rig.tap.count('createUpload')).toBe(1);
      expect(rig.tap.count('pageNames')).toBe(listings);
      expect(rig.cloud.pathsToSha()).toEqual({ 'photo.png': sha256Bytes(replacement) });
    },
  );

  test('a file whose exact cloud name already holds its bytes settles on that record without sending a part', async () => {
    useFakeClock();
    const rig = createRig();
    const P = bytes(28, 80);
    const record = rig.cloud.seed('photo.png', P);
    rig.write('photo.png', P);
    rig.cloud.uploadGate = async () => {
      throw new Error('a deduped create must not reach complete');
    };

    await rig.start();
    await rig.settle({
      listing: () => [],
      until: () => rig.custody.settlements(WS).length > 0,
    });

    expect(rig.cloud.uploads.map((u) => [u.name, u.outcome])).toEqual([['photo.png', 'deduped']]);
    expect(rig.cloud.calls.filter((call) => call.startsWith('part'))).toEqual([]);
    expect(rig.custody.settlements(WS)).toEqual([
      {
        assetId: record.assetId,
        relPath: 'photo.png',
        relPathFold: 'photo.png',
        sha256: sha256Bytes(P),
        byteLength: 80,
        hints: rig.hintsOf('photo.png'),
        seq: 1,
      },
    ]);
    expect(rig.custody.uploads(WS)).toEqual([]);
  });

  test('a file under a generic clipboard name settles on the cloud record at that name holding its bytes', async () => {
    useFakeClock();
    const rig = createRig();
    const P = bytes(29, 80);
    const seeded = rig.cloud.seed('image.png', P);
    rig.write('image.png', P);

    await rig.start();
    await rig.settle({
      listing: () => [],
      until: () => rig.custody.settlements(WS).length > 0,
    });

    expect(rig.cloud.uploads.map((u) => [u.name, u.outcome])).toEqual([['image.png', 'deduped']]);
    expect(rig.custody.settlements(WS).map((s) => [s.relPath, s.sha256])).toEqual([
      ['image.png', sha256Bytes(P)],
    ]);
    expect(rig.custody.settlements(WS)[0]?.assetId).toBe(seeded.assetId);
  });

  test('retry releases a hold, projects the empty set, and the next tick re-holds an unchanged file', async () => {
    useFakeClock();
    const rig = createRig();
    const abs = join(rig.folder, 'huge.mp4');
    writeFileSync(abs, '');
    truncateSync(abs, 4 * 1024 ** 3);
    await rig.start();
    await elapse(STABILITY_MS);
    await rig.tick();
    expect(rig.surface.projected).toEqual([['asset:huge.mp4', 'too-large', 'huge.mp4']]);

    await rig.lane.retry('asset:huge.mp4');

    expect(rig.custody.holds(WS)).toEqual([]);
    expect(rig.surface.projected).toEqual([]);
    await elapse(STABILITY_MS);
    await rig.tick();
    expect(rig.custody.holds(WS).map((hold) => hold.reason)).toEqual(['too-large']);
    expect(rig.surface.projected).toEqual([['asset:huge.mp4', 'too-large', 'huge.mp4']]);
    expect(rig.tap.count('readRange')).toBe(0);
    expect(rig.cloud.uploads).toEqual([]);
  });

  test('a listed record whose body is gone backs off along the ladder, then holds as a damaged copy until the record leaves the listing', async () => {
    useFakeClock();
    const rig = createRig();
    const record = rig.cloud.seed('missing.png', bytes(33, 500));
    rig.cloud.fetchGate = async () => ({ kind: 'gone' });
    await rig.start();
    await rig.drain();
    for (let tick = 0; tick < 30; tick++) {
      await elapse(30_000);
      await rig.tick();
      await rig.drain();
    }

    expect(rig.cloud.fetches).toHaveLength(6);
    expect(rig.custody.holds(WS)).toEqual([
      {
        subject: { kind: 'asset', assetId: record.assetId },
        relPath: 'missing.png',
        reason: 'cloud-copy-damaged',
        fingerprint: {
          kind: 'record',
          sha256: record.sha256,
          path: 'missing.png',
          failedCheck: 'download-not-found',
        },
        firstSeenMs: expect.any(Number),
      },
    ]);
    const ladderMs = 2_000 + 10_000 + 30_000 + 120_000 + 300_000;
    expect((rig.custody.holds(WS)[0]?.firstSeenMs ?? 0) - T).toBeGreaterThanOrEqual(ladderMs);
    expect(rig.surface.projected).toEqual([
      [`asset:${record.assetId}`, 'cloud-copy-damaged', 'missing.png'],
    ]);
    expect(rig.files()).toEqual([]);
    expect(rig.notices).toEqual([]);

    rig.cloud.remove(record.assetId);
    await rig.tick();
    await rig.drain();
    expect(rig.custody.holds(WS)).toEqual([]);
    expect(rig.surface.projected).toEqual([]);
    expect(rig.cloud.fetches).toHaveLength(6);
  });

  test('repair releases a damaged-copy hold and the record materializes once the cloud serves it', async () => {
    const rig = createRig();
    const data = bytes(31, 900);
    const record = rig.cloud.seed('photo.png', data);
    rig.cloud.fetchGate = async () => ({ kind: 'serve', bytes: bytes(32, 900), etag: record.etag });
    await rig.start();
    await rig.settle({ until: () => rig.custody.holds(WS).length === 1 });

    expect(rig.custody.holds(WS)).toEqual([
      {
        subject: { kind: 'asset', assetId: record.assetId },
        relPath: 'photo.png',
        reason: 'cloud-copy-damaged',
        fingerprint: {
          kind: 'record',
          sha256: record.sha256,
          path: 'photo.png',
          failedCheck: 'download-digest-mismatch',
        },
        firstSeenMs: expect.any(Number),
      },
    ]);
    expect(rig.surface.projected).toEqual([
      [`asset:${record.assetId}`, 'cloud-copy-damaged', 'photo.png'],
    ]);
    expect(existsSync(join(rig.folder, 'photo.png'))).toBe(false);
    const fetchesWhileHeld = rig.cloud.fetches.length;
    await rig.tick();
    await rig.drain();
    expect(rig.cloud.fetches).toHaveLength(fetchesWhileHeld);

    rig.cloud.fetchGate = null;
    await rig.lane.repair(`asset:${record.assetId}`);

    expect(rig.custody.holds(WS)).toEqual([]);
    expect(rig.surface.projected).toEqual([]);
    await rig.settle({ until: () => existsSync(join(rig.folder, 'photo.png')) });
    expect(hex(rig.read('photo.png'))).toBe(hex(data));
    expect(
      rig.custody.settlements(WS).map((row) => [row.assetId, row.relPath, row.sha256]),
    ).toEqual([[record.assetId, 'photo.png', record.sha256]]);
  });

  test('a redirect refused by the delivery-header contract holds as redirected, not damaged, immediately and without a retry', async () => {
    const rig = createRig();
    const data = bytes(31, 700);
    const record = rig.cloud.seed('logo.png', data);
    rig.cloud.fetchGate = async () => ({ kind: 'redirect-refused' });
    await rig.start();
    await rig.settle({ until: () => rig.custody.holds(WS).length === 1 });

    expect(rig.cloud.fetches).toHaveLength(1);
    expect(rig.custody.holds(WS)).toEqual([
      {
        subject: { kind: 'asset', assetId: record.assetId },
        relPath: 'logo.png',
        reason: 'cloud-redirected',
        fingerprint: { kind: 'record', sha256: record.sha256, path: 'logo.png' },
        firstSeenMs: expect.any(Number),
      },
    ]);
    expect(rig.surface.projected).toEqual([
      [`asset:${record.assetId}`, 'cloud-redirected', 'logo.png'],
    ]);
    const fetchesWhileHeld = rig.cloud.fetches.length;
    await rig.tick();
    await rig.drain();
    expect(rig.cloud.fetches).toHaveLength(fetchesWhileHeld);
  });

  describe('a cloud-copy hold on an asset stored in parts', () => {
    const PART = 32;

    async function seedInParts(rig: Rig, path: string, data: Uint8Array): Promise<CloudRecord> {
      const record = rig.cloud.seed(path, data);
      await rig.cloud.overwriteInParts(record.assetId, data, PART);
      return record;
    }

    async function passes(rig: Rig, count: number): Promise<void> {
      for (let pass = 0; pass < count; pass++) {
        await elapse(30_000);
        await rig.tick();
        await rig.drain();
      }
    }

    test.each([
      {
        miss: 'a body that does not match its parts etag',
        reason: 'cloud-copy-damaged',
        answer: (listed: AssetRecord): FakeFetchAnswer => ({
          kind: 'serve',
          bytes: bytes(91, 100),
          etag: listed.etag ?? null,
        }),
      },
      {
        miss: 'a body still gone after the retry ladder',
        reason: 'cloud-copy-damaged',
        answer: (): FakeFetchAnswer => ({ kind: 'gone' }),
      },
      {
        miss: 'a redirect the delivery-header contract refuses',
        reason: 'cloud-redirected',
        answer: (): FakeFetchAnswer => ({ kind: 'redirect-refused' }),
      },
    ] as const)(
      'after $miss, the hold keeps the folder from refetching until a teammate replaces the asset at the same size, then the new bytes arrive once',
      async ({ reason, answer }) => {
        useFakeClock();
        const rig = createRig();
        const record = await seedInParts(rig, 'clip.png', bytes(90, 100));
        rig.cloud.fetchGate = async (listed) => answer(listed);
        await rig.start();
        await rig.drain();
        await passes(rig, 30);

        expect(rig.custody.holds(WS).map((hold) => [hold.subject, hold.reason])).toEqual([
          [{ kind: 'asset', assetId: record.assetId }, reason],
        ]);
        const fetchesWhileHeld = rig.cloud.fetches.length;
        await passes(rig, 5);
        expect(rig.cloud.fetches).toHaveLength(fetchesWhileHeld);

        rig.cloud.fetchGate = null;
        const REPLACED = bytes(92, 100);
        await rig.cloud.overwriteInParts(record.assetId, REPLACED, PART);
        await passes(rig, 5);

        expect(rig.files()).toEqual(['clip.png']);
        expect(hex(rig.read('clip.png'))).toBe(hex(REPLACED));
        expect(rig.custody.holds(WS)).toEqual([]);
        expect(rig.surface.projected).toEqual([]);
        expect(rig.cloud.fetches).toHaveLength(fetchesWhileHeld + 1);
      },
    );

    test('a hold an earlier daemon stored without any byte identity lets the asset materialize once', async () => {
      useFakeClock();
      const rig = createRig();
      const DATA = bytes(93, 100);
      const record = await seedInParts(rig, 'clip.png', DATA);
      rig.custody.openHold(WS, {
        subject: { kind: 'asset', assetId: record.assetId },
        relPath: rel('clip.png'),
        reason: 'cloud-copy-damaged',
        fingerprint: { kind: 'record', sha256: null, path: rel('clip.png') },
        firstSeenMs: T - 1,
      });
      await rig.start();
      await rig.drain();
      await passes(rig, 5);

      expect(rig.files()).toEqual(['clip.png']);
      expect(hex(rig.read('clip.png'))).toBe(hex(DATA));
      expect(rig.custody.holds(WS)).toEqual([]);
      expect(rig.cloud.fetches).toHaveLength(1);
    });

    test('a damaged copy fetched after a stale replace keeps its hold while the listing shows that copy, and releases it once a teammate replaces the asset again', async () => {
      useFakeClock();
      const rig = createRig();
      const record = rig.seedSettled('clip.png', bytes(95, 100));
      const stale = rig.cloud.listing();
      const EDITED = bytes(96, 100);
      rig.write('clip.png', EDITED);
      await rig.cloud.overwriteInParts(record.assetId, bytes(97, 120), PART);
      rig.cloud.fetchGate = async () => ({
        kind: 'serve',
        bytes: bytes(98, 120),
        etag: record.etag,
      });

      rig.lane.touch([rel('clip.png')]);
      await rig.settle({ listing: () => stale, until: () => rig.custody.holds(WS).length === 1 });

      expect(rig.cloud.replaces).toEqual([{ assetId: record.assetId, outcome: 'stale' }]);
      const [opened] = rig.custody.holds(WS);
      expect([opened?.subject, opened?.reason]).toEqual([
        { kind: 'asset', assetId: record.assetId },
        'cloud-copy-damaged',
      ]);
      await passes(rig, 3);
      expect(rig.custody.holds(WS).map((hold) => [hold.reason, hold.firstSeenMs])).toEqual([
        ['cloud-copy-damaged', opened?.firstSeenMs],
      ]);

      rig.cloud.fetchGate = null;
      const REPLACED = bytes(99, 130);
      await rig.cloud.overwriteInParts(record.assetId, REPLACED, PART);
      await passes(rig, 5);

      expect(hex(rig.read('clip.png'))).toBe(hex(REPLACED));
      expect(rig.custody.holds(WS)).toEqual([]);
      expect(rig.surface.projected).toEqual([]);
    });
  });

  describe('a mint that supersedes a deleted record retires its settlement only when the mint commits', () => {
    test('a crash-parked mint capped by a full upload pool keeps its settlement, so the next tick mints under the origin name', async () => {
      useFakeClock();
      spanExporter.reset();
      const rig = createRig({ widths: { fetch: 8, upload: 1, path: 4 } });
      const A = bytes(60, 40);
      const B = bytes(61, 44);
      const x = rig.seedSettled('a.png', A);
      rig.write('b.png', B);
      const { promise: held, resolve: release } = Promise.withResolvers<void>();
      const started = Promise.withResolvers<void>();
      rig.cloud.createGate = async (name) => {
        if (name !== 'b.png') return;
        started.resolve();
        await held;
      };

      try {
        await rig.start();
        await elapse(STABILITY_MS);
        await rig.tick();
        await started.promise;
        const parked = parkingPath(rel('a.png'), x.assetId);
        await rig.schedule(async () => {
          renameSync(join(rig.folder, 'a.png'), join(rig.folder, parked));
          rig.cloud.remove(x.assetId);
          rig.lane.touch([rel('a.png'), parked]);
          const readEpoch = rig.lane.cloudEpoch;
          await rig.lane.tick(rig.cloud.listing(), readEpoch, rig.cloud.listedUploads());
        });
        await elapse(STABILITY_MS);
        await rig.tick();
        expect(
          cappedMints(),
          JSON.stringify({
            files: rig.files(),
            settlements: rig.custody.settlements(WS),
            operations: spanExporter
              .getFinishedSpans()
              .filter((span) => span.name === 'daemon.asset.op')
              .map((span) => span.attributes),
          }),
        ).toBeGreaterThan(0);

        expect(rig.custody.byAssetId(WS, x.assetId)?.relPath).toBe('a.png');
        expect(rig.cloud.uploads).toEqual([]);
      } finally {
        release();
      }
      await rig.settle();

      expect(rig.cloud.uploads.map((u) => [u.name, u.outcome]).sort()).toEqual([
        ['a.png', 'stored'],
        ['b.png', 'stored'],
      ]);
      expect(rig.files()).toEqual(['a.png', 'b.png']);
      expect(rig.cloud.pathsToSha()).toEqual({ 'a.png': sha256Bytes(A), 'b.png': sha256Bytes(B) });
      expect(rig.custody.byAssetId(WS, x.assetId)).toBe(null);
      expect(
        rig.custody
          .settlements(WS)
          .map((s) => [s.relPath, s.sha256])
          .sort(),
      ).toEqual([
        ['a.png', sha256Bytes(A)],
        ['b.png', sha256Bytes(B)],
      ]);
    });

    test.each([
      ['a transient refusal', (rig: Rig) => rig.cloud.refuse('a.png', { kind: 'transient' })],
      ['a thrown create', (rig: Rig) => rig.tap.failNext.set('createUpload', 1)],
    ])(
      'an edited file whose mint fails on %s keeps its settlement until a later mint commits',
      async (_label, fail) => {
        const rig = createRig({ backoffMs: [STABILITY_MS] });
        const A0 = bytes(62, 40);
        const A1 = bytes(63, 48);
        const x = rig.seedSettled('a.png', A0);
        rig.write('a.png', A1);
        rig.cloud.remove(x.assetId);
        fail(rig);
        let atRetry: { records: number; settled: string | undefined } | null = null;
        rig.tap.onHit = (op, count) => {
          if (op === 'createUpload' && count === 2) {
            atRetry = {
              records: rig.cloud.records.size,
              settled: rig.custody.byAssetId(WS, x.assetId)?.sha256,
            };
          }
        };

        await rig.start();
        await rig.settle();

        expect(atRetry).toEqual({ records: 0, settled: sha256Bytes(A0) });

        expect(rig.custody.byAssetId(WS, x.assetId)).toBe(null);
        expect(rig.cloud.pathsToSha()).toEqual({ 'a.png': sha256Bytes(A1) });
        expect(rig.custody.settlements(WS).map((s) => [s.assetId, s.relPath, s.sha256])).toEqual([
          [rig.cloud.byPath('a.png')?.assetId, 'a.png', sha256Bytes(A1)],
        ]);
      },
    );

    test('a crash between retiring the superseded settlement and settling the mint rolls both back', async () => {
      const rig = createRig();
      const A0 = bytes(64, 40);
      const A1 = bytes(65, 48);
      const x = rig.seedSettled('a.png', A0);
      const before = rig.custody.byAssetId(WS, x.assetId);
      rig.write('a.png', A1);
      rig.cloud.remove(x.assetId);
      const settle = vi.spyOn(rig.custody, 'settle').mockImplementationOnce(() => {
        throw new Error('injected crash between the forget and the settle');
      });
      let atRetry: { settleCalls: number; settlements: unknown } | null = null;
      rig.tap.onHit = (op, count) => {
        if (op === 'completeUpload' && count === 2) {
          atRetry = {
            settleCalls: settle.mock.calls.length,
            settlements: rig.custody.settlements(WS),
          };
        }
      };

      await rig.start();
      await rig.settle();

      expect(atRetry).toEqual({ settleCalls: 1, settlements: [before] });

      expect(rig.cloud.uploads.map((u) => [u.name, u.outcome])).toEqual([['a.png', 'stored']]);
      expect(rig.custody.uploads(WS)).toEqual([]);
      expect(rig.custody.settlements(WS).map((s) => [s.assetId, s.relPath, s.sha256])).toEqual([
        [rig.cloud.byPath('a.png')?.assetId, 'a.png', sha256Bytes(A1)],
      ]);
    });
  });
});

function trail(rig: Rig): string[] {
  return rig.events.flatMap((event) => {
    switch (event.kind) {
      case 'upload-status': {
        const { status } = event;
        const detail =
          status.kind === 'leg-paused'
            ? ` ${status.cause}`
            : status.kind === 'held'
              ? ` ${status.reason}`
              : '';
        return [`${event.relPath} ${status.kind}${detail}`];
      }
      case 'upload-created':
        return [`${event.relPath} created ${event.reservedPath}${event.deduped ? ' deduped' : ''}`];
      case 'upload-settled':
        return [`${event.relPath} settled ${event.finalPath}`];
      case 'renamed':
        return [`renamed ${event.from} ${event.to}`];
      default:
        return [];
    }
  });
}

describe('AssetLane on the upload lifecycle', () => {
  const PART = 32;
  const SMALL_LIMITS: UploadLimits = {
    maxSize: 1024 * 1024,
    singlePartMaxSize: 64,
    partSize: PART,
    maxConcurrentParts: 2,
  };

  function partsRig(overrides: Partial<AssetLaneConfig> = {}): Rig {
    const rig = createRig({ limits: SMALL_LIMITS, ...overrides });
    rig.cloud.limits = SMALL_LIMITS;
    return rig;
  }

  async function advance(rig: Rig, done: () => boolean): Promise<void> {
    for (let round = 0; round < 200; round++) {
      if (done()) return;
      await rig.tick();
      await elapse(STABILITY_MS);
    }
    throw new Error('the lane never reached the awaited state');
  }

  const partsSent = (rig: Rig): string[] =>
    rig.cloud.calls.filter((call) => call.startsWith('part ')).map((call) => call.slice(5));

  test('a local edit that recreates a cloud-deleted attachment explains its completed upload with a multipart digest once', async () => {
    useFakeClock();
    const rig = partsRig();
    const record = rig.seedSettled('photo.png', bytes(128, 40));
    const edited = bytes(129, 110);
    rig.write('photo.png', edited);
    rig.cloud.remove(record.assetId);

    await rig.start();
    await rig.settle();

    expect(rig.cloud.byPath('photo.png')?.etag).toMatch(/^"sha256-parts-/);
    expect(hex(rig.read('photo.png'))).toBe(hex(edited));
    expect(rig.cloud.pathsToSha()).toEqual({ 'photo.png': sha256Bytes(edited) });
    expect([...rig.cloud.records.keys()]).not.toContain(record.assetId);
    expect(rig.custody.byAssetId(WS, record.assetId)).toBeNull();
    expect(rig.custody.settlements(WS).map((row) => row.assetId)).toEqual([
      ...rig.cloud.records.keys(),
    ]);
    expect(rig.custody.uploads(WS)).toEqual([]);
    expect(rig.custody.holds(WS)).toEqual([]);
    expect(rig.notices).toEqual([
      { reason: 'asset-cloud-delete-reversed', relPath: 'photo.png', detail: null },
    ]);
  });

  test('a multipart cloud replacement matching a local edit settles without a conflict copy', async () => {
    useFakeClock();
    const rig = partsRig();
    const A = bytes(10, 40);
    const B = bytes(11, 110);
    const record = rig.seedSettled('photo.png', A);
    rig.write('photo.png', B);
    const localHints = rig.hintsOf('photo.png');
    await rig.cloud.overwriteInParts(record.assetId, B, PART);
    const shas = [0, 32, 64, 96].map((start) => sha256Bytes(B.subarray(start, start + PART)));
    const digest = await partsDigest(shas, PART);
    const expectedEtag = `"sha256-parts-${PART}-${digest.value}"`;
    expect(rig.cloud.listing()).toEqual([
      {
        assetId: record.assetId,
        path: 'photo.png',
        sha256: null,
        byteLength: B.byteLength,
        etag: expectedEtag,
      },
    ]);
    expect(rig.custody.settlements(WS).map((s) => [s.sha256, s.byteLength])).toEqual([
      [sha256Bytes(A), A.byteLength],
    ]);
    expect(rig.read('photo.png')).toEqual(B);

    const eventsBeforeReplace = rig.events.length;
    rig.lane.touch([rel('photo.png')]);
    await rig.settle({
      until: () => rig.custody.settlements(WS).some((s) => s.sha256 === sha256Bytes(B)),
    });

    expect(rig.cloud.replaces).toEqual([]);
    expect(rig.tap.count('createUpload')).toBe(0);
    expect(rig.tap.count('completeUpload')).toBe(0);
    expect(rig.events.slice(eventsBeforeReplace)).toContainEqual({
      kind: 'upload-settled',
      relPath: 'photo.png',
      finalPath: 'photo.png',
    });
    expect(rig.cloud.fetches).toEqual([{ assetId: record.assetId, sha256: null }]);
    expect(rig.read('photo.png')).toEqual(B);
    expect(rig.custody.settlements(WS).map((s) => [s.relPath, s.sha256, settledEtag(s)])).toEqual([
      ['photo.png', sha256Bytes(B), expectedEtag],
    ]);
    expect.soft(rig.files()).toEqual(['photo.png']);
    expect.soft(rig.notices).toEqual([]);
    expect.soft(rig.hintsOf('photo.png')).toEqual(localHints);
    const transfers = {
      fetches: rig.cloud.fetches.length,
      parts: rig.tap.count('sendPart'),
      uploads: rig.cloud.uploads.length,
    };

    await rig.settle();

    expect.soft(rig.cloud.pathsToSha()).toEqual({ 'photo.png': sha256Bytes(B) });
    expect
      .soft({
        fetches: rig.cloud.fetches.length,
        parts: rig.tap.count('sendPart'),
        uploads: rig.cloud.uploads.length,
      })
      .toEqual(transfers);
    expect(rig.custody.uploads(WS)).toEqual([]);
  });

  test('a file above the single-part ceiling uploads as numbered parts and custody keeps the parts ETag', async () => {
    useFakeClock();
    const rig = partsRig();
    const BIG = bytes(70, 100);
    rig.write('big.bin', BIG);

    await rig.start();
    await rig.settle();

    const shas = [0, 32, 64, 96].map((start) => sha256Bytes(BIG.subarray(start, start + PART)));
    const digest = await partsDigest(shas, PART);
    expect(partsSent(rig).sort()).toEqual(['upload-1 1', 'upload-1 2', 'upload-1 3', 'upload-1 4']);
    expect(rig.cloud.calls.filter((call) => call.startsWith('create'))).toEqual(['create big.bin']);
    expect(rig.custody.settlements(WS)).toEqual([
      {
        assetId: rig.cloud.byPath('big.bin')?.assetId,
        relPath: 'big.bin',
        relPathFold: 'big.bin',
        sha256: sha256Bytes(BIG),
        byteLength: 100,
        hints: rig.hintsOf('big.bin'),
        seq: 1,
        etag: `"sha256-parts-32-${digest.value}"`,
      },
    ]);
    expect(rig.custody.uploads(WS)).toEqual([]);
  });

  test('a collaborator’s same-size replace of a file stored in parts downloads the new bytes once and then rests', async () => {
    useFakeClock();
    const rig = partsRig();
    rig.write('big.bin', bytes(70, 100));
    await rig.start();
    await rig.settle();
    const assetId = rig.cloud.byPath('big.bin')?.assetId;
    if (assetId === undefined) throw new Error('big.bin never reached the cloud');
    const REPLACED = bytes(71, 100);

    await rig.cloud.overwriteInParts(assetId, REPLACED, PART);
    await rig.settle();

    expect(rig.read('big.bin')).toEqual(REPLACED);
    expect(rig.cloud.fetches).toEqual([{ assetId, sha256: null }]);
    expect(rig.lane.localCopy(rel('big.bin'))).toMatchObject({
      state: 'settled',
      sha256: sha256Bytes(REPLACED),
      etag: rig.cloud.byPath('big.bin')?.etag,
    });
    await rig.settle();
    expect(rig.cloud.fetches).toHaveLength(1);
  });

  test('a same-size multipart file without a recorded etag is verified once and then rests', async () => {
    useFakeClock();
    const rig = partsRig();
    const { assetId } = rig.seedSettled('big.bin', bytes(72, 100));
    const replacement = bytes(73, 100);
    await rig.cloud.overwriteInParts(assetId, replacement, PART);

    await rig.start();
    await rig.settle();

    expect(rig.cloud.fetches).toHaveLength(1);
    expect(rig.lane.localCopy(rel('big.bin'))).toMatchObject({
      etag: rig.cloud.byPath('big.bin')?.etag,
    });
    expect(rig.read('big.bin')).toEqual(replacement);
  });

  test('every create carries the idempotency key custody holds before the request goes out', async () => {
    useFakeClock();
    const rig = partsRig({ newIdempotencyKey: () => 'key-fixed-1' });
    rig.write('photo.png', bytes(71, 40));
    const heldAtCreate: string[] = [];
    rig.tap.onHit = (op) => {
      if (op === 'createUpload')
        heldAtCreate.push(...rig.custody.uploads(WS).map((row) => row.idempotencyKey));
    };

    await rig.start();
    await rig.settle();

    expect(heldAtCreate).toEqual(['key-fixed-1']);
    expect([...rig.cloud.sessions.values()].map((session) => session.key)).toEqual(['key-fixed-1']);
  });

  test('a create the cloud refuses for a reused idempotency key is retried under a new key and the upload completes', async () => {
    useFakeClock();
    let minted = 0;
    const rig = partsRig({ newIdempotencyKey: () => `key-${++minted}` });
    const PHOTO = bytes(74, 40);
    rig.write('photo.png', PHOTO);
    rig.cloud.refuse('photo.png', { kind: 'key-reused' });
    const heldAtCreate: string[] = [];
    rig.tap.onHit = (op) => {
      if (op === 'createUpload')
        heldAtCreate.push(...rig.custody.uploads(WS).map((row) => row.idempotencyKey));
    };

    await rig.start();
    await rig.settle();

    expect(rig.cloud.uploads.map((u) => [u.name, u.outcome])).toEqual([
      ['photo.png', 'key-reused'],
      ['photo.png', 'stored'],
    ]);
    expect(heldAtCreate).toHaveLength(2);
    const [refusedKey, retriedKey] = heldAtCreate;
    const acceptedKeys = [...rig.cloud.sessions.values()].map((session) => session.key);
    expect(acceptedKeys).toEqual([retriedKey]);
    expect(acceptedKeys).not.toContain(refusedKey);
    expect(hex(rig.cloud.byPath('photo.png')?.bytes ?? new Uint8Array())).toBe(hex(PHOTO));
  });

  test('a lane restarted mid-upload asks the cloud for its status and sends only the parts the cloud lacks', async () => {
    useFakeClock();
    const rig = partsRig();
    const BIG = bytes(72, 100);
    rig.write('big.bin', BIG);
    let blocked = 0;
    rig.cloud.partGate = (partNumber, signal) =>
      partNumber === 2
        ? new Promise<void>((_resolve, reject) => {
            blocked++;
            if (signal?.aborted) reject(signal.reason);
            signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
          })
        : Promise.resolve();

    await rig.start();
    await advance(rig, () => blocked > 0 && rig.cloud.calls.includes('part upload-1 4'));
    await rig.lane.stop();
    rig.cloud.partGate = null;
    const beforeRestart = rig.cloud.calls.length;

    rig.lane = rig.newLane();
    await rig.start();
    await rig.settle();

    expect(rig.cloud.calls.slice(beforeRestart)).toEqual([
      'status upload-1',
      'part upload-1 2',
      'complete upload-1',
    ]);
    expect(rig.cloud.calls.filter((call) => call.startsWith('create'))).toEqual(['create big.bin']);
    expect(hex(rig.cloud.byPath('big.bin')?.bytes ?? new Uint8Array())).toBe(hex(BIG));
    expect(rig.custody.settlements(WS).map((s) => [s.relPath, s.sha256])).toEqual([
      ['big.bin', sha256Bytes(BIG)],
    ]);
  });

  test('an upload the daemon left over the 24 h idle window is created again under the same name and takes its own entry over', async () => {
    useFakeClock();
    const rig = partsRig();
    const BIG = bytes(73, 100);
    rig.write('big.bin', BIG);
    rig.cloud.partGate = (_partNumber, signal) =>
      new Promise<void>((_resolve, reject) => {
        if (signal?.aborted) reject(signal.reason);
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      });

    await rig.start();
    await advance(rig, () => rig.cloud.calls.some((call) => call.startsWith('part')));
    expect(rig.cloud.listedUploads()).toEqual([{ path: 'big.bin', state: 'uploading' }]);
    await rig.lane.stop();
    rig.cloud.partGate = null;
    await elapse(25 * 60 * 60 * 1000);

    rig.lane = rig.newLane();
    await rig.start();
    await rig.settle();

    expect(rig.cloud.calls.filter((call) => !call.startsWith('part'))).toEqual([
      'create big.bin',
      'status upload-1',
      'create big.bin',
      'complete upload-2',
    ]);
    expect(rig.cloud.pathsToSha()).toEqual({ 'big.bin': sha256Bytes(BIG) });
    expect(rig.cloud.listedUploads()).toEqual([]);
    expect(rig.custody.uploads(WS)).toEqual([]);
  });

  test.each([
    ['failed', null, [['asset:big.bin', 'unsupported-file', 'big.bin']], []],
    ['abandoned', null, null, ['big.bin']],
    ['unknown', null, null, ['big.bin']],
    ['discarded', null, [['asset:big.bin', 'cloud-removed-by-member', 'big.bin']], []],
    ['discarded', 'uploader_discard', null, ['big.bin']],
    ['discarded', 'member_delete', [['asset:big.bin', 'cloud-removed-by-member', 'big.bin']], []],
    ['discarded', 'folder_delete', [['asset:big.bin', 'cloud-folder-deleted', 'big.bin']], []],
    ['discarded', 'upload_refused', null, ['big.bin']],
    [
      'discarded',
      'replace_target_gone',
      [['asset:big.bin', 'cloud-removed-by-member', 'big.bin']],
      [],
    ],
    ['discarded', 'folder_sync_release', null, ['big.bin']],
    ['discarded', 'skill_scope_lost', null, ['big.bin']],
  ] as const)(
    'an upload the cloud ended as %s (cause %s) gets that ending’s reaction',
    async (reason, discardCause, projected, cloudPaths) => {
      useFakeClock();
      const from = counterAdds.length;
      const rig = partsRig();
      const BIG = bytes(74, 100);
      rig.write('big.bin', BIG);
      rig.cloud.partGate = (_partNumber, signal) =>
        new Promise<void>((_resolve, reject) => {
          if (signal?.aborted) reject(signal.reason);
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
        });

      await rig.start();
      await advance(rig, () => rig.cloud.calls.some((call) => call.startsWith('part')));
      await rig.lane.stop();
      rig.cloud.partGate = null;
      rig.cloud.endAs('big.bin', reason, discardCause);

      rig.lane = rig.newLane();
      await rig.start();

      await rig.settle();

      expect(rig.surface.projected).toEqual(projected ?? []);
      expect(Object.keys(rig.cloud.pathsToSha())).toEqual(cloudPaths);
      expect(rig.custody.uploads(WS)).toEqual([]);
      expect(hex(rig.read('big.bin'))).toBe(hex(BIG));
      const heldReasons = (projected ?? []).map(([, holdReason]) => holdReason);
      expect(
        rig.events.flatMap((event) =>
          event.kind === 'upload-status' && event.status.kind === 'held'
            ? [`${event.relPath} ${event.status.reason}`]
            : [],
        ),
      ).toEqual(heldReasons.map((holdReason) => `big.bin ${holdReason}`));
      expect(
        counterAdds
          .slice(from)
          .filter((add) => add.name === 'ok.daemon.asset.refused_total')
          .map((add) => add.attrs.reason),
      ).toEqual(heldReasons);
    },
  );

  test.each([
    ['failed', null, 'unsupported-file'],
    ['discarded', 'member_delete', 'cloud-removed-by-member'],
    ['discarded', 'folder_delete', 'cloud-folder-deleted'],
    ['discarded', 'replace_target_gone', 'cloud-removed-by-member'],
  ] as const)(
    'a staged upload the cloud ended as %s (cause %s) keeps the staged copy on disk, held as %s, and uploads nothing again',
    async (reason, discardCause, holdReason) => {
      useFakeClock();
      const rig = partsRig({ mode: 'upload-only' });
      const BIG = bytes(74, 100);
      rig.write('big.bin', BIG);
      rig.cloud.partGate = (_partNumber, signal) =>
        new Promise<void>((_resolve, reject) => {
          if (signal?.aborted) reject(signal.reason);
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
        });

      await rig.start();
      await advance(rig, () => rig.cloud.calls.some((call) => call.startsWith('part')));
      await rig.lane.stop();
      rig.cloud.partGate = null;
      rig.cloud.endAs('big.bin', reason, discardCause);
      const creates = rig.cloud.calls.filter((call) => call.startsWith('create')).length;

      rig.lane = rig.newLane();
      await rig.start();
      await rig.settle();

      expect(rig.files()).toEqual(['big.bin']);
      expect(hex(rig.read('big.bin'))).toBe(hex(BIG));
      expect(rig.custody.holds(WS).map((hold) => [hold.reason, hold.relPath])).toEqual([
        [holdReason, 'big.bin'],
      ]);
      expect(rig.custody.uploads(WS)).toEqual([]);
      expect(rig.custody.drainMarks(WS)).toEqual([]);
      expect(rig.cloud.calls.filter((call) => call.startsWith('create'))).toHaveLength(creates);
      expect(rig.cloud.pathsToSha()).toEqual({});
    },
  );

  test.each(['upload_refused', 'folder_sync_release'] as const)(
    'a staged upload the cloud discarded as %s, not by its uploader, is uploaded again and its staged copy is not deleted unsent',
    async (discardCause) => {
      useFakeClock();
      const rig = partsRig({ mode: 'upload-only' });
      const BIG = bytes(74, 100);
      rig.write('big.bin', BIG);
      rig.cloud.partGate = (_partNumber, signal) =>
        new Promise<void>((_resolve, reject) => {
          if (signal?.aborted) reject(signal.reason);
          signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
        });

      await rig.start();
      await advance(rig, () => rig.cloud.calls.some((call) => call.startsWith('part')));
      await rig.lane.stop();
      rig.cloud.partGate = null;
      rig.cloud.endAs('big.bin', 'discarded', discardCause);
      const creates = rig.cloud.calls.filter((call) => call.startsWith('create')).length;

      rig.lane = rig.newLane();
      await rig.start();
      await rig.settle();

      expect(rig.cloud.calls.filter((call) => call.startsWith('create'))).toHaveLength(creates + 1);
      expect(rig.cloud.pathsToSha()).toEqual({ 'big.bin': sha256Bytes(BIG) });
      expect(rig.custody.holds(WS)).toEqual([]);
      expect(rig.custody.uploads(WS)).toEqual([]);
    },
  );

  test('a part answered after a teammate deleted its folder holds the file as failed and creates nothing new', async () => {
    useFakeClock();
    const rig = partsRig();
    const BIG = bytes(79, 100);
    mkdirSync(join(rig.folder, 'drop'));
    rig.write('drop/big.bin', BIG);
    let release = (): void => {};
    let blocked = false;
    rig.cloud.partGate = (partNumber) => {
      if (partNumber !== 2 || blocked) return Promise.resolve();
      blocked = true;
      const { promise, resolve } = Promise.withResolvers<void>();
      release = resolve;
      return promise;
    };

    await rig.start();
    await advance(rig, () => blocked);
    rig.cloud.deleteFolder('drop');
    release();
    await rig.settle();

    expect(rig.surface.projected).toEqual([
      ['asset:drop/big.bin', 'cloud-folder-deleted', 'drop/big.bin'],
    ]);
    expect(rig.cloud.calls.filter((call) => call.startsWith('create'))).toEqual(['create big.bin']);
    expect(rig.cloud.listedUploads()).toEqual([]);
    expect(rig.custody.uploads(WS)).toEqual([]);
    expect(hex(rig.read('drop/big.bin'))).toBe(hex(BIG));
  });

  test('a complete answered after a teammate deleted its folder holds the file as failed and creates nothing new', async () => {
    useFakeClock();
    const rig = partsRig();
    const BIG = bytes(80, 100);
    mkdirSync(join(rig.folder, 'drop'));
    rig.write('drop/big.bin', BIG);
    let release = (): void => {};
    let blocked = false;
    rig.cloud.completeGate = () => {
      if (blocked) return Promise.resolve();
      blocked = true;
      const { promise, resolve } = Promise.withResolvers<void>();
      release = resolve;
      return promise;
    };

    await rig.start();
    await advance(rig, () => blocked);
    rig.cloud.deleteFolder('drop');
    release();
    await rig.settle();

    expect(rig.cloud.calls.filter((call) => !call.startsWith('part'))).toEqual([
      'create big.bin',
      'complete upload-1',
    ]);
    expect(rig.surface.projected).toEqual([
      ['asset:drop/big.bin', 'cloud-folder-deleted', 'drop/big.bin'],
    ]);
    expect(
      rig.events.flatMap((event) =>
        event.kind === 'upload-status' && event.status.kind === 'held'
          ? [`${event.relPath} ${event.status.reason}`]
          : [],
      ),
    ).toEqual(['drop/big.bin cloud-folder-deleted']);
    expect(rig.cloud.listedUploads()).toEqual([]);
    expect(rig.custody.uploads(WS)).toEqual([]);
    expect(hex(rig.read('drop/big.bin'))).toBe(hex(BIG));
  });

  test('an unverified create stays paused when the connection drops', async () => {
    useFakeClock();
    const rig = createRig();
    rig.write('photo.png', bytes(81, 100));
    rig.cloud.createUpload = async () => ({ kind: 'unverified' });

    await rig.start();
    await rig.settle();
    await rig.schedule(() => rig.lane.tick(null));

    expect(trail(rig)).toEqual(['photo.png settling', 'photo.png leg-paused unverified']);
    expect(rig.custody.uploads(WS)).toHaveLength(1);
  });

  test.each(['online', 'offline'] as const)(
    'an unverified upload leaves and returns with its file while %s',
    async (connection) => {
      useFakeClock();
      const rig = partsRig();
      const name = rel('photo.png');
      const local = join(rig.folder, name);
      const outside = join(dirname(rig.custodyPath), name);
      rig.write(name, bytes(81, 100));
      rig.cloud.completeUpload = async () => ({ kind: 'unverified' });
      await rig.start();
      await rig.settle();
      expect(trail(rig).at(-1)).toBe('photo.png leg-paused unverified');
      const scan = () => {
        rig.lane.touch([name]);
        return connection === 'offline' ? rig.schedule(() => rig.lane.tick(null)) : rig.tick();
      };

      renameSync(local, outside);
      await scan();
      expect(trail(rig).at(-1)).toBe('photo.png gone');
      renameSync(outside, local);
      await scan();
      expect(trail(rig).at(-1)).toBe('photo.png leg-paused unverified');
      expect(rig.tap.count('completeUpload')).toBe(1);
    },
  );

  test('an unverified completion keeps the staged file without syncing or resending it', async () => {
    useFakeClock();
    let admitted = true;
    const rig = partsRig({ mode: 'upload-only', assetAdmission: () => testAdmission(admitted) });
    const content = bytes(82, 100);
    rig.write('big.bin', content);
    rig.cloud.completeUpload = async () => ({ kind: 'unverified' });

    await rig.start();
    await rig.settle();
    await elapse(10 * 60_000);
    await rig.settle();

    expect(trail(rig).at(-1)).toBe('big.bin leg-paused unverified');
    expect(rig.tap.count('completeUpload')).toBe(1);
    expect(rig.tap.count('createUpload')).toBe(1);
    expect(rig.custody.settlements(WS)).toEqual([]);
    expect(rig.custody.uploads(WS)).toMatchObject([{ relPath: 'big.bin' }]);
    expect(rig.read('big.bin')).toEqual(content);

    await rig.lane.stop();
    rig.cloud.uploadStatus = async () => ({ kind: 'unverified' });
    const edited = bytes(83, 101);
    rig.write('big.bin', edited);
    rig.lane = rig.newLane();
    const beforeRestart = trail(rig).length;
    await rig.start();
    await rig.settle();
    expect(trail(rig).slice(beforeRestart).at(-1)).toBe('big.bin leg-paused unverified');
    expect(rig.tap.count('uploadStatus')).toBe(1);
    expect(rig.tap.count('endUpload')).toBe(0);
    expect(rig.tap.count('createUpload')).toBe(1);
    expect(rig.custody.uploads(WS)).toHaveLength(1);

    admitted = false;
    await rig.settle();
    expect(rig.custody.uploads(WS)).toEqual([]);
    expect(rig.read('big.bin')).toEqual(edited);
  });

  test('a complete Cloud answers after a teammate trashed the finished file holds it as removed from the cloud, keeps it on disk and neither completes nor uploads it again', async () => {
    useFakeClock();
    const rig = partsRig();
    const BIG = bytes(82, 100);
    rig.write('big.bin', BIG);
    const fakeComplete = rig.cloud.completeUpload.bind(rig.cloud);
    rig.cloud.completeUpload = async (uploadId, options) => {
      const landed = await fakeComplete(uploadId, options);
      if (landed.kind !== 'completed') return landed;
      rig.cloud.remove(landed.assetId);
      const trashedCompletion = {
        id: uploadId,
        brainId: 'p1',
        status: 'complete',
        reason: null,
        path: landed.path,
        name: 'big.bin',
        size: 3 * 8 * 1024 * 1024,
        mode: 'parts',
        partSize: 8 * 1024 * 1024,
        partCount: 3,
        maxConcurrentParts: 1,
        partsReceived: [],
        expiresAt: '2026-09-23T21:00:00.000Z',
        requestId: null,
        createdBy: { id: 'usr-1', name: 'Ada', image: null, email: '' },
        createdAt: '2026-09-22T21:00:00.000Z',
        result: {
          kind: 'asset',
          asset: null,
          digest: landed.digest,
          storedEtag: landed.etag,
          deduped: false,
          storedAssetReason: null,
        },
      };
      const wire = createAssetHttp(
        'http://cloud.test/projects/p1',
        async () => Response.json(trashedCompletion),
        SILENT,
        { channel: 'desktop_daemon' },
      );
      return wire.completeUpload(uploadId);
    };

    await rig.start();
    await rig.settle();
    await elapse(10 * 60_000);
    await rig.settle();

    expect(rig.cloud.calls.filter((call) => !call.startsWith('part'))).toEqual([
      'create big.bin',
      'complete upload-1',
    ]);
    expect(rig.surface.projected).toEqual([
      ['asset:big.bin', 'cloud-removed-by-member', 'big.bin'],
    ]);
    expect(rig.cloud.pathsToSha()).toEqual({});
    expect(rig.custody.uploads(WS)).toEqual([]);
    expect(hex(rig.read('big.bin'))).toBe(hex(BIG));
  });

  test('a discard reported without a cause after the uploader removed that file forgets the upload instead of failing the file', async () => {
    useFakeClock();
    const from = counterAdds.length;
    const rig = partsRig();
    const BIG = bytes(81, 100);
    rig.write('big.bin', BIG);
    let release = (): void => {};
    let blocked = false;
    rig.cloud.completeGate = () => {
      if (blocked) return Promise.resolve();
      blocked = true;
      const { promise, resolve } = Promise.withResolvers<void>();
      release = resolve;
      return promise;
    };

    await rig.start();
    await advance(rig, () => blocked);
    rig.cloud.endAs('big.bin', 'discarded');
    rmSync(join(rig.folder, 'big.bin'));
    rig.lane.removeLinks(rel('big.bin'), sha256Bytes(BIG));
    release();
    await rig.settle();

    expect(rig.cloud.calls.filter((call) => !call.startsWith('part'))).toEqual([
      'create big.bin',
      'complete upload-1',
    ]);
    expect(
      rig.events.flatMap((event) =>
        event.kind === 'upload-status' && event.status.kind === 'held' ? [event.relPath] : [],
      ),
    ).toEqual([]);
    expect(
      counterAdds.slice(from).filter((add) => add.name === 'ok.daemon.asset.failure_notices_total'),
    ).toEqual([]);
    expect(rig.surface.projected).toEqual([]);
    expect(rig.custody.uploads(WS)).toEqual([]);
    expect(existsSync(join(rig.folder, 'big.bin'))).toBe(false);
  });

  test('a discard reported without a cause for a file the uploader did not remove holds it as removed by a teammate and uploads nothing new', async () => {
    useFakeClock();
    const rig = partsRig();
    const BIG = bytes(82, 100);
    rig.write('big.bin', BIG);
    let release = (): void => {};
    let blocked = false;
    rig.cloud.completeGate = () => {
      if (blocked) return Promise.resolve();
      blocked = true;
      const { promise, resolve } = Promise.withResolvers<void>();
      release = resolve;
      return promise;
    };

    await rig.start();
    await advance(rig, () => blocked);
    rig.cloud.endAs('big.bin', 'discarded');
    rig.lane.removeLinks(rel('other.bin'), sha256Bytes(BIG));
    release();
    await rig.settle();

    expect(rig.cloud.calls.filter((call) => !call.startsWith('part'))).toEqual([
      'create big.bin',
      'complete upload-1',
    ]);
    expect(rig.surface.projected).toEqual([
      ['asset:big.bin', 'cloud-removed-by-member', 'big.bin'],
    ]);
    expect(rig.custody.uploads(WS)).toEqual([]);
    expect(hex(rig.read('big.bin'))).toBe(hex(BIG));
  });

  test('a file edited mid-upload discards that upload and uploads the current bytes', async () => {
    useFakeClock();
    const rig = partsRig();
    const FIRST = bytes(75, 100);
    const SECOND = bytes(76, 90);
    rig.write('big.bin', FIRST);
    let release = (): void => {};
    let blocked = false;
    rig.cloud.partGate = (partNumber) => {
      if (partNumber !== 2 || blocked) return Promise.resolve();
      blocked = true;
      const { promise, resolve } = Promise.withResolvers<void>();
      release = resolve;
      return promise;
    };

    await rig.start();
    await advance(rig, () => blocked);
    rig.write('big.bin', SECOND);
    rig.lane.touch([rel('big.bin')]);
    release();
    await rig.settle({
      until: () => rig.custody.settlements(WS).some((s) => s.sha256 === sha256Bytes(SECOND)),
    });

    expect(rig.cloud.calls.filter((call) => !call.startsWith('part'))).toEqual([
      'create big.bin',
      'end upload-1',
      'create big.bin',
      'complete upload-2',
    ]);
    expect(rig.cloud.pathsToSha()).toEqual({ 'big.bin': sha256Bytes(SECOND) });
    expect(rig.custody.settlements(WS).map((s) => [s.relPath, s.sha256])).toEqual([
      ['big.bin', sha256Bytes(SECOND)],
    ]);
  });

  test('a file removed mid-upload ends that upload with discard and uploads nothing in its place', async () => {
    useFakeClock();
    const rig = partsRig();
    rig.write('big.bin', bytes(78, 100));
    let release = (): void => {};
    let blocked = false;
    rig.cloud.partGate = (partNumber) => {
      if (partNumber !== 2 || blocked) return Promise.resolve();
      blocked = true;
      const { promise, resolve } = Promise.withResolvers<void>();
      release = resolve;
      return promise;
    };

    await rig.start();
    await advance(rig, () => blocked);
    rmSync(join(rig.folder, 'big.bin'));
    rig.lane.touch([rel('big.bin')]);
    release();
    await rig.settle();

    expect(rig.cloud.calls.filter((call) => !call.startsWith('part'))).toEqual([
      'create big.bin',
      'end upload-1',
    ]);
    expect(rig.cloud.pathsToSha()).toEqual({});
    expect(rig.custody.uploads(WS)).toEqual([]);
    expect(rig.files()).toEqual([]);
  });

  test('a cloud digest that differs from the digest of the parts sent is reported and retried as a replace of the same bytes', async () => {
    useFakeClock();
    const rig = partsRig();
    const BIG = bytes(77, 100);
    rig.write('big.bin', BIG);
    rig.cloud.corruptNextDigest = true;
    counterAdds.length = 0;

    await rig.start();
    await rig.settle();

    const shas = [0, 32, 64, 96].map((start) => sha256Bytes(BIG.subarray(start, start + PART)));
    const digest = await partsDigest(shas, PART);
    expect(rig.cloud.replaces.map((replace) => replace.outcome)).toEqual(['replaced']);
    expect(
      counterAdds
        .filter((add) => add.name === 'ok.daemon.asset.upload_digest_mismatch_total')
        .map((add) => add.value),
    ).toEqual([1]);
    expect(rig.custody.settlements(WS).map((s) => [s.relPath, s.etag])).toEqual([
      ['big.bin', `"sha256-parts-32-${digest.value}"`],
    ]);
  });

  test('a digest mismatch on a staged upload the cloud stored under a suffixed name is retried as a replace of that record', async () => {
    useFakeClock();
    const rig = partsRig({ mode: 'upload-only' });
    const BIG = bytes(78, 100);
    const other = rig.cloud.seed('big.bin', bytes(79, 100));
    rig.write('big.bin', BIG);
    rig.cloud.corruptNextDigest = true;
    counterAdds.length = 0;

    await rig.start();
    await rig.settle({
      listing: () => rig.cloud.listing().filter((record) => record.assetId !== other.assetId),
    });

    const shas = [0, 32, 64, 96].map((start) => sha256Bytes(BIG.subarray(start, start + PART)));
    const digest = await partsDigest(shas, PART);
    expect(rig.cloud.replaces.map((replace) => replace.outcome)).toEqual(['replaced']);
    expect(rig.cloud.byPath('big-1.bin')?.etag).toBe(`"sha256-parts-32-${digest.value}"`);
    expect(rig.cloud.byPath('big.bin')?.assetId).toBe(other.assetId);
    expect(rig.custody.holds(WS)).toEqual([]);
  });

  test('a digest mismatch on a replace whose cloud record moved during the upload is still retried', async () => {
    useFakeClock();
    const rig = partsRig();
    const FIRST = bytes(80, 100);
    const SECOND = bytes(81, 100);
    const record = rig.seedSettled('big.bin', FIRST);
    await rig.start();
    await rig.settle();
    rig.cloud.uploadGate = async () => {
      rig.cloud.renameRecord(record.assetId, 'moved.bin');
      rig.cloud.uploadGate = null;
    };
    rig.cloud.corruptNextDigest = true;
    rig.write('big.bin', SECOND);
    rig.lane.touch([rel('big.bin')]);

    await rig.settle();

    const shas = [0, 32, 64, 96].map((start) => sha256Bytes(SECOND.subarray(start, start + PART)));
    const digest = await partsDigest(shas, PART);
    expect(rig.cloud.replaces.map((replace) => replace.outcome)).toEqual(['replaced', 'replaced']);
    expect(rig.cloud.byPath('moved.bin')?.etag).toBe(`"sha256-parts-32-${digest.value}"`);
    expect(rig.custody.holds(WS)).toEqual([]);
  });

  test('a damaged-copy retry that finds the attachment deleted in the cloud lets the deletion reach the folder', async () => {
    useFakeClock();
    const rig = partsRig();
    rig.write('big.bin', bytes(84, 100));
    rig.cloud.corruptNextDigest = true;
    let creates = 0;
    rig.cloud.createGate = async () => {
      creates += 1;
      if (creates < 2) return;
      rig.cloud.createGate = null;
      const damaged = rig.cloud.byPath('big.bin');
      if (damaged === null) throw new Error('the damaged copy is not in the cloud');
      rig.cloud.remove(damaged.assetId);
    };

    await rig.start();
    await rig.settle();

    expect(rig.cloud.replaces.map((replace) => replace.outcome)).toEqual(['record-gone']);
    expect(rig.cloud.pathsToSha()).toEqual({});
    expect(rig.files()).toEqual([]);
    expect(rig.custody.settlements(WS)).toEqual([]);
    expect(rig.custody.uploads(WS)).toEqual([]);
    expect(rig.custody.holds(WS)).toEqual([]);
  });

  test('in upload-only mode, a damaged-copy retry that finds the attachment deleted in the cloud uploads the local bytes again', async () => {
    useFakeClock();
    const rig = partsRig({ mode: 'upload-only' });
    const BIG = bytes(84, 100);
    rig.write('big.bin', BIG);
    rig.cloud.corruptNextDigest = true;
    let creates = 0;
    rig.cloud.createGate = async () => {
      creates += 1;
      if (creates < 2) return;
      rig.cloud.createGate = null;
      const damaged = rig.cloud.byPath('big.bin');
      if (damaged === null) throw new Error('the damaged copy is not in the cloud');
      rig.cloud.remove(damaged.assetId);
    };

    await rig.start();
    await rig.settle();

    expect(rig.cloud.replaces.map((replace) => replace.outcome)).toEqual(['record-gone']);
    expect(rig.cloud.pathsToSha()).toEqual({ 'big.bin': sha256Bytes(BIG) });
    expect(rig.custody.uploads(WS)).toEqual([]);
    expect(rig.custody.holds(WS)).toEqual([]);
  });

  test('a suffixed staged upload whose cloud copy stays damaged after the retry opens one damaged-copy hold', async () => {
    useFakeClock();
    const rig = partsRig({ mode: 'upload-only' });
    const other = rig.cloud.seed('big.bin', bytes(83, 100));
    rig.write('big.bin', bytes(82, 100));
    rig.cloud.corruptNextDigest = true;
    rig.cloud.uploadGate = async () => {
      rig.cloud.corruptNextDigest = true;
    };
    counterAdds.length = 0;

    await rig.start();
    await rig.settle({
      listing: () => rig.cloud.listing().filter((record) => record.assetId !== other.assetId),
    });

    expect(rig.cloud.replaces.map((replace) => replace.outcome)).toEqual(['replaced']);
    expect(rig.custody.holds(WS).map((hold) => [hold.reason, hold.relPath])).toEqual([
      ['cloud-copy-damaged', 'big-1.bin'],
    ]);
    const [held] = rig.custody.holds(WS);
    expect(
      held === undefined ? null : rig.lane.heldFactsOf(assetStuckSubject(held.subject)),
    ).toEqual({ failedCheck: 'upload-digest-mismatch' });
    expect(
      counterAdds
        .filter((add) => add.name === 'ok.daemon.asset.upload_digest_mismatch_total')
        .map((add) => add.value),
    ).toEqual([1, 1]);
  });

  test.each([
    { mode: 'two-way', files: 2, fetches: 1 },
    { mode: 'upload-only', files: 1, fetches: 0 },
  ] as const)(
    'in $mode mode, a damaged-copy retry that a teammate replaced first ends with $files local files and $fetches cloud fetches',
    async ({ mode, files, fetches }) => {
      useFakeClock();
      const rig = partsRig({ mode });
      const BIG = bytes(84, 100);
      rig.write('big.bin', BIG);
      rig.cloud.corruptNextDigest = true;
      let completes = 0;
      rig.cloud.uploadGate = async () => {
        completes += 1;
        const stored = rig.cloud.byPath('big.bin');
        if (completes === 2 && stored !== null) rig.cloud.overwrite(stored.assetId, bytes(85, 100));
      };

      await rig.start();
      await rig.settle({ until: () => rig.files().length === files && completes === 2 });

      expect(rig.cloud.replaces.map((replace) => replace.outcome)).toEqual(['stale']);
      expect(rig.cloud.fetches).toHaveLength(fetches);
      expect(rig.files()).toHaveLength(files);
      expect(rig.files()).toContain('big.bin');
      expect(rig.custody.uploads(WS)).toEqual([]);
      if (mode === 'upload-only') expect(hex(rig.read('big.bin'))).toBe(hex(BIG));
    },
  );

  test('a file larger than the per-tick upload budget still progresses, and a small file waiting beside it is not queued behind its parts', async () => {
    useFakeClock();
    const rig = partsRig({
      budget: {
        downloads: { count: 32, bytes: 1024 * 1024 },
        uploads: { count: 8, bytes: 40 },
        digests: { count: 64, bytes: 1024 * 1024 },
      },
      widths: { fetch: 8, upload: 1, path: 4 },
    });
    rig.write('big.bin', bytes(78, 200));
    rig.write('small.png', bytes(79, 20));

    await rig.start();
    await rig.settle();

    const stored = rig.cloud.uploads.filter((upload) => upload.outcome === 'stored');
    expect(stored.map((upload) => upload.name)).toEqual(['small.png', 'big.bin']);
    expect(partsSent(rig).filter((call) => call.startsWith('upload-1'))).toHaveLength(7);
  });

  describe('against a Worker that does not serve the /v1 uploads family', () => {
    const controlCalls = (rig: Rig, from: number): string[] =>
      rig.cloud.calls.slice(from).filter((call) => !call.startsWith('part '));

    async function ticksFor(rig: Rig, ms: number): Promise<void> {
      for (let waited = 0; waited < ms; waited += 100) {
        await elapse(100);
        await rig.tick();
        await rig.drain();
      }
    }

    async function firstCreate(rig: Rig): Promise<void> {
      await rig.start();
      await elapse(STABILITY_MS);
      await rig.tick();
      await rig.drain();
    }

    test('a status it does not serve pauses the upload as cloud-outdated and backs the path off, and the upload resumes once the family is served', async () => {
      useFakeClock();
      const rig = partsRig();
      const BIG = bytes(110, 100);
      rig.write('big.bin', BIG);
      let blocked = 0;
      rig.cloud.partGate = (partNumber, signal) =>
        partNumber === 2
          ? new Promise<void>((_resolve, reject) => {
              blocked++;
              if (signal?.aborted) reject(signal.reason);
              signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
            })
          : Promise.resolve();
      await rig.start();
      await advance(rig, () => blocked > 0 && rig.cloud.calls.includes('part upload-1 4'));
      await rig.lane.stop();
      rig.cloud.partGate = null;
      rig.cloud.unservedUploads = new Set(['status']);
      const callsBefore = rig.cloud.calls.length;
      const reportedBefore = trail(rig).length;

      rig.lane = rig.newLane();
      await rig.start();
      await rig.drain();
      await ticksFor(rig, 1_500);

      expect(controlCalls(rig, callsBefore)).toEqual(['status upload-1']);
      expect(trail(rig).slice(reportedBefore)).toEqual(['big.bin leg-paused cloud-outdated']);

      rig.cloud.unservedUploads = new Set();
      await elapse(1_000);
      await rig.settle();

      expect(rig.cloud.calls.slice(callsBefore)).toEqual([
        'status upload-1',
        'status upload-1',
        'part upload-1 2',
        'complete upload-1',
      ]);
      expect(trail(rig).at(-1)).toBe('big.bin settled big.bin');
      expect(hex(rig.cloud.byPath('big.bin')?.bytes ?? new Uint8Array())).toBe(hex(BIG));
    });

    test('a discard it does not serve pauses the file as cloud-outdated and backs off, and the current bytes upload once the family is served', async () => {
      useFakeClock();
      const rig = partsRig();
      const FIRST = bytes(111, 100);
      const SECOND = bytes(112, 90);
      rig.write('big.bin', FIRST);
      let release = (): void => {};
      let blocked = false;
      rig.cloud.partGate = (partNumber) => {
        if (partNumber !== 2 || blocked) return Promise.resolve();
        blocked = true;
        const { promise, resolve } = Promise.withResolvers<void>();
        release = resolve;
        return promise;
      };
      await rig.start();
      await advance(rig, () => blocked);
      rig.cloud.unservedUploads = new Set(['end']);
      rig.write('big.bin', SECOND);
      rig.lane.touch([rel('big.bin')]);
      const reportedBefore = trail(rig).length;
      release();
      await advance(rig, () => rig.cloud.calls.includes('end upload-1'));
      await rig.drain();
      const callsAtEnd = rig.cloud.calls.indexOf('end upload-1');

      await ticksFor(rig, 1_500);

      expect(controlCalls(rig, callsAtEnd)).toEqual(['end upload-1']);
      expect(trail(rig).slice(reportedBefore)).toEqual([
        'big.bin settling',
        'big.bin leg-paused cloud-outdated',
      ]);

      rig.cloud.unservedUploads = new Set();
      await advance(rig, () => rig.cloud.calls.includes('complete upload-2'));
      await rig.settle();

      expect(controlCalls(rig, callsAtEnd)).toEqual([
        'end upload-1',
        'end upload-1',
        'create big.bin',
        'complete upload-2',
      ]);
      expect(rig.cloud.pathsToSha()).toEqual({ 'big.bin': sha256Bytes(SECOND) });
      expect(trail(rig).at(-1)).toBe('big.bin settled big.bin');
    });

    test('a create it does not serve closes the leg, so a file that arrives during the pause reports cloud-outdated too', async () => {
      useFakeClock();
      const rig = createRig();
      rig.write('photo.png', bytes(113, 100));
      rig.cloud.unservedUploads = new Set(['create']);

      await firstCreate(rig);
      rig.write('later.png', bytes(114, 100));
      rig.lane.touch([rel('later.png')]);
      for (let round = 0; round < 4; round++) {
        await elapse(STABILITY_MS);
        await rig.tick();
        await rig.drain();
      }

      expect(rig.cloud.calls).toEqual(['create photo.png']);
      expect(trail(rig)).toEqual([
        'photo.png settling',
        'photo.png leg-paused cloud-outdated',
        'later.png settling',
        'later.png leg-paused cloud-outdated',
      ]);

      rig.cloud.unservedUploads = new Set();
      await elapse(2_000);
      await rig.settle();

      expect(
        rig.custody
          .settlements(WS)
          .map((s) => s.relPath)
          .sort(),
      ).toEqual(['later.png', 'photo.png']);
    });

    test('the leg re-probes along the ladder, and the first upload that lands reopens it and resets the rung', async () => {
      useFakeClock();
      const rig = createRig();
      rig.write('photo.png', bytes(115, 100));
      rig.cloud.unservedUploads = new Set(['create']);

      await firstCreate(rig);
      const t0 = rig.cloud.uploads[0]?.at ?? Number.NaN;
      await ticksFor(rig, 1_000);
      expect(rig.cloud.uploads.map((u) => [u.at - t0, u.outcome])).toEqual([[0, 'unserved']]);

      await elapse(1_000);
      await rig.tick();
      await rig.drain();
      await elapse(5_000);
      await rig.tick();
      await rig.drain();
      expect(rig.cloud.uploads.map((u) => [u.at - t0, u.outcome])).toEqual([
        [0, 'unserved'],
        [2_000, 'unserved'],
      ]);

      rig.cloud.unservedUploads = new Set();
      await elapse(5_000);
      await rig.settle();
      expect(rig.cloud.uploads.map((u) => [u.at - t0, u.outcome])).toEqual([
        [0, 'unserved'],
        [2_000, 'unserved'],
        [12_000, 'stored'],
      ]);
      expect(trail(rig)).toContain('photo.png leg-paused cloud-outdated');
      expect(trail(rig).at(-1)).toBe('photo.png settled photo.png');
      const settledAt = trail(rig).length;

      rig.cloud.unservedUploads = new Set(['create']);
      rig.write('banner.png', bytes(116, 90));
      rig.lane.touch([rel('banner.png')]);
      await rig.settle({ until: () => rig.cloud.uploads.length === 4 });
      const t1 = rig.cloud.uploads[3]?.at ?? Number.NaN;
      rig.cloud.unservedUploads = new Set();
      await ticksFor(rig, 1_900);
      expect(rig.cloud.uploads.slice(3).map((u) => [u.at - t1, u.outcome])).toEqual([
        [0, 'unserved'],
      ]);

      await ticksFor(rig, 200);
      await rig.settle();
      expect(rig.cloud.uploads.slice(3).map((u) => [u.at - t1, u.outcome])).toEqual([
        [0, 'unserved'],
        [2_000, 'stored'],
      ]);
      expect(trail(rig).slice(settledAt)).toContain('banner.png leg-paused cloud-outdated');
      expect(trail(rig).at(-1)).toBe('banner.png settled banner.png');
    });

    test('a file it paused after its create is not reported again once settled, when another file closes the leg', async () => {
      useFakeClock();
      const rig = createRig();
      rig.write('photo.png', bytes(117, 100));
      rig.cloud.unservedUploads = new Set(['complete']);

      await firstCreate(rig);
      await ticksFor(rig, 500);
      expect(trail(rig)).toEqual([
        'photo.png settling',
        'photo.png created photo.png',
        'photo.png leg-paused cloud-outdated',
      ]);

      rig.cloud.unservedUploads = new Set();
      await elapse(2_000);
      await rig.settle();
      expect(trail(rig).at(-1)).toBe('photo.png settled photo.png');
      const settledAt = trail(rig).length;

      rig.cloud.unservedUploads = new Set(['create']);
      rig.write('banner.png', bytes(118, 90));
      rig.lane.touch([rel('banner.png')]);
      await rig.settle({ until: () => rig.cloud.calls.includes('create banner.png') });
      await ticksFor(rig, 500);

      expect(trail(rig).slice(settledAt)).toEqual([
        'banner.png settling',
        'banner.png leg-paused cloud-outdated',
      ]);
    });
  });
});

describe('AssetLane on server-advertised upload limits', () => {
  const MIB = 1024 * 1024;
  const RAISED: UploadLimits = {
    maxSize: 24 * MIB,
    singlePartMaxSize: 5 * MIB,
    partSize: 5 * MIB,
    maxConcurrentParts: 2,
  };
  const BETWEEN_CAPS = 21 * MIB;

  function statuses(rig: Rig, relPath: string): string[] {
    return rig.events.flatMap((event) => {
      if (event.kind === 'upload-settled' && event.relPath === relPath) return ['settled'];
      if (event.kind !== 'upload-status' || event.relPath !== relPath) return [];
      return [event.status.kind === 'held' ? `held ${event.status.reason}` : event.status.kind];
    });
  }

  async function firstPass(rig: Rig): Promise<void> {
    await rig.start();
    await elapse(STABILITY_MS);
    await rig.tick();
  }

  function expectHeldTooLarge(rig: Rig, name: string): void {
    expect(rig.custody.holds(WS).map((hold) => [hold.relPath, hold.reason])).toEqual([
      [name, 'too-large'],
    ]);
    expect(rig.surface.projected).toEqual([[`asset:${name}`, 'too-large', name]]);
    expect(rig.tap.count('readRange')).toBe(0);
    expect(rig.cloud.uploads).toEqual([]);
  }

  test('a file between the compiled cap and the advertised cap uploads as parts and is never held too-large', async () => {
    useFakeClock();
    const rig = createRig();
    rig.cloud.limits = RAISED;
    const CLIP = bytes(90, BETWEEN_CAPS);
    rig.write('clip.mp4', CLIP);

    await rig.lane.refreshLimits();
    await rig.start();
    await rig.settle();

    const shas = Array.from({ length: 5 }, (_, i) =>
      sha256Bytes(CLIP.subarray(i * 5 * MIB, (i + 1) * 5 * MIB)),
    );
    const digest = await partsDigest(shas, 5 * MIB);
    expect(
      rig.cloud.calls
        .filter((call) => call.startsWith('part '))
        .map((call) => call.slice(5))
        .sort(),
    ).toEqual(['upload-1 1', 'upload-1 2', 'upload-1 3', 'upload-1 4', 'upload-1 5']);
    expect(rig.custody.settlements(WS)).toEqual([
      {
        assetId: rig.cloud.byPath('clip.mp4')?.assetId,
        relPath: 'clip.mp4',
        relPathFold: 'clip.mp4',
        sha256: sha256Bytes(CLIP),
        byteLength: BETWEEN_CAPS,
        hints: rig.hintsOf('clip.mp4'),
        seq: 1,
        etag: `"sha256-parts-${5 * MIB}-${digest.value}"`,
      },
    ]);
    expect(statuses(rig, 'clip.mp4')).toContain('settled');
    expect(statuses(rig, 'clip.mp4')).not.toContain('held too-large');
    expect(rig.custody.holds(WS)).toEqual([]);
    expect(rig.surface.projected).toEqual([]);
    expect(rig.notices).toEqual([]);
  });

  async function expectDownloadedAndResting(rig: Rig, name: string, data: Uint8Array) {
    const record = rig.cloud.byPath(name);
    await rig.start();
    await rig.settle();
    await elapse(10 * STABILITY_MS);
    await rig.tick();
    await rig.drain();

    expect(rig.files()).toEqual([name]);
    expect(sha256Bytes(rig.read(name))).toBe(sha256Bytes(data));
    expect(rig.custody.settlements(WS)).toEqual([
      expect.objectContaining({
        assetId: record?.assetId,
        relPath: name,
        sha256: sha256Bytes(data),
        byteLength: data.byteLength,
      }),
    ]);
    expect(rig.tap.count('fetchRecord')).toBe(1);
    expect(rig.tap.count('createUpload')).toBe(0);
    expect(rig.custody.holds(WS)).toEqual([]);
    expect(statuses(rig, name)).not.toContain('held too-large');
    expect(rig.notices).toEqual([]);
  }

  test('a listed file above the compiled cap downloads to the bound folder and rests there', async () => {
    useFakeClock();
    const rig = createRig();
    const CLIP = bytes(94, BETWEEN_CAPS);
    expect(CLIP.byteLength).toBeGreaterThan(CLOUD_UPLOAD_LIMITS.maxSize);
    rig.cloud.seed('clip.mp4', CLIP);

    await expectDownloadedAndResting(rig, 'clip.mp4', CLIP);
  });

  test('a listed file above a lowered advertised cap downloads to the bound folder and rests there', async () => {
    useFakeClock();
    const rig = createRig();
    rig.cloud.limits = { ...RAISED, maxSize: MIB, singlePartMaxSize: MIB };
    await rig.lane.refreshLimits();
    const SHOT = bytes(95, 2 * MIB);
    rig.cloud.seed('shot.png', SHOT);

    await expectDownloadedAndResting(rig, 'shot.png', SHOT);
  });

  function reportedLimits(rig: Rig): UploadLimits[] {
    return rig.events.flatMap((event) => (event.kind === 'upload-limits' ? [event.limits] : []));
  }

  test('every answered limits read reports the limits in force, and an unreadable one reports nothing', async () => {
    useFakeClock();
    const rig = createRig();
    rig.cloud.limits = RAISED;

    await rig.lane.refreshLimits();
    await rig.lane.refreshLimits();
    rig.cloud.limitsReadFails = true;
    await rig.lane.refreshLimits();
    rig.cloud.limitsReadFails = false;
    rig.cloud.advertisesLimits = false;
    await rig.lane.refreshLimits();

    expect(reportedLimits(rig)).toEqual([RAISED, RAISED, CLOUD_UPLOAD_LIMITS]);
  });

  test('a server that advertises no limits leaves the compiled cap in force', async () => {
    useFakeClock();
    const rig = createRig();
    rig.cloud.limits = RAISED;
    rig.cloud.advertisesLimits = false;
    rig.write('clip.mp4', bytes(91, BETWEEN_CAPS));

    await rig.lane.refreshLimits();
    await firstPass(rig);

    expect(rig.tap.count('uploadLimits')).toBe(1);
    expectHeldTooLarge(rig, 'clip.mp4');
  });

  test('a server that stops advertising limits returns the lane to the compiled cap', async () => {
    useFakeClock();
    const rig = createRig();
    rig.cloud.limits = RAISED;
    await rig.lane.refreshLimits();
    rig.cloud.advertisesLimits = false;
    await rig.lane.refreshLimits();
    rig.write('clip.mp4', bytes(92, BETWEEN_CAPS));

    await firstPass(rig);

    expectHeldTooLarge(rig, 'clip.mp4');
  });

  test('a lowered advertised cap holds a file above it on its first pass', async () => {
    useFakeClock();
    const rig = createRig();
    rig.cloud.limits = { ...RAISED, maxSize: MIB, singlePartMaxSize: MIB };
    await rig.lane.refreshLimits();
    rig.write('shot.png', bytes(93, 2 * MIB));

    await firstPass(rig);

    expectHeldTooLarge(rig, 'shot.png');
  });

  test('an unchanged advertisement schedules no tick, and a changed one schedules a tick on its own', async () => {
    useFakeClock();
    const rig = createRig();
    const abs = join(rig.folder, 'huge.mp4');
    writeFileSync(abs, '');
    truncateSync(abs, 30 * MIB);
    await firstPass(rig);
    expectHeldTooLarge(rig, 'huge.mp4');
    await elapse(10 * STABILITY_MS);
    await rig.drain();
    const observed = rig.tap.count('lstat');

    await rig.lane.refreshLimits();
    await elapse(10 * STABILITY_MS);
    await rig.drain();
    expect(rig.tap.count('lstat')).toBe(observed);

    rig.cloud.limits = { ...rig.cloud.limits, maxConcurrentParts: 3 };
    await rig.lane.refreshLimits();
    await elapse(0);
    await rig.drain();
    expect(rig.tap.count('lstat')).toBeGreaterThan(observed);
    expect(rig.tap.count('uploadLimits')).toBe(2);
  });

  test('a refresh the lane stops during resolves without changing anything, and a stopped lane asks nothing', async () => {
    const rig = createRig();
    let asked = 0;
    rig.cloud.limitsGate = (signal) =>
      new Promise<void>((_resolve, reject) => {
        asked++;
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      });

    const answers: LimitsAnswer[] = [];
    const refresh = rig.lane.refreshLimits(undefined, (answer) => answers.push(answer));
    await yieldUntil(() => asked === 1, 'the lane never asked for its limits');
    await rig.lane.stop();

    await expect(refresh).resolves.toBeUndefined();
    expect(answers).toEqual([]);
    await rig.lane.refreshLimits();
    expect(rig.tap.count('uploadLimits')).toBe(1);
  });

  function hangLimitsRead(rig: Rig): () => number {
    let asked = 0;
    rig.cloud.limitsGate = (signal) =>
      new Promise<void>((_resolve, reject) => {
        asked++;
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    return () => asked;
  }

  test('a read that outlives its deadline keeps an adopted raise in force with one warning', async () => {
    useFakeClock();
    const warnings: object[] = [];
    const rig = createRig({ logger: { ...SILENT, warn: (obj) => warnings.push(obj) } });
    rig.cloud.limits = RAISED;
    await rig.lane.refreshLimits();
    const asked = hangLimitsRead(rig);

    const deadline = new AbortController();
    const answers: LimitsAnswer[] = [];
    const refresh = rig.lane.refreshLimits(deadline.signal, (answer) => answers.push(answer));
    await yieldUntil(() => asked() === 1, 'the lane never asked for its limits');
    deadline.abort(new DOMException('deadline', 'TimeoutError'));

    await expect(refresh).resolves.toBeUndefined();
    expect(answers).toEqual(['unanswered']);
    expect(warnings).toEqual([{ event: 'asset.limits.read-expired', op: 'server' }]);
    rig.cloud.limitsGate = null;
    const CLIP = bytes(96, BETWEEN_CAPS);
    rig.write('clip.mp4', CLIP);
    await rig.start();
    await rig.settle();
    expect(rig.custody.holds(WS)).toEqual([]);
    expect(rig.custody.settlements(WS)).toEqual([
      expect.objectContaining({ relPath: 'clip.mp4', sha256: sha256Bytes(CLIP) }),
    ]);
  });

  test('a first read that outlives its deadline leaves the compiled cap in force', async () => {
    useFakeClock();
    const rig = createRig();
    rig.cloud.limits = RAISED;
    const asked = hangLimitsRead(rig);

    const deadline = new AbortController();
    const answers: LimitsAnswer[] = [];
    const refresh = rig.lane.refreshLimits(deadline.signal, (answer) => answers.push(answer));
    await yieldUntil(() => asked() === 1, 'the lane never asked for its limits');
    deadline.abort(new DOMException('deadline', 'TimeoutError'));

    await expect(refresh).resolves.toBeUndefined();
    expect(answers).toEqual(['unanswered']);
    rig.cloud.limitsGate = null;
    rig.write('clip.mp4', bytes(94, BETWEEN_CAPS));
    await firstPass(rig);
    expectHeldTooLarge(rig, 'clip.mp4');
  });

  test('a failed read keeps an adopted raise in force, so a file between the caps still uploads', async () => {
    useFakeClock();
    const rig = createRig();
    rig.cloud.limits = RAISED;
    await rig.lane.refreshLimits();
    rig.cloud.limitsReadFails = true;
    await rig.lane.refreshLimits();

    const CLIP = bytes(90, BETWEEN_CAPS);
    rig.write('clip.mp4', CLIP);
    await rig.start();
    await rig.settle();

    expect(rig.tap.count('uploadLimits')).toBe(2);
    expect(rig.custody.holds(WS)).toEqual([]);
    expect(rig.custody.settlements(WS)).toEqual([
      expect.objectContaining({ relPath: 'clip.mp4', sha256: sha256Bytes(CLIP) }),
    ]);
  });

  test('a failed first read leaves the compiled cap in force', async () => {
    useFakeClock();
    const rig = createRig();
    rig.cloud.limits = RAISED;
    rig.cloud.limitsReadFails = true;
    rig.write('clip.mp4', bytes(89, BETWEEN_CAPS));

    await rig.lane.refreshLimits();
    await firstPass(rig);

    expectHeldTooLarge(rig, 'clip.mp4');
  });

  test('an older read that answers after a newer one leaves the newer answer in force', async () => {
    useFakeClock();
    const rig = createRig();
    rig.cloud.limits = RAISED;
    let answerOlder: (() => void) | null = null;
    rig.cloud.limitsGate = () =>
      new Promise<void>((resolve) => {
        answerOlder = resolve;
        rig.cloud.limitsGate = null;
      });

    const older = rig.lane.refreshLimits();
    await yieldUntil(() => answerOlder !== null, 'the lane never asked for its limits');
    await rig.lane.refreshLimits();
    rig.cloud.advertisesLimits = false;
    answerOlder?.();
    await older;

    const CLIP = bytes(97, BETWEEN_CAPS);
    rig.write('clip.mp4', CLIP);
    await rig.start();
    await rig.settle();
    expect(rig.tap.count('uploadLimits')).toBe(2);
    expect(rig.custody.holds(WS)).toEqual([]);
    expect(rig.custody.settlements(WS)).toEqual([
      expect.objectContaining({ relPath: 'clip.mp4', sha256: sha256Bytes(CLIP) }),
    ]);
  });

  async function runOnItsOwn(rig: Rig, settled: () => boolean): Promise<void> {
    for (let round = 0; round < 40 && !settled(); round++) {
      await rig.drain();
      await elapse(STABILITY_MS);
    }
    await rig.drain();
  }

  test('a raised advertised cap releases a too-large hold, and the lane uploads the file as parts on ticks it schedules itself', async () => {
    useFakeClock();
    const rig = createRig();
    const CLIP = bytes(94, BETWEEN_CAPS);
    rig.write('clip.mp4', CLIP);
    await rig.lane.refreshLimits();
    await firstPass(rig);
    expectHeldTooLarge(rig, 'clip.mp4');

    rig.cloud.limits = RAISED;
    await rig.lane.refreshLimits();
    await runOnItsOwn(rig, () => rig.custody.settlements(WS).length > 0);

    expect(rig.custody.holds(WS)).toEqual([]);
    expect(rig.surface.projected).toEqual([]);
    expect(
      rig.cloud.calls
        .filter((call) => call.startsWith('part '))
        .map((call) => call.slice(5))
        .sort(),
    ).toEqual(['upload-1 1', 'upload-1 2', 'upload-1 3', 'upload-1 4', 'upload-1 5']);
    const shas = Array.from({ length: 5 }, (_, i) =>
      sha256Bytes(CLIP.subarray(i * 5 * MIB, (i + 1) * 5 * MIB)),
    );
    const digest = await partsDigest(shas, 5 * MIB);
    expect(rig.custody.settlements(WS)).toEqual([
      expect.objectContaining({
        relPath: 'clip.mp4',
        sha256: sha256Bytes(CLIP),
        byteLength: BETWEEN_CAPS,
        etag: `"sha256-parts-${5 * MIB}-${digest.value}"`,
      }),
    ]);
    expect(statuses(rig, 'clip.mp4')).toEqual([
      'settling',
      'held too-large',
      'retrying',
      'settled',
    ]);
  });

  test('a raise whose hold release fails releases the hold on the next refresh of the same advertisement', async () => {
    useFakeClock();
    const rig = createRig();
    const CLIP = bytes(101, BETWEEN_CAPS);
    rig.write('clip.mp4', CLIP);
    await rig.lane.refreshLimits();
    await firstPass(rig);
    expectHeldTooLarge(rig, 'clip.mp4');
    const held = rig.custody.holds(WS);

    rig.cloud.limits = RAISED;
    const locked = new Error('database is locked');
    vi.spyOn(rig.custody, 'releaseHold').mockImplementationOnce(() => {
      throw locked;
    });
    await expect(rig.lane.refreshLimits()).rejects.toBe(locked);
    expect(rig.custody.holds(WS)).toEqual(held);

    await rig.lane.refreshLimits();
    await runOnItsOwn(rig, () => rig.custody.settlements(WS).length > 0);

    expect(rig.tap.count('uploadLimits')).toBe(3);
    expect(rig.custody.holds(WS)).toEqual([]);
    expect(rig.surface.projected).toEqual([]);
    expect(rig.custody.settlements(WS)).toEqual([
      expect.objectContaining({ relPath: 'clip.mp4', sha256: sha256Bytes(CLIP) }),
    ]);
  });

  test('a raise whose release fails partway frees no hold, so no tick holds a file again before the next refresh releases them all', async () => {
    useFakeClock();
    const rig = createRig();
    const FIRST = bytes(104, BETWEEN_CAPS);
    const SECOND = bytes(105, BETWEEN_CAPS);
    rig.write('first.mp4', FIRST);
    rig.write('second.mp4', SECOND);
    await rig.lane.refreshLimits();
    await firstPass(rig);
    const held = rig.custody.holds(WS);
    expect(held.map((hold) => [hold.relPath, hold.reason])).toEqual([
      ['first.mp4', 'too-large'],
      ['second.mp4', 'too-large'],
    ]);
    await elapse(STABILITY_MS);
    const from = counterAdds.length;

    rig.cloud.limits = RAISED;
    const locked = new Error('database is locked');
    const release = rig.custody.releaseHold.bind(rig.custody);
    vi.spyOn(rig.custody, 'releaseHold')
      .mockImplementationOnce(release)
      .mockImplementationOnce(() => {
        throw locked;
      });
    await expect(rig.lane.refreshLimits()).rejects.toBe(locked);
    await rig.tick();
    await rig.drain();

    expect(rig.custody.holds(WS)).toEqual(held);
    expect(rig.tap.count('readRange')).toBe(0);
    expect(rig.cloud.uploads).toEqual([]);

    await rig.lane.refreshLimits();
    await runOnItsOwn(rig, () => rig.custody.settlements(WS).length === 2);

    expect(rig.custody.holds(WS)).toEqual([]);
    expect(rig.surface.projected).toEqual([]);
    expect(
      rig.custody
        .settlements(WS)
        .map((settlement) => [settlement.relPath, settlement.sha256])
        .sort(),
    ).toEqual([
      ['first.mp4', sha256Bytes(FIRST)],
      ['second.mp4', sha256Bytes(SECOND)],
    ]);
    expect(failureNotices(from).filter((notice) => notice.transition === 'raised')).toEqual([]);
  });

  function failureNotices(from: number): Attributes[] {
    return counterAdds
      .slice(from)
      .filter((add) => add.name === 'ok.daemon.asset.failure_notices_total')
      .map((add) => add.attrs);
  }

  function writeSparse(rig: Rig, name: string, size: number): void {
    const abs = join(rig.folder, name);
    writeFileSync(abs, '');
    truncateSync(abs, size);
  }

  test('a raise still below a file leaves its too-large hold untouched', async () => {
    useFakeClock();
    const from = counterAdds.length;
    const rig = createRig();
    writeSparse(rig, 'huge.mp4', 30 * MIB);
    await firstPass(rig);
    expectHeldTooLarge(rig, 'huge.mp4');
    const before = rig.custody.holds(WS);
    await elapse(STABILITY_MS);

    rig.cloud.limits = RAISED;
    await rig.lane.refreshLimits();
    expect(rig.custody.holds(WS)).toEqual(before);
    expectHeldTooLarge(rig, 'huge.mp4');
    await runOnItsOwn(rig, () => false);
    await rig.settle();

    expect(rig.custody.holds(WS)).toEqual(before);
    expectHeldTooLarge(rig, 'huge.mp4');
    expect(rig.tap.count('createUpload')).toBe(0);
    expect(statuses(rig, 'huge.mp4')).toEqual(['settling', 'held too-large']);
    expect(failureNotices(from)).toEqual([{ transition: 'raised', reason: 'too-large' }]);
  });

  test('a raise releases a too-large hold and leaves a hold for another reason untouched', async () => {
    useFakeClock();
    const rig = createRig();
    rig.write('photo.png', bytes(102, 100));
    rig.cloud.refuse('photo.png', { kind: 'unsupported' });
    rig.write('clip.mp4', bytes(100, BETWEEN_CAPS));
    await rig.start();
    await rig.settle();
    const otherHold = rig.custody.holds(WS).filter((hold) => hold.reason === 'unsupported-file');
    expect(otherHold.map((hold) => hold.relPath)).toEqual(['photo.png']);
    expect(rig.custody.holds(WS).map((hold) => [hold.relPath, hold.reason])).toEqual(
      expect.arrayContaining([['clip.mp4', 'too-large']]),
    );
    await elapse(STABILITY_MS);
    const from = counterAdds.length;

    rig.cloud.limits = RAISED;
    await rig.lane.refreshLimits();
    expect(rig.custody.holds(WS)).toEqual(otherHold);
    expect(rig.surface.projected).toEqual([['asset:photo.png', 'unsupported-file', 'photo.png']]);
    await runOnItsOwn(rig, () => rig.custody.settlements(WS).length > 0);

    expect(rig.custody.settlements(WS).map((s) => s.relPath)).toEqual(['clip.mp4']);
    expect(rig.custody.holds(WS)).toEqual(otherHold);
    expect(rig.surface.projected).toEqual([['asset:photo.png', 'unsupported-file', 'photo.png']]);
    expect(failureNotices(from)).toEqual([{ transition: 'resolved', reason: 'too-large' }]);
  });

  test('a raise to exactly a held file size releases its hold', async () => {
    useFakeClock();
    const rig = createRig();
    writeSparse(rig, 'edge.mp4', 22 * MIB);
    await firstPass(rig);
    expectHeldTooLarge(rig, 'edge.mp4');

    rig.cloud.limits = { ...RAISED, maxSize: 22 * MIB };
    await rig.lane.refreshLimits();

    expect(rig.custody.holds(WS)).toEqual([]);
    expect(rig.surface.projected).toEqual([]);
  });

  test('a failed read between two raises leaves a still-too-large hold untouched and an uploaded file settled', async () => {
    useFakeClock();
    const from = counterAdds.length;
    const rig = createRig();
    rig.cloud.limits = RAISED;
    await rig.lane.refreshLimits();
    const CLIP = bytes(98, BETWEEN_CAPS);
    rig.write('clip.mp4', CLIP);
    writeSparse(rig, 'huge.mp4', 30 * MIB);
    await rig.start();
    await rig.settle();
    const settled = rig.custody.settlements(WS);
    expect(settled).toEqual([
      expect.objectContaining({ relPath: 'clip.mp4', sha256: sha256Bytes(CLIP) }),
    ]);
    const held = rig.custody.holds(WS);
    expect(held.map((hold) => [hold.relPath, hold.reason])).toEqual([['huge.mp4', 'too-large']]);
    const creates = rig.tap.count('createUpload');

    rig.cloud.limitsReadFails = true;
    await rig.lane.refreshLimits();
    await runOnItsOwn(rig, () => false);
    await rig.settle();
    expect(rig.custody.holds(WS)).toEqual(held);

    rig.cloud.limitsReadFails = false;
    await rig.lane.refreshLimits();
    expect(rig.custody.holds(WS)).toEqual(held);
    expect(rig.surface.projected).toEqual([['asset:huge.mp4', 'too-large', 'huge.mp4']]);
    await runOnItsOwn(rig, () => false);
    await rig.settle();

    expect(rig.tap.count('uploadLimits')).toBe(3);
    expect(rig.custody.holds(WS)).toEqual(held);
    expect(rig.surface.projected).toEqual([['asset:huge.mp4', 'too-large', 'huge.mp4']]);
    expect(rig.custody.settlements(WS)).toEqual(settled);
    expect(rig.tap.count('createUpload')).toBe(creates);
    expect(statuses(rig, 'huge.mp4')).toEqual(['settling', 'held too-large']);
    expect(failureNotices(from)).toEqual([{ transition: 'raised', reason: 'too-large' }]);
  });

  test('a server that advertises no limits, read through the real client, leaves a file above the compiled cap held', async () => {
    useFakeClock();
    const requests: string[] = [];
    const olderServer: FetchLike = async (url, init) => {
      const { pathname } = new URL(url);
      requests.push(`${init?.method ?? 'GET'} ${pathname}`);
      if (pathname === '/projects/p1/v1/brains/local/server') {
        return new Response(JSON.stringify({ serverInstanceId: 'srv-older' }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(null, { status: 500 });
    };
    const rig = createRig({
      http: createAssetHttp('http://cloud.test/projects/p1', olderServer, SILENT, {
        channel: 'desktop_daemon',
      }),
    });
    rig.write('clip.mp4', bytes(99, BETWEEN_CAPS));

    await rig.lane.refreshLimits();
    await firstPass(rig);
    await rig.drain();

    expect(requests).toEqual(['GET /projects/p1/v1/brains/local/server']);
    expectHeldTooLarge(rig, 'clip.mp4');
  });

  test('a server-refused too-large hold stays held across ticks and an equal advertisement, and a raise releases it once', async () => {
    useFakeClock();
    const rig = createRig();
    rig.write('photo.png', bytes(95, 100));
    rig.cloud.refuse('photo.png', { kind: 'too-large' }, { kind: 'too-large' });
    await rig.lane.refreshLimits();
    await rig.start();
    await rig.settle();
    const held = (): string[] => rig.custody.holds(WS).map((hold) => hold.reason);
    expect(held()).toEqual(['too-large']);
    expect(rig.tap.count('createUpload')).toBe(1);

    rig.cloud.limits = { ...CLOUD_UPLOAD_LIMITS, maxConcurrentParts: 3 };
    await rig.lane.refreshLimits();
    await runOnItsOwn(rig, () => false);
    await rig.settle();
    expect(held()).toEqual(['too-large']);
    expect(rig.tap.count('createUpload')).toBe(1);

    rig.cloud.limits = { ...CLOUD_UPLOAD_LIMITS, maxSize: 10 * MIB, singlePartMaxSize: 5 * MIB };
    await rig.lane.refreshLimits();
    await runOnItsOwn(rig, () => false);
    await rig.settle();
    expect(held()).toEqual(['too-large']);
    expect(rig.tap.count('createUpload')).toBe(1);
    expect(rig.tap.count('uploadLimits')).toBe(3);

    rig.cloud.limits = RAISED;
    await rig.lane.refreshLimits();
    await runOnItsOwn(rig, () => false);
    await rig.settle();
    expect(held()).toEqual(['too-large']);
    expect(rig.tap.count('createUpload')).toBe(2);

    rig.cloud.limits = { ...RAISED, maxSize: 32 * MIB };
    await rig.lane.refreshLimits();
    await runOnItsOwn(rig, () => rig.custody.settlements(WS).length > 0);
    expect(rig.custody.holds(WS)).toEqual([]);
    expect(rig.custody.settlements(WS).map((s) => s.relPath)).toEqual(['photo.png']);
    expect(rig.tap.count('createUpload')).toBe(3);
  });

  async function restart(rig: Rig): Promise<void> {
    await rig.lane.stop();
    rig.lane = rig.newLane();
    await rig.lane.refreshLimits();
    await rig.start();
    await runOnItsOwn(rig, () => false);
    await rig.settle();
  }

  test('a lane restarted against the cap its previous run applied neither releases nor retries a server-refused too-large hold, and a real change releases it once', async () => {
    useFakeClock();
    const rig = createRig();
    rig.cloud.limits = RAISED;
    const PHOTO = bytes(106, 100);
    rig.write('photo.png', PHOTO);
    rig.cloud.refuse('photo.png', { kind: 'too-large' }, { kind: 'too-large' });
    await rig.lane.refreshLimits();
    await rig.start();
    await rig.settle();
    const held = rig.custody.holds(WS);
    expect(held).toEqual([
      expect.objectContaining({
        relPath: 'photo.png',
        reason: 'too-large',
        fingerprint: { kind: 'bytes', sha256: sha256Bytes(PHOTO) },
      }),
    ]);
    expect(rig.tap.count('createUpload')).toBe(1);
    const from = counterAdds.length;

    await restart(rig);
    await restart(rig);

    expect(rig.custody.holds(WS)).toEqual(held);
    expect(rig.surface.projected).toEqual([['asset:photo.png', 'too-large', 'photo.png']]);
    expect(rig.tap.count('createUpload')).toBe(1);
    expect(failureNotices(from)).toEqual([]);
    expect(statuses(rig, 'photo.png')).not.toContain('retrying');

    rig.cloud.limits = { ...RAISED, maxSize: 32 * MIB };
    await rig.lane.refreshLimits();
    await runOnItsOwn(rig, () => false);
    await rig.settle();
    expect(rig.tap.count('createUpload')).toBe(2);
    expect(rig.custody.holds(WS).map((hold) => hold.reason)).toEqual(['too-large']);
    expect(failureNotices(from)).toEqual([
      { transition: 'resolved', reason: 'too-large' },
      { transition: 'raised', reason: 'too-large' },
    ]);

    await restart(rig);

    expect(rig.tap.count('createUpload')).toBe(2);
    expect(rig.custody.holds(WS).map((hold) => hold.reason)).toEqual(['too-large']);
    expect(failureNotices(from)).toHaveLength(2);
  });

  test('a restarted lane whose first limits read fails keeps the cap its previous run applied', async () => {
    useFakeClock();
    const rig = createRig();
    rig.cloud.limits = RAISED;
    await rig.lane.refreshLimits();
    await rig.lane.stop();
    rig.lane = rig.newLane();
    rig.cloud.limitsReadFails = true;
    await rig.lane.refreshLimits();

    const CLIP = bytes(107, BETWEEN_CAPS);
    rig.write('clip.mp4', CLIP);
    await rig.start();
    await rig.settle();

    expect(rig.custody.holds(WS)).toEqual([]);
    expect(rig.custody.settlements(WS)).toEqual([
      expect.objectContaining({ relPath: 'clip.mp4', sha256: sha256Bytes(CLIP) }),
    ]);
  });

  test('a cap lowered while a file uploads does not end that upload, and no too-large hold opens for it', async () => {
    const rig = createRig();
    rig.cloud.limits = RAISED;
    await rig.lane.refreshLimits();
    const CLIP = bytes(96, BETWEEN_CAPS);
    rig.write('clip.mp4', CLIP);
    const gate = Promise.withResolvers<void>();
    const partEntered = Promise.withResolvers<void>();
    rig.cloud.partGate = (partNumber, signal) => {
      if (partNumber !== 2) return Promise.resolve();
      partEntered.resolve();
      signal?.addEventListener('abort', () => gate.reject(signal.reason), { once: true });
      return gate.promise;
    };
    try {
      await rig.start();
      await waitForSignal(
        partEntered.promise,
        () => rig.tap.count('readRange'),
        'the upload never reached the blocked second part',
      );
      expect(rig.custody.uploads(WS)).toHaveLength(1);

      rig.cloud.limits = { ...RAISED, maxSize: 10 * MIB };
      await rig.lane.refreshLimits();
      await rig.tick();
      await elapse(STABILITY_MS);
      await rig.tick();
      expect(rig.custody.holds(WS)).toEqual([]);
      expect(rig.custody.uploads(WS)).toHaveLength(1);
      rig.cloud.partGate = null;
      gate.resolve();
      await rig.settle({ until: () => rig.custody.settlements(WS).length > 0 });

      expect(rig.tap.count('endUpload')).toBe(0);
      expect(rig.custody.settlements(WS)).toEqual([
        expect.objectContaining({ relPath: 'clip.mp4', sha256: sha256Bytes(CLIP) }),
      ]);
      expect(rig.custody.holds(WS)).toEqual([]);
      expect(rig.surface.projected).toEqual([]);
      expect(statuses(rig, 'clip.mp4')).not.toContain('held too-large');
    } finally {
      rig.cloud.partGate = null;
      gate.resolve();
    }
  });
});

describe('AssetLane per-file upload events', () => {
  async function firstAttempt(rig: Rig): Promise<void> {
    await rig.start();
    await elapse(STABILITY_MS);
    await rig.tick();
    await rig.drain();
  }

  test('a new file reports settling, then the reserved path at create, then its final path at settle', async () => {
    useFakeClock();
    const rig = createRig();
    rig.write('photo.png', bytes(90, 100));

    await rig.start();
    await rig.settle();

    expect(rig.events.filter((event) => event.kind.startsWith('upload-'))).toEqual([
      { kind: 'upload-status', relPath: 'photo.png', status: { kind: 'settling' } },
      {
        kind: 'upload-created',
        relPath: 'photo.png',
        reservedPath: 'photo.png',
        uploadId: 'upload-1',
        deduped: false,
      },
      { kind: 'upload-settled', relPath: 'photo.png', finalPath: 'photo.png' },
    ]);
  });

  test('a create whose name the cloud reports taken keeps the local file under its name, and the lane keeps both once the listing shows the cloud file', async () => {
    useFakeClock();
    const rig = createRig();
    const THEIRS = bytes(91, 100);
    const MINE = bytes(92, 100);
    const other = rig.cloud.seed('photo.png', THEIRS);
    rig.write('photo.png', MINE);

    await rig.start();
    await rig.settle({
      listing: () => rig.cloud.listing().filter((record) => record.assetId !== other.assetId),
      until: () => trail(rig).includes('photo.png retrying'),
    });

    expect(rig.cloud.uploads.map(({ name, outcome }) => `${name} ${outcome}`)).toEqual([
      'photo.png name-taken',
    ]);
    expect(rig.files()).toEqual(['photo.png']);
    expect(rig.read('photo.png')).toEqual(MINE);
    expect(rig.custody.holds(WS)).toEqual([]);
    expect(trail(rig)).toEqual(['photo.png settling', 'photo.png retrying']);

    await rig.settle();

    const sibling = rig.files().find((name) => name.startsWith('photo.png.sync-conflict-'));
    expect(rig.files()).toEqual(['photo.png', sibling]);
    expect(rig.read('photo.png')).toEqual(THEIRS);
    expect(rig.cloud.pathsToSha()).toEqual({
      'photo.png': sha256Bytes(THEIRS),
      [sibling ?? '']: sha256Bytes(MINE),
    });
    expect(trail(rig).filter((line) => line.startsWith('renamed '))).toEqual([]);
  });

  test('a staged file the cloud stores under a numbered name reports that name at create and settle while the staged file keeps its own', async () => {
    useFakeClock();
    const rig = createRig({ mode: 'upload-only' });
    const other = rig.cloud.seed('photo.png', bytes(91, 100));
    rig.write('photo.png', bytes(92, 100));

    await rig.start();
    await rig.settle({
      listing: () => rig.cloud.listing().filter((record) => record.assetId !== other.assetId),
      until: () => trail(rig).includes('photo.png settled photo-1.png'),
    });

    expect(trail(rig)).toEqual([
      'photo.png settling',
      'photo.png created photo-1.png',
      'photo.png settled photo-1.png',
    ]);
    expect(rig.cloud.byPath('photo-1.png')?.sha256).toBe(sha256Bytes(bytes(92, 100)));
  });

  test('a create the cloud dedupes carries the existing path and no settle follows', async () => {
    useFakeClock();
    const rig = createRig();
    const P = bytes(93, 80);
    rig.cloud.seed('photo.png', P);
    rig.write('photo.png', P);

    await rig.start();
    await rig.settle({ listing: () => [] });

    expect(rig.events.filter((event) => event.kind.startsWith('upload-'))).toEqual([
      { kind: 'upload-status', relPath: 'photo.png', status: { kind: 'settling' } },
      {
        kind: 'upload-created',
        relPath: 'photo.png',
        reservedPath: 'photo.png',
        uploadId: null,
        deduped: true,
      },
    ]);
  });

  test('a server error before create reports retrying once across the backoff, then the create', async () => {
    useFakeClock();
    const rig = createRig();
    rig.write('photo.png', bytes(94, 100));
    rig.cloud.refuse('photo.png', { kind: 'transient' }, { kind: 'transient' });

    await firstAttempt(rig);
    await elapse(2_500);
    await rig.tick();
    await rig.drain();
    await elapse(12_000);
    await rig.settle();

    expect(rig.cloud.uploads.map((upload) => upload.outcome)).toEqual([
      'transient',
      'transient',
      'stored',
    ]);
    expect(trail(rig)).toEqual([
      'photo.png settling',
      'photo.png retrying',
      'photo.png created photo.png',
      'photo.png settled photo.png',
    ]);
  });

  test('an unreachable cloud before create reports waiting for connection, then retrying when the create goes out again', async () => {
    useFakeClock();
    const rig = createRig();
    rig.write('photo.png', bytes(95, 100));
    rig.cloud.refuse('photo.png', { kind: 'transient', unreachable: true });

    await firstAttempt(rig);
    expect(trail(rig)).toEqual(['photo.png settling', 'photo.png waiting-for-connection']);

    await elapse(2_500);
    await rig.settle();

    expect(trail(rig)).toEqual([
      'photo.png settling',
      'photo.png waiting-for-connection',
      'photo.png retrying',
      'photo.png created photo.png',
      'photo.png settled photo.png',
    ]);
  });

  test('a 429 reports the pause as rate-limited, and a file that settles during the pause reports it too', async () => {
    useFakeClock();
    const rig = createRig();
    rig.write('photo.png', bytes(96, 100));
    rig.cloud.refuse('photo.png', { kind: 'throttled', retryAfterMs: 5_000 });

    await firstAttempt(rig);
    rig.write('later.png', bytes(97, 100));
    rig.lane.touch([rel('later.png')]);
    for (let round = 0; round < 4; round++) {
      await elapse(STABILITY_MS);
      await rig.tick();
      await rig.drain();
    }
    expect(trail(rig)).toEqual([
      'photo.png settling',
      'photo.png leg-paused rate-limited',
      'later.png settling',
      'later.png leg-paused rate-limited',
    ]);

    await elapse(5_000);
    await rig.settle();

    expect(trail(rig).slice(4).sort()).toEqual([
      'later.png created later.png',
      'later.png retrying',
      'later.png settled later.png',
      'photo.png created photo.png',
      'photo.png retrying',
      'photo.png settled photo.png',
    ]);
  });

  test('a 507 reports the pause as storage-full until a create lands', async () => {
    useFakeClock();
    const rig = createRig();
    rig.write('photo.png', bytes(98, 100));
    rig.cloud.refuse('photo.png', { kind: 'storage-full' });

    await firstAttempt(rig);
    await elapse(2_500);
    await rig.settle();

    expect(trail(rig)).toEqual([
      'photo.png settling',
      'photo.png leg-paused storage-full',
      'photo.png retrying',
      'photo.png created photo.png',
      'photo.png settled photo.png',
    ]);
  });

  test('a create over the brain storage quota pauses that file with one notice naming the limit, and re-probes it only every 15 minutes', async () => {
    useFakeClock();
    const rig = createRig();
    rig.write('big.png', bytes(120, 300));
    rig.cloud.refuse('big.png', ...Array.from({ length: 12 }, () => OVER_QUOTA));

    await firstAttempt(rig);
    const t0 = rig.cloud.uploads[0]?.at ?? Number.NaN;
    for (let minute = 1; minute <= 60; minute++) {
      await elapse(60_000);
      await rig.tick();
      await rig.drain();
    }

    expect(rig.cloud.uploads.map((u) => [u.name, u.at - t0, u.outcome])).toEqual(
      [0, 15, 30, 45, 60].map((minutes) => ['big.png', minutes * 60_000, 'over-quota']),
    );
    expect(rig.notices).toEqual([
      { reason: 'asset-storage-quota-exceeded', relPath: 'big.png', detail: '100 GB' },
    ]);
    expect(trail(rig).at(-1)).toBe('big.png leg-paused storage-quota');
    expect(new Set(trail(rig))).toEqual(
      new Set(['big.png settling', 'big.png leg-paused storage-quota', 'big.png retrying']),
    );
    expect(rig.custody.uploads(WS).map((row) => row.relPath)).toEqual(['big.png']);
  });

  test('other files keep uploading past a quota-paused file, which waits out its 15 minutes even after another create lands, and uploads resume once it lands', async () => {
    useFakeClock();
    const rig = createRig();
    rig.write('big.png', bytes(121, 300));
    rig.cloud.refuse('big.png', OVER_QUOTA);

    await firstAttempt(rig);
    rig.write('small.png', bytes(122, 100));
    rig.lane.touch([rel('small.png')]);
    await rig.settle();

    const outcomesOf = (name: string) =>
      rig.cloud.uploads.filter((u) => u.name === name).map((u) => u.outcome);
    expect(outcomesOf('small.png')).toEqual(['stored']);
    expect(outcomesOf('big.png')).toEqual(['over-quota']);
    expect(trail(rig).filter((line) => line.startsWith('small.png'))).toEqual([
      'small.png settling',
      'small.png created small.png',
      'small.png settled small.png',
    ]);
    expect(
      trail(rig)
        .filter((line) => line.startsWith('big.png'))
        .at(-1),
    ).toBe('big.png leg-paused storage-quota');
    expect(rig.notices).toEqual([
      { reason: 'asset-storage-quota-exceeded', relPath: 'big.png', detail: '100 GB' },
    ]);

    await elapse(14 * 60_000);
    await rig.tick();
    await rig.drain();
    expect(outcomesOf('big.png')).toEqual(['over-quota']);

    await elapse(60_000);
    await rig.settle();

    expect(outcomesOf('small.png')).toEqual(['stored']);
    expect(outcomesOf('big.png')).toEqual(['over-quota', 'stored']);
    const [refusedAt, storedAt] = rig.cloud.uploads
      .filter((u) => u.name === 'big.png')
      .map((u) => u.at);
    expect((storedAt ?? 0) - (refusedAt ?? 0)).toBeGreaterThanOrEqual(15 * 60_000);
    expect(trail(rig).slice(-3)).toEqual([
      'big.png retrying',
      'big.png created big.png',
      'big.png settled big.png',
    ]);
    expect(rig.notices).toEqual([
      { reason: 'asset-storage-quota-exceeded', relPath: 'big.png', detail: '100 GB' },
      { reason: 'asset-uploads-resumed', relPath: 'big.png', detail: null },
    ]);
  });

  test('a create refused by the workspace storage limit for files pauses that file with one notice naming that limit, re-probes it after 15 minutes, and uploads resume once it lands', async () => {
    useFakeClock();
    const rig = createRig();
    rig.write('photo.png', bytes(127, 300));
    rig.cloud.refuse('photo.png', { kind: 'storage-limit' });

    await firstAttempt(rig);
    const outcomes = () =>
      rig.cloud.uploads.filter((u) => u.name === 'photo.png').map((u) => u.outcome);
    expect(outcomes()).toEqual(['storage-limit']);
    expect(rig.notices).toEqual([
      { reason: 'asset-storage-limit-reached', relPath: 'photo.png', detail: null },
    ]);
    expect(trail(rig).at(-1)).toBe('photo.png leg-paused storage-quota');

    await elapse(14 * 60_000);
    await rig.tick();
    await rig.drain();
    expect(outcomes()).toEqual(['storage-limit']);

    await elapse(60_000);
    await rig.settle();
    expect(outcomes()).toEqual(['storage-limit', 'stored']);
    expect(rig.notices).toEqual([
      { reason: 'asset-storage-limit-reached', relPath: 'photo.png', detail: null },
      { reason: 'asset-uploads-resumed', relPath: 'photo.png', detail: null },
    ]);
  });

  test('a quota-paused file deleted locally ends the episode, so the next file over the quota notices again', async () => {
    useFakeClock();
    const rig = createRig();
    rig.write('big.png', bytes(123, 300));
    rig.cloud.refuse('big.png', OVER_QUOTA);
    await firstAttempt(rig);

    rmSync(join(rig.folder, 'big.png'));
    rig.lane.touch([], [rel('big.png')]);
    await rig.settle();
    rig.write('other.png', bytes(124, 300));
    rig.cloud.refuse('other.png', OVER_QUOTA);
    rig.lane.touch([rel('other.png')]);
    await rig.settle();

    expect(rig.notices).toEqual([
      { reason: 'asset-storage-quota-exceeded', relPath: 'big.png', detail: '100 GB' },
      { reason: 'asset-storage-quota-exceeded', relPath: 'other.png', detail: '100 GB' },
    ]);
  });

  test('a quota-paused file keeps its own status while the cloud throttles another file', async () => {
    useFakeClock();
    const rig = createRig();
    rig.write('big.png', bytes(125, 300));
    rig.cloud.refuse('big.png', OVER_QUOTA);
    await firstAttempt(rig);

    rig.write('small.png', bytes(126, 100));
    rig.cloud.refuse('small.png', { kind: 'throttled', retryAfterMs: 5_000 });
    rig.lane.touch([rel('small.png')]);
    await rig.settle({ until: () => trail(rig).includes('small.png leg-paused rate-limited') });

    expect(
      trail(rig)
        .filter((line) => line.startsWith('big.png'))
        .at(-1),
    ).toBe('big.png leg-paused storage-quota');
  });

  test('a name the cloud refuses at create reports the hold, and retrying after release', async () => {
    useFakeClock();
    const rig = createRig();
    rig.write('photo.png', bytes(99, 100));
    rig.cloud.refuse('photo.png', { kind: 'name-refused' });

    await firstAttempt(rig);
    await rig.settle();
    expect(trail(rig)).toEqual(['photo.png settling', 'photo.png held name-refused']);

    await rig.lane.retry('asset:photo.png');
    await rig.settle();

    expect(trail(rig)).toEqual([
      'photo.png settling',
      'photo.png held name-refused',
      'photo.png retrying',
      'photo.png created photo.png',
      'photo.png settled photo.png',
    ]);
  });

  test.each([
    [
      'a 429',
      { kind: 'throttled', retryAfterMs: 5_000 },
      [
        { state: 'settling' },
        { state: 'leg-paused', cause: 'rate-limited' },
        { state: 'retrying' },
      ],
    ],
    [
      'a 507',
      { kind: 'storage-full' },
      [
        { state: 'settling' },
        { state: 'leg-paused', cause: 'storage-full' },
        { state: 'retrying' },
      ],
    ],
    [
      'an unreachable cloud',
      { kind: 'transient', unreachable: true },
      [{ state: 'settling' }, { state: 'waiting-for-connection' }, { state: 'retrying' }],
    ],
    ['a refused name', { kind: 'name-refused' }, [{ state: 'settling' }, { state: 'held' }]],
  ] as const)(
    '%s before create counts each state the lane reports, by state and pause cause only',
    async (_label, refusal, expected) => {
      useFakeClock();
      const from = counterAdds.length;
      const rig = createRig();
      rig.write('photo.png', bytes(110, 100));
      rig.cloud.refuse('photo.png', refusal);

      await firstAttempt(rig);
      await elapse(5_500);
      await rig.settle();

      expect(
        counterAdds
          .slice(from)
          .filter((add) => add.name === 'ok.daemon.asset.upload_states_total')
          .map((add) => add.attrs),
      ).toEqual(expected);
    },
  );

  test('a failed file raises its notice once when its hold opens, not again from a restarted lane, and resolves it when released', async () => {
    useFakeClock();
    const from = counterAdds.length;
    const rig = createRig();
    rig.write('photo.png', bytes(111, 100));
    rig.cloud.refuse('photo.png', { kind: 'name-refused' });
    await firstAttempt(rig);
    await rig.settle();
    await rig.lane.stop();

    rig.lane = rig.newLane();
    await rig.start();
    await rig.settle();
    expect(trail(rig)).toEqual([
      'photo.png settling',
      'photo.png held name-refused',
      'photo.png held name-refused',
    ]);

    await rig.lane.retry('asset:photo.png');
    await rig.settle();

    expect(rig.cloud.pathsToSha()).toEqual({ 'photo.png': sha256Bytes(bytes(111, 100)) });
    expect(
      counterAdds
        .slice(from)
        .filter((add) => add.name === 'ok.daemon.asset.failure_notices_total')
        .map((add) => add.attrs),
    ).toEqual([
      { transition: 'raised', reason: 'name-refused' },
      { transition: 'resolved', reason: 'name-refused' },
    ]);
  });

  test('a download hold on a cloud record raises no failed-file notice', async () => {
    const from = counterAdds.length;
    const rig = createRig();
    const data = bytes(112, 900);
    const record = rig.cloud.seed('photo.png', data);
    rig.cloud.fetchGate = async () => ({
      kind: 'serve',
      bytes: bytes(113, 900),
      etag: record.etag,
    });
    await rig.start();
    await rig.settle({ until: () => rig.custody.holds(WS).length === 1 });
    rig.cloud.fetchGate = null;
    await rig.lane.repair(`asset:${record.assetId}`);
    await rig.settle({ until: () => existsSync(join(rig.folder, 'photo.png')) });

    expect(rig.custody.holds(WS)).toEqual([]);
    expect(
      counterAdds
        .slice(from)
        .filter((add) => add.name === 'ok.daemon.asset.refused_total')
        .map((add) => add.attrs),
    ).toEqual([{ reason: 'cloud-copy-damaged', root: 'folder' }]);
    expect(
      counterAdds.slice(from).filter((add) => add.name === 'ok.daemon.asset.failure_notices_total'),
    ).toEqual([]);
  });

  test('a held file reports its hold again from a restarted lane', async () => {
    useFakeClock();
    const rig = createRig();
    rig.write('photo.png', bytes(100, 100));
    rig.cloud.refuse('photo.png', { kind: 'unsupported' });
    await firstAttempt(rig);
    await rig.settle();
    await rig.lane.stop();
    rig.events.length = 0;

    rig.lane = rig.newLane();
    await rig.start();
    await rig.settle();

    expect(trail(rig)).toEqual(['photo.png held unsupported-file']);
  });

  test('without a listing the lane reports pending files as waiting for connection, including one written while offline', async () => {
    useFakeClock();
    const rig = createRig();
    rig.write('first.png', bytes(101, 100));
    rig.lane.observeWalk([rel('first.png')]);
    await rig.schedule(() => rig.lane.tick(null));
    expect(trail(rig)).toEqual(['first.png waiting-for-connection']);

    rig.write('second.png', bytes(102, 100));
    rig.lane.touch([rel('second.png')]);
    await elapse(STABILITY_MS);
    await rig.drain();
    expect(trail(rig)).toEqual([
      'first.png waiting-for-connection',
      'second.png waiting-for-connection',
    ]);
    expect(rig.cloud.uploads).toEqual([]);

    await rig.settle();
    expect(rig.cloud.pathsToSha()).toEqual({
      'first.png': sha256Bytes(bytes(101, 100)),
      'second.png': sha256Bytes(bytes(102, 100)),
    });
    expect(trail(rig).filter((line) => line.includes(' settled '))).toEqual([
      'first.png settled first.png',
      'second.png settled second.png',
    ]);
  });

  const assetBrainUrl = 'http://cloud.test/projects/p1';
  const uploadRoute = '/projects/p1/v1/brains/local/uploads';

  function refusedAssetRequest(): Error {
    return new TypeError('fetch failed', {
      cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
    });
  }

  async function describedRequest(request: Request): Promise<string> {
    const { pathname } = new URL(request.url);
    if (!pathname.endsWith('/snapshot')) return `${request.method} ${pathname}`;
    const { subjects } = (await request.json()) as {
      subjects: ({ kind: 'path'; path: string } | { kind: 'item'; item: { itemId: string } })[];
    };
    const named = subjects.map((subject) =>
      subject.kind === 'path' ? subject.path : `asset ${subject.item.itemId}`,
    );
    return `snapshot of ${named.join(' and ')}`;
  }

  function refusingCloud(requests: string[]): AssetHttp {
    const fetch: FetchLike = async (input, init) => {
      requests.push(await describedRequest(new Request(input, init)));
      throw refusedAssetRequest();
    };
    const base = createAssetHttp(assetBrainUrl, fetch, SILENT, { channel: 'desktop_daemon' });
    const binding = { bindingId: randomUUID(), incarnationId: randomUUID() };
    const session = {
      api: createFolderSyncApi(assetBrainUrl, { fetch }),
      exclusive: async (body: (identity: typeof binding) => unknown) => body(binding),
    } as unknown as FolderSyncSession;
    const { renamePath, deletePath } = new FolderSyncAssets({
      channel: 'desktop_daemon',
      session,
      assertAdmitted: () => {},
      serverUrl: assetBrainUrl,
      fetch,
      logger: SILENT,
    }).decorate(base);
    return { ...base, renamePath, deletePath };
  }

  test.each(['rename', 'delete', 'upload'] as const)(
    'a failed %s request refreshes connectivity so offline Finder changes are reported without another listing timer',
    async (operation) => {
      useFakeClock();
      const requests: string[] = [];
      let listingRequests = 0;
      const rig = createRig({
        http: refusingCloud(requests),
        requestListing: () => {
          listingRequests += 1;
          void rig.schedule(() => rig.lane.tick(null));
        },
      });
      const before = operation === 'upload' ? null : rig.seedSettled('before.png', bytes(103, 100));
      await rig.start();
      await rig.drain();
      expect(requests).toEqual([]);
      expect(listingRequests).toBe(0);

      if (operation === 'rename') {
        renameSync(join(rig.folder, 'before.png'), join(rig.folder, 'after.png'));
        rig.lane.touch([rel('before.png'), rel('after.png')], [rel('before.png')]);
      } else if (operation === 'delete') {
        rmSync(join(rig.folder, 'before.png'));
        rig.lane.touch([rel('before.png')], [rel('before.png')]);
      } else {
        rig.write('after.png', bytes(104, 100));
        rig.lane.touch([rel('after.png')]);
      }
      await elapse(STABILITY_MS);
      await rig.drain();
      await elapse(PAIR_WINDOW_MS);
      await rig.drain();

      const sent = {
        rename: 'snapshot of before.png and after.png',
        delete: `snapshot of asset ${before?.assetId}`,
        upload: `POST ${uploadRoute}`,
      };
      expect(requests).toEqual([sent[operation]]);
      expect(listingRequests).toBe(1);
      const expected = {
        rename: 'after.png pending-rename',
        delete: 'before.png pending-delete',
        upload: 'after.png waiting-for-connection',
      };
      expect(trail(rig)).toContain(expected[operation]);
      if (operation !== 'delete')
        expect(rig.read('after.png')).toEqual(bytes(operation === 'rename' ? 103 : 104, 100));
    },
  );

  test.each([
    {
      failure: 'refused transport',
      respond: () => Promise.reject(refusedAssetRequest()),
      expectedListings: 1,
    },
    {
      failure: 'an upload timeout',
      respond: () => Promise.reject(new DOMException('signal timed out', 'TimeoutError')),
      expectedListings: 1,
    },
    {
      failure: 'a 5xx-shaped rejection',
      respond: () => Promise.reject(new Error('asset request failed: 503 unavailable')),
      expectedListings: 1,
    },
    {
      failure: 'an HTTP 503 response',
      respond: () => new Response(null, { status: 503 }),
      expectedListings: 0,
    },
  ])(
    'bounds listings across concurrent asset failures with $failure',
    async ({ respond, expectedListings }) => {
      useFakeClock();
      const files = ['alpha.png', 'bravo.png', 'charlie.png'];
      const retryDelayMs = 1_000;
      const requests: { method: string; path: string; body: unknown }[] = [];
      const firstRequests = Promise.withResolvers<void>();
      const rig = createRig({
        backoffMs: [retryDelayMs],
        widths: { fetch: 8, upload: files.length, path: 4 },
        http: createAssetHttp(
          assetBrainUrl,
          async (input, init) => {
            const request = new Request(input, init);
            requests.push({
              method: request.method,
              path: new URL(request.url).pathname,
              body: await request.json(),
            });
            await firstRequests.promise;
            return respond();
          },
          SILENT,
          { channel: 'desktop_daemon' },
        ),
      });

      await rig.start();
      for (const file of files) rig.write(file, bytes(104, 100));
      rig.lane.touch(files.map(rel));
      const expectedRequests = files.map((name) => ({
        method: 'POST',
        path: uploadRoute,
        body: expect.objectContaining({ target: expect.objectContaining({ kind: 'new', name }) }),
      }));
      try {
        await elapse(STABILITY_MS);
        await yieldUntil(
          () => requests.length === files.length,
          'the concurrent uploads did not start',
        );
        expect(requests).toEqual(expect.arrayContaining(expectedRequests));
      } finally {
        firstRequests.resolve();
      }
      await rig.drain();
      await rig.tick();
      await elapse(retryDelayMs);
      await rig.drain();

      expect(requests.slice(files.length)).toEqual(expect.arrayContaining(expectedRequests));
      expect(rig.listingRequests).toBe(expectedListings);
    },
  );

  test.each([
    { boundary: 'a successful recovery listing', recovered: true },
    { boundary: 'a quiet listing interval', recovered: false },
  ])(
    'requests one listing for the next Finder rename and delete after $boundary',
    async ({ recovered }) => {
      useFakeClock();
      const cadenceMs = 60_000;
      const firstRename = 'snapshot of first.png and first-renamed.png';
      const requests: string[] = [];
      const rig = createRig({
        listingRefreshIntervalMs: () => cadenceMs,
        http: refusingCloud(requests),
      });
      rig.seedSettled('first.png', bytes(105, 100));
      rig.seedSettled('second.png', bytes(106, 100));
      const deleted = rig.seedSettled('deleted.png', bytes(107, 100));
      await rig.start();

      renameSync(join(rig.folder, 'first.png'), join(rig.folder, 'first-renamed.png'));
      rig.lane.touch([rel('first.png'), rel('first-renamed.png')], [rel('first.png')]);
      await elapse(STABILITY_MS);
      await rig.drain();
      expect(requests).toEqual([firstRename]);
      expect(rig.listingRequests).toBe(1);
      const firstRequestAt = Date.now();
      if (recovered) {
        await rig.schedule(() => rig.lane.tick(null));
        expect(trail(rig)).toContain('first-renamed.png pending-rename');
      }

      renameSync(join(rig.folder, 'first-renamed.png'), join(rig.folder, 'first.png'));
      rig.lane.touch([rel('first.png'), rel('first-renamed.png')], [rel('first-renamed.png')]);
      await rig.tick();
      await rig.drain();
      if (recovered) {
        expect(trail(rig)).toContain('first-renamed.png gone');
      } else {
        await elapse(cadenceMs);
        await rig.drain();
      }
      expect(requests).toEqual([firstRename]);

      renameSync(join(rig.folder, 'second.png'), join(rig.folder, 'second-renamed.png'));
      rmSync(join(rig.folder, 'deleted.png'));
      rig.lane.touch(
        [rel('second.png'), rel('second-renamed.png'), rel('deleted.png')],
        [rel('second.png'), rel('deleted.png')],
      );
      await elapse(STABILITY_MS);
      await rig.drain();
      await elapse(PAIR_WINDOW_MS);
      await rig.drain();

      if (recovered) expect(Date.now() - firstRequestAt).toBeLessThan(cadenceMs);
      expect(requests.slice(1).sort()).toEqual([
        `snapshot of asset ${deleted.assetId}`,
        'snapshot of second.png and second-renamed.png',
      ]);
      expect(rig.listingRequests).toBe(2);
      await rig.schedule(() => rig.lane.tick(null));
      expect(trail(rig)).toEqual(
        expect.arrayContaining(['second-renamed.png pending-rename', 'deleted.png pending-delete']),
      );
    },
  );

  const SAME_NAME = {
    'case-sensitive': (entry: string, name: string) => entry === name,
    'case-insensitive': (entry: string, name: string) => entry.toLowerCase() === name.toLowerCase(),
  } as const;

  test('an offline rename reports the cloud spelling of a source listed under another case', async () => {
    useFakeClock();
    const rig = createRig();
    const before = rel('résumé.pdf');
    const listed = rel(offlineRenameEvent.status.from);
    const after = rel(offlineRenameEvent.relPath);
    const record = rig.seedSettled(before, bytes(104, 100));
    rig.cloud.renameRecord(record.assetId, listed);
    rig.custody.adoptCloudSpelling(WS, record.assetId, listed);

    renameSync(join(rig.folder, before), join(rig.folder, after));
    rig.lane.touch([before, after], [before]);
    await rig.schedule(() => rig.lane.tick(null));

    expect(rig.events).toContainEqual(offlineRenameEvent);
  });

  test('a file the cloud lists under another Unicode normalization stays eligible for a document handoff', () => {
    const rig = createRig();
    const local = rel('résumé.ts');
    const record = rig.seedSettled(local, bytes(104, 100));
    const adopted = rig.custody.adoptCloudSpelling(
      WS,
      record.assetId,
      rel('re\u0301sume\u0301.ts'),
    );
    if (adopted === null) throw new Error('the settlement did not take the cloud spelling');
    const document = { documentPath: 'résumé.ts', relPath: 'résumé.ts' };

    expect(
      storedFilesReplacedByDocuments([adopted], new Set(), {
        assets: [],
        uploads: [],
        documents: [document],
      }),
    ).toEqual([{ settlement: adopted, ...document }]);
  });

  test('an offline rename stays pending while the cloud retries and applies the new name', async () => {
    useFakeClock();
    const rig = createRig({ backoffMs: [STABILITY_MS] });
    const before = rel('before.png');
    const after = rel('after.png');
    rig.seedSettled(before, bytes(104, 100));
    await rig.start();
    renameSync(join(rig.folder, before), join(rig.folder, after));
    rig.lane.touch([before, after], [before]);
    await rig.schedule(() => rig.lane.tick(null));
    const pending = ['after.png pending-rename'];
    expect(trail(rig)).toEqual(pending);

    const rename = rig.cloud.renamePath.bind(rig.cloud);
    const release = Promise.withResolvers<void>();
    vi.spyOn(rig.cloud, 'renamePath')
      .mockResolvedValueOnce({ kind: 'transient' })
      .mockImplementation(async (from, to) => {
        await release.promise;
        return rename(from, to);
      });
    try {
      await rig.tick();
      await rig.drainTransfers();
      expect(rig.tap.count('renamePath')).toBe(1);
      expect(trail(rig)).toEqual(pending);
      await elapse(STABILITY_MS);
      await yieldUntil(
        () => rig.tap.count('renamePath') === 2,
        'the cloud rename was never retried',
      );
      expect(rig.cloud.listing().map((record) => record.path)).toEqual([before]);
      expect(trail(rig)).toEqual(pending);
    } finally {
      release.resolve();
    }
    await rig.drainTransfers();
    expect(rig.cloud.listing().map((record) => record.path)).toEqual([after]);
    rig.lane.touch([after]);
    await elapse(STABILITY_MS);
    await rig.drain();
    expect(trail(rig).filter((line) => line.startsWith('after.png '))).toEqual(pending);
    await rig.schedule(() => rig.lane.tick(null));
    expect(trail(rig).filter((line) => line.startsWith('after.png '))).toEqual(pending);
    await rig.tick();
    expect(trail(rig).filter((line) => line.startsWith('after.png '))).toEqual([
      ...pending,
      'after.png gone',
    ]);
  });

  test('a second offline rename after an acknowledged one leaves one pending rename, from the name the listing last showed', async () => {
    useFakeClock();
    const rig = createRig();
    const before = rel('before.png');
    const middle = rel('middle.png');
    const after = rel('after.png');
    rig.seedSettled(before, bytes(104, 100));
    await rig.start();
    const statuses = () => trail(rig).filter((line) => !line.startsWith('renamed '));
    renameSync(join(rig.folder, before), join(rig.folder, middle));
    rig.lane.touch([before, middle], [before]);
    await rig.schedule(() => rig.lane.tick(null));
    await rig.tick();
    await rig.drainTransfers();
    expect(rig.cloud.listing().map((record) => record.path)).toEqual([middle]);
    await rig.schedule(() => rig.lane.tick(null));
    expect(statuses()).toEqual(['middle.png pending-rename']);

    renameSync(join(rig.folder, middle), join(rig.folder, after));
    rig.lane.touch([middle, after], [middle]);
    await rig.schedule(() => rig.lane.tick(null));
    expect(statuses()).toEqual([
      'middle.png pending-rename',
      'after.png pending-rename',
      'middle.png gone',
    ]);
    expect(
      rig.events.findLast((event) => event.kind === 'upload-status' && event.relPath === after),
    ).toMatchObject({
      kind: 'upload-status',
      relPath: after,
      status: { kind: 'pending-rename', from: before },
    });

    await rig.tick();
    await rig.drainTransfers();
    expect(rig.cloud.listing().map((record) => record.path)).toEqual([after]);
    expect(trail(rig).filter((line) => line.startsWith('after.png '))).toEqual([
      'after.png pending-rename',
    ]);
    await rig.tick();
    expect(trail(rig).filter((line) => line.startsWith('after.png '))).toEqual([
      'after.png pending-rename',
      'after.png gone',
    ]);
  });

  test('an offline rename lost to a cloud rename stops showing as pending once the file takes the cloud name', async () => {
    useFakeClock();
    const rig = createRig();
    const before = rel('before.png');
    const mine = rel('mine.png');
    const record = rig.seedSettled(before, bytes(104, 100));
    await rig.start();
    renameSync(join(rig.folder, before), join(rig.folder, mine));
    rig.lane.touch([before, mine], [before]);
    await rig.schedule(() => rig.lane.tick(null));
    expect(trail(rig)).toEqual(['mine.png pending-rename']);

    rig.cloud.renameRecord(record.assetId, 'theirs.png');
    await rig.settle();

    expect(rig.files()).toEqual(['theirs.png']);
    expect(rig.cloud.renames).toEqual([]);
    expect(trail(rig)).toEqual([
      'mine.png pending-rename',
      'mine.png gone',
      'renamed mine.png theirs.png',
    ]);
  });

  test('an offline rename lost to a cloud rename onto an occupied name stops showing as pending', async () => {
    useFakeClock();
    const rig = createRig();
    const before = rel('before.png');
    const mine = rel('mine.png');
    const record = rig.seedSettled(before, bytes(104, 100));
    await rig.start();
    renameSync(join(rig.folder, before), join(rig.folder, mine));
    writeFileSync(join(rig.folder, 'theirs.png'), bytes(105, 100));
    rig.lane.touch([before, mine], [before]);
    await rig.schedule(() => rig.lane.tick(null));
    expect(trail(rig)).toContain('mine.png pending-rename');

    rig.cloud.renameRecord(record.assetId, 'theirs.png');
    rig.lane.touch([rel('theirs.png')]);
    await rig.settle();

    expect(rig.notices).toContainEqual({
      reason: 'asset-rename-target-occupied',
      relPath: 'theirs.png',
      detail: 'mine.png',
    });
    expect(rig.cloud.renames).toEqual([]);
    expect(trail(rig).filter((line) => line.startsWith('mine.png '))).toEqual([
      'mine.png pending-rename',
      'mine.png gone',
    ]);
  });

  test('an offline rename lost to an occupied name stays retired after the next offline scan and reconnect', async () => {
    useFakeClock();
    const rig = createRig();
    const before = rel('before.png');
    const mine = rel('mine.png');
    const record = rig.seedSettled(before, bytes(104, 100));
    await rig.start();
    renameSync(join(rig.folder, before), join(rig.folder, mine));
    writeFileSync(join(rig.folder, 'theirs.png'), bytes(105, 100));
    rig.lane.touch([before, mine], [before]);
    await rig.schedule(() => rig.lane.tick(null));
    rig.cloud.renameRecord(record.assetId, 'theirs.png');
    rig.lane.touch([rel('theirs.png')]);
    await rig.settle();

    rig.lane.touch([mine]);
    await rig.schedule(() => rig.lane.tick(null));
    rig.lane.touch([mine]);
    await rig.settle();

    expect(rig.cloud.renames).toEqual([]);
    expect(rig.notices.filter(({ reason }) => reason === 'asset-rename-target-occupied')).toEqual([
      { reason: 'asset-rename-target-occupied', relPath: 'theirs.png', detail: 'mine.png' },
    ]);
    expect(trail(rig).filter((line) => line.startsWith('mine.png '))).toEqual([
      'mine.png pending-rename',
      'mine.png gone',
    ]);
  });

  test('an offline rename put back while still offline is no longer reported as pending', async () => {
    useFakeClock();
    const rig = createRig();
    const before = rel('before.png');
    const after = rel('after.png');
    rig.seedSettled(before, bytes(104, 100));
    await rig.start();
    renameSync(join(rig.folder, before), join(rig.folder, after));
    rig.lane.touch([before, after], [before]);
    await rig.schedule(() => rig.lane.tick(null));
    expect(trail(rig)).toEqual(['after.png pending-rename']);

    renameSync(join(rig.folder, after), join(rig.folder, before));
    rig.lane.touch([before, after], [after]);
    await rig.schedule(() => rig.lane.tick(null));
    expect(trail(rig)).toEqual(['after.png pending-rename', 'after.png gone']);
    expect(rig.cloud.renames).toEqual([]);
  });

  function namingRig(filesystem: keyof typeof SAME_NAME): Rig {
    const sameName = SAME_NAME[filesystem];
    let folder = '';
    const rig = createRig({
      fs: {
        ...defaultAssetLaneFs,
        async lstat(absPath) {
          if (dirname(absPath) !== folder) return defaultAssetLaneFs.lstat(absPath);
          const entry = (await defaultAssetLaneFs.entries(folder))?.find((name) =>
            sameName(name, basename(absPath)),
          );
          return entry === undefined
            ? { kind: 'absent' }
            : defaultAssetLaneFs.lstat(join(folder, entry));
        },
      },
    });
    folder = rig.folder;
    return rig;
  }

  test.each(Object.keys(SAME_NAME) as (keyof typeof SAME_NAME)[])(
    'an undone case-only rename stays cleared across later offline passes (%s)',
    async (filesystem) => {
      useFakeClock();
      const rig = namingRig(filesystem);
      const before = rel('photo.png');
      const after = rel('Photo.png');
      rig.seedSettled(before, bytes(104, 100));

      renameSync(join(rig.folder, before), join(rig.folder, after));
      rig.lane.touch([before, after], [before]);
      await rig.schedule(() => rig.lane.tick(null));
      expect(trail(rig)).toEqual(['Photo.png pending-rename']);

      renameSync(join(rig.folder, after), join(rig.folder, before));
      rig.lane.touch([before, after], [after]);
      await rig.schedule(() => rig.lane.tick(null));
      expect(trail(rig)).toEqual(['Photo.png pending-rename', 'Photo.png gone']);

      await rig.schedule(() => rig.lane.tick(null));
      expect(trail(rig)).toEqual(['Photo.png pending-rename', 'Photo.png gone']);
    },
  );

  test('the first online observation clears a case-only rename undone on a case-insensitive disk', async () => {
    useFakeClock();
    const rig = namingRig('case-insensitive');
    const before = rel('photo.png');
    const after = rel('Photo.png');
    rig.seedSettled(before, bytes(104, 100));
    renameSync(join(rig.folder, before), join(rig.folder, after));
    rig.lane.touch([before, after], [before]);
    await rig.schedule(() => rig.lane.tick(null));
    expect(trail(rig)).toEqual(['Photo.png pending-rename']);

    renameSync(join(rig.folder, after), join(rig.folder, before));
    rig.lane.touch([before, after], [after]);
    await rig.tick();
    expect(trail(rig)).toEqual(['Photo.png pending-rename', 'Photo.png gone']);
    expect(rig.cloud.renames).toEqual([]);
  });

  test('a synced file put back unchanged while offline is no longer reported as a pending delete', async () => {
    useFakeClock();
    const rig = createRig();
    const path = rel('photo.png');
    rig.seedSettled(path, bytes(106, 100));
    const aside = join(dirname(rig.custodyPath), 'photo.png');

    renameSync(join(rig.folder, path), aside);
    rig.lane.touch([path], [path]);
    await rig.schedule(() => rig.lane.tick(null));
    expect(trail(rig)).toEqual(['photo.png pending-delete']);

    renameSync(aside, join(rig.folder, path));
    rig.lane.touch([path]);
    await rig.schedule(() => rig.lane.tick(null));
    expect(trail(rig)).toEqual(['photo.png pending-delete', 'photo.png gone']);
  });

  test('a synced file deleted offline is deleted in the cloud once its pairing window passes after reconnect, with nothing else waking the lane', async () => {
    useFakeClock();
    const rig = createRig();
    const path = rel('photo.png');
    rig.seedSettled(path, bytes(107, 100));
    await rig.start();
    await rig.settle();

    rmSync(join(rig.folder, path));
    rig.lane.touch([path], [path]);
    await rig.schedule(() => rig.lane.tick(null));
    expect(trail(rig)).toEqual(['photo.png pending-delete']);

    await rig.tick();
    await rig.drain();
    expect(trail(rig)).toEqual(['photo.png pending-delete']);
    expect(rig.cloud.deletes).toEqual([]);

    const release = Promise.withResolvers<void>();
    const remove = rig.cloud.deletePath.bind(rig.cloud);
    vi.spyOn(rig.cloud, 'deletePath').mockImplementation(async (path) => {
      await release.promise;
      return remove(path);
    });
    try {
      await elapse(PAIR_WINDOW_MS);
      await yieldUntil(() => rig.tap.count('deletePath') > 0, 'the pending delete was never sent');
      expect(rig.cloud.byPath(path)).not.toBeNull();
      expect(trail(rig)).toEqual(['photo.png pending-delete']);
    } finally {
      release.resolve();
    }
    await rig.drain();
    expect(rig.cloud.deletes).toEqual(['photo.png']);
    await rig.schedule(() => rig.lane.tick(null));
    expect(trail(rig)).toEqual(['photo.png pending-delete']);
    await rig.tick();
    expect(trail(rig)).toEqual(['photo.png pending-delete', 'photo.png gone']);
  });

  test('an offline delete lost to a cloud replacement whose copy fails its check stops showing as pending', async () => {
    useFakeClock();
    const rig = createRig();
    const path = rel('photo.png');
    const record = rig.seedSettled(path, bytes(107, 100));
    await rig.start();
    await rig.settle();

    rmSync(join(rig.folder, path));
    rig.lane.touch([path], [path]);
    await rig.schedule(() => rig.lane.tick(null));
    expect(trail(rig)).toEqual(['photo.png pending-delete']);

    rig.cloud.overwrite(record.assetId, bytes(108, 100));
    rig.cloud.fetchGate = async () => ({ kind: 'serve', bytes: bytes(109, 100), etag: null });
    await elapse(PAIR_WINDOW_MS);
    await rig.settle({ until: () => rig.custody.holds(WS).length === 1 });
    await rig.tick();
    await rig.drain();

    expect(rig.custody.holds(WS).map((hold) => [hold.subject, hold.reason])).toEqual([
      [{ kind: 'asset', assetId: record.assetId }, 'cloud-copy-damaged'],
    ]);
    expect(rig.cloud.deletes).toEqual([]);
    expect(rig.files()).toEqual([]);
    expect(trail(rig)).toEqual(['photo.png pending-delete', 'photo.png gone']);
  });

  test('an offline delete given up for a restore whose copy fails its check stays retired after the next offline scan and reconnect', async () => {
    useFakeClock();
    const rig = createRig();
    const path = rel('photo.png');
    const record = rig.seedSettled(path, bytes(107, 100));
    await rig.start();
    await rig.settle();

    rmSync(join(rig.folder, path));
    rig.lane.touch([path], [path]);
    await rig.schedule(() => rig.lane.tick(null));
    rig.cloud.overwrite(record.assetId, bytes(108, 100));
    rig.cloud.fetchGate = async () => ({ kind: 'serve', bytes: bytes(109, 100), etag: null });
    await elapse(PAIR_WINDOW_MS);
    await rig.settle({ until: () => rig.custody.holds(WS).length === 1 });
    await rig.tick();
    await rig.drain();

    rig.lane.touch([path]);
    await rig.schedule(() => rig.lane.tick(null));
    rig.lane.touch([path]);
    await rig.tick();
    await rig.drain();

    expect(rig.cloud.deletes).toEqual([]);
    expect(trail(rig)).toEqual(['photo.png pending-delete', 'photo.png gone']);
  });

  test('deleting a file offline again after the cloud restored it under the same name shows as pending', async () => {
    useFakeClock();
    const rig = createRig();
    const path = rel('photo.png');
    const replacement = bytes(111, 100);
    const record = rig.seedSettled(path, bytes(110, 100));
    await rig.start();
    await rig.settle();

    rmSync(join(rig.folder, path));
    rig.lane.touch([path], [path]);
    await rig.schedule(() => rig.lane.tick(null));
    rig.cloud.overwrite(record.assetId, replacement);
    await elapse(PAIR_WINDOW_MS);
    await rig.settle({ until: () => rig.files().includes(path) });
    await rig.settle();
    expect(hex(rig.read(path))).toBe(hex(replacement));
    expect(rig.custody.byAssetId(WS, record.assetId)?.hints).toEqual(rig.hintsOf(path));
    expect(trail(rig)).toEqual(['photo.png pending-delete', 'photo.png gone']);

    rmSync(join(rig.folder, path));
    rig.lane.touch([path], [path]);
    await rig.schedule(() => rig.lane.tick(null));

    expect(trail(rig)).toEqual([
      'photo.png pending-delete',
      'photo.png gone',
      'photo.png pending-delete',
    ]);
  });

  test('an offline delete lost to a cloud rename onto a name this computer refuses stops showing as pending', async () => {
    useFakeClock();
    const rig = createRig();
    const path = rel('photo.png');
    const record = rig.seedSettled(path, bytes(107, 100));
    await rig.start();
    await rig.settle();

    rmSync(join(rig.folder, path));
    rig.lane.touch([path], [path]);
    await rig.schedule(() => rig.lane.tick(null));
    expect(trail(rig)).toEqual(['photo.png pending-delete']);

    const outside = join(dirname(rig.custodyPath), 'outside');
    mkdirSync(outside);
    symlinkSync(outside, join(rig.folder, 'out'));
    rig.cloud.renameRecord(record.assetId, 'out/photo.png');
    await elapse(PAIR_WINDOW_MS);
    await rig.settle({ until: () => rig.custody.holds(WS).length === 1 });

    expect(rig.custody.holds(WS).map((hold) => [hold.subject, hold.reason])).toEqual([
      [{ kind: 'asset', assetId: record.assetId }, 'name-refused'],
    ]);
    expect(rig.cloud.deletes).toEqual([]);
    expect(rig.files()).toEqual(['out']);
    expect(trail(rig)).toEqual(['photo.png pending-delete', 'photo.png gone']);
  });

  test('a settled file reports nothing offline, and an offline pass leaves a held file alone', async () => {
    useFakeClock();
    const rig = createRig();
    rig.seedSettled('kept.png', bytes(103, 100));
    rig.write('bad.png', bytes(104, 100));
    rig.cloud.refuse('bad.png', { kind: 'too-large' });
    await firstAttempt(rig);
    await rig.settle();
    rig.lane.touch([rel('kept.png'), rel('bad.png')]);

    await rig.schedule(() => rig.lane.tick(null));

    expect(trail(rig)).toEqual(['bad.png settling', 'bad.png held too-large']);
  });

  test('a file removed before its create reports it is gone', async () => {
    useFakeClock();
    const rig = createRig();
    rig.write('photo.png', bytes(105, 100));
    await rig.start();
    expect(trail(rig)).toEqual(['photo.png settling']);

    rmSync(join(rig.folder, 'photo.png'));
    rig.lane.touch([rel('photo.png')]);
    await rig.settle();

    expect(trail(rig)).toEqual(['photo.png settling', 'photo.png gone']);
    expect(rig.cloud.uploads).toEqual([]);
  });

  test('a file that matches a listed record settles without an upload and reports the settle', async () => {
    useFakeClock();
    const rig = createRig();
    const P = bytes(106, 80);
    rig.cloud.seed('photo.png', P);
    rig.write('photo.png', P);

    await rig.start();
    await rig.settle();

    expect(rig.cloud.uploads).toEqual([]);
    expect(trail(rig)).toEqual(['photo.png settling', 'photo.png settled photo.png']);
  });
});

describe('AssetLane upload-now', () => {
  function handOver(rig: Rig, relPath: string): void {
    rig.handOverPending = true;
    rig.lane.uploadNow({
      relPath: rel(relPath),
      sha256: sha256Bytes(rig.read(relPath)),
      hints: rig.hintsOf(relPath),
    });
  }

  function statuses(rig: Rig, relPath: string): string[] {
    return rig.events.flatMap((event) =>
      event.kind === 'upload-status' && event.relPath === relPath ? [event.status.kind] : [],
    );
  }

  test('a file the app wrote and handed over is created without the settle wait or a digest read', async () => {
    useFakeClock();
    const rig = createRig();
    await rig.start();
    const data = bytes(120, 3_000);
    rig.write('drop.png', data);
    let readsBeforeCreate: string[] | null = null;
    rig.tap.onHit = (op) => {
      if (op === 'createUpload') readsBeforeCreate ??= [...rig.tap.reads];
    };

    handOver(rig, 'drop.png');
    await elapse(0);
    await rig.drain();

    expect(rig.cloud.uploads.map((upload) => [upload.name, upload.outcome])).toEqual([
      ['drop.png', 'stored'],
    ]);
    expect(readsBeforeCreate).toEqual(['drop.png']);
    expect(statuses(rig, 'drop.png')).toEqual(['uploading']);
    expect(rig.custody.settlements(WS).map((row) => [row.relPath, row.sha256])).toEqual([
      ['drop.png', sha256Bytes(data)],
    ]);
  });

  test('a hand-over counts its first pending upload as settling before create', async () => {
    useFakeClock();
    const rig = createRig();
    await rig.start();
    rig.write('drop.png', bytes(120, 3_000));

    const from = counterAdds.length;
    const statesAtCreate: Attributes[][] = [];
    rig.tap.onHit = (op) => {
      if (op === 'createUpload') {
        statesAtCreate.push(
          counterAdds
            .slice(from)
            .filter((add) => add.name === 'ok.daemon.asset.upload_states_total')
            .map((add) => add.attrs),
        );
      }
    };

    handOver(rig, 'drop.png');
    await elapse(0);
    await rig.drain();

    expect(rig.cloud.uploads.map(({ name, outcome }) => [name, outcome])).toEqual([
      ['drop.png', 'stored'],
    ]);
    expect(statesAtCreate).toEqual([[{ state: 'settling' }]]);
  });

  test('a handed-over file whose bytes stopped matching the hand-off digest stays held as damaged while it sits unchanged, and uploads once it is replaced', async () => {
    useFakeClock();
    const rig = createRig();
    await rig.start();
    const addedAtSeconds = 1_790_000_000;
    const abs = join(rig.folder, 'drop.png');
    const good = bytes(122, 3_000);
    rig.write('drop.png', good);
    utimesSync(abs, addedAtSeconds, addedAtSeconds);
    const recorded = rig.hintsOf('drop.png');
    const damaged = Uint8Array.from(good);
    damaged.fill(0, 256);
    writeFileSync(abs, damaged);
    utimesSync(abs, addedAtSeconds, addedAtSeconds);
    expect(rig.hintsOf('drop.png')).toEqual(recorded);

    rig.lane.uploadNow({ relPath: rel('drop.png'), sha256: sha256Bytes(good), hints: recorded });
    await elapse(0);
    await rig.drain();
    expect(rig.custody.holds(WS).map((hold) => hold.reason)).toEqual(['local-copy-damaged']);

    for (let round = 0; round < 5; round++) {
      await elapse(STABILITY_MS * 4);
      await rig.tick();
      await rig.drain();
    }
    expect(rig.custody.holds(WS).map((hold) => hold.reason)).toEqual(['local-copy-damaged']);
    expect(rig.tap.count('createUpload')).toBe(0);

    const replaced = bytes(123, 3_100);
    rig.write('drop.png', replaced);
    await rig.settle({ until: () => rig.cloud.uploads.length > 0 });
    expect(rig.cloud.uploads.map((upload) => hex(upload.bytes))).toEqual([hex(replaced)]);
    expect(rig.custody.holds(WS)).toEqual([]);
  });

  test('a staged drop that took the name of a file whose drain a crash interrupted is created on the very first tick after the restart', async () => {
    useFakeClock();
    const rig = createRig({ mode: 'upload-only' });
    const later = bytes(128, 3_000);
    rig.write('shot.png', later);
    rig.custody.markDrain(WS, {
      relPath: rel('shot.png'),
      hints: { ...rig.hintsOf('shot.png'), size: 1 },
      markedMs: T,
    });
    handOver(rig, 'shot.png');

    await rig.tick();
    await rig.drainTransfers();

    expect(rig.custody.drainMarks(WS)).toEqual([]);
    expect(rig.cloud.calls).toEqual(['create shot.png']);
    expect(rig.custody.uploads(WS).map((row) => [row.relPath, row.sha256])).toEqual([
      ['shot.png', sha256Bytes(later)],
    ]);
  });

  test('a hand-over while offline waits for connection, and the time to its create request is recorded once', async () => {
    useFakeClock();
    spanExporter.reset();
    const rig = createRig();
    await rig.schedule(() => rig.lane.tick(null));
    rig.write('drop.png', bytes(121, 3_000));

    handOver(rig, 'drop.png');
    await elapse(0);
    await rig.drain();
    expect(statuses(rig, 'drop.png')).toEqual(['waiting-for-connection']);
    expect(rig.cloud.uploads).toEqual([]);

    await elapse(5_000);
    await rig.tick();
    await rig.drain();
    await rig.settle();

    expect(rig.cloud.uploads.map((upload) => [upload.name, upload.outcome])).toEqual([
      ['drop.png', 'stored'],
    ]);
    expect(
      spanExporter
        .getFinishedSpans()
        .filter((span) => span.name === 'daemon.asset.upload_nudge')
        .map((span) => [span.attributes, hrTimeToMilliseconds(span.duration)]),
    ).toEqual([[{ 'asset.nudge.outcome': 'create-sent' }, 5_000]]);
  });

  test('a hand-over that arrives before the file is visible keeps its seed until the file shows up', async () => {
    useFakeClock();
    const rig = createRig();
    await rig.start();
    rig.write('drop.png', bytes(122, 3_000));
    const parked = join(rig.folder, '..', `${basename(rig.folder)}-parked.png`);
    handOver(rig, 'drop.png');
    renameSync(join(rig.folder, 'drop.png'), parked);
    await elapse(0);
    await rig.drain();
    expect(rig.cloud.uploads).toEqual([]);

    renameSync(parked, join(rig.folder, 'drop.png'));
    rig.lane.touch([rel('drop.png')]);
    await elapse(STABILITY_MS);
    await rig.drain();
    for (let step = 0; step < 20 && rig.cloud.uploads.length === 0; step++) {
      await elapse(1);
      await rig.drain();
    }

    expect(rig.cloud.uploads.map((upload) => [upload.name, upload.outcome])).toEqual([
      ['drop.png', 'stored'],
    ]);
    expect(statuses(rig, 'drop.png')).toEqual(['uploading']);
  });

  test('a file edited after the hand-over goes through the settle wait and a fresh digest', async () => {
    useFakeClock();
    spanExporter.reset();
    const rig = createRig();
    await rig.start();
    rig.write('drop.png', bytes(123, 3_000));
    handOver(rig, 'drop.png');
    const edited = bytes(124, 3_100);
    rig.write('drop.png', edited);

    await elapse(0);
    await rig.drain();
    expect(rig.cloud.uploads).toEqual([]);
    await rig.settle();

    expect(statuses(rig, 'drop.png')[0]).toBe('settling');
    expect(rig.cloud.pathsToSha()).toEqual({ 'drop.png': sha256Bytes(edited) });
    expect(
      spanExporter
        .getFinishedSpans()
        .filter((span) => span.name === 'daemon.asset.upload_nudge')
        .map((span) => span.attributes),
    ).toEqual([{ 'asset.nudge.outcome': 'changed' }]);
  });

  test('a hand-over for a file already in sync uploads nothing, tells main the file is settled, and is recorded as already synced', async () => {
    useFakeClock();
    spanExporter.reset();
    const rig = createRig();
    rig.seedSettled('kept.png', bytes(125, 200));
    await rig.start();
    await rig.settle();
    const eventsBeforeHandOver = rig.events.length;

    handOver(rig, 'kept.png');
    await elapse(0);
    await rig.drain();

    expect(rig.cloud.uploads).toEqual([]);
    expect(rig.events.slice(eventsBeforeHandOver)).toEqual([
      { kind: 'upload-settled', relPath: 'kept.png', finalPath: 'kept.png' },
    ]);
    expect(
      spanExporter
        .getFinishedSpans()
        .filter((span) => span.name === 'daemon.asset.upload_nudge')
        .map((span) => span.attributes),
    ).toEqual([{ 'asset.nudge.outcome': 'already-synced' }]);
  });

  test('a hand-over while cloud storage is full reports the pause, then uploads once space frees up', async () => {
    useFakeClock();
    const rig = createRig();
    rig.write('folder.png', bytes(126, 300));
    rig.cloud.refuse('folder.png', { kind: 'storage-full' });
    await rig.start();
    await elapse(STABILITY_MS);
    await rig.tick();
    await rig.drain();
    rig.write('drop.png', bytes(127, 300));

    handOver(rig, 'drop.png');
    await elapse(0);
    await rig.drain();

    expect(
      rig.events.flatMap((event) =>
        event.kind === 'upload-status' && event.relPath === 'drop.png' ? [event.status] : [],
      ),
    ).toEqual([{ kind: 'leg-paused', cause: 'storage-full' }]);
    expect(rig.cloud.uploads.map((upload) => upload.name)).toEqual(['folder.png']);

    await elapse(LADDER_MS[0] ?? 0);
    await rig.settle();
    expect(Object.keys(rig.cloud.pathsToSha()).sort()).toEqual(['drop.png', 'folder.png']);
    expect(statuses(rig, 'drop.png')).toEqual(['leg-paused', 'retrying']);
  });
});

describe('AssetLane reconnected', () => {
  test('a create that failed for want of a connection is retried at once, while a cloud-answered failure keeps its backoff', async () => {
    useFakeClock();
    const rig = createRig();
    rig.write('offline.png', bytes(130, 300));
    rig.write('erroring.png', bytes(131, 300));
    const unreachable = { kind: 'transient', unreachable: true } as const;
    rig.cloud.refuse('offline.png', unreachable, unreachable);
    rig.cloud.refuse('erroring.png', { kind: 'transient' }, { kind: 'transient' });
    await rig.start();
    await elapse(STABILITY_MS);
    await rig.tick();
    await rig.drain();
    await elapse(2_500);
    await rig.tick();
    await rig.drain();
    const outcomes = (name: string): string[] =>
      rig.cloud.uploads.filter((upload) => upload.name === name).map((upload) => upload.outcome);
    expect([outcomes('offline.png'), outcomes('erroring.png')]).toEqual([
      ['transient', 'transient'],
      ['transient', 'transient'],
    ]);

    const reconnectedAt = Date.now();
    rig.lane.reconnected();
    for (let step = 0; step < 20 && !outcomes('offline.png').includes('stored'); step++) {
      await elapse(1);
      await rig.drain();
    }

    expect([outcomes('offline.png'), outcomes('erroring.png')]).toEqual([
      ['transient', 'transient', 'stored'],
      ['transient', 'transient'],
    ]);
    expect(Date.now() - reconnectedAt).toBeLessThan(STABILITY_MS);
  });
});

const ABSENT_DROP = '0'.repeat(64) as Sha256Hex;

function dropDigest(rig: Rig, relPath: string): Sha256Hex {
  return rig.files().includes(relPath) ? sha256Bytes(rig.read(relPath)) : ABSENT_DROP;
}

function dropHints(rig: Rig, relPath: string): StatHints | null {
  return rig.files().includes(relPath) ? rig.hintsOf(relPath) : null;
}

function recordedDigest(rig: Rig, relPath: string): Sha256Hex {
  const recorded = rig.custody.linksOf(WS, pathFold(relPath))[0];
  if (recorded === undefined) throw new Error(`no link record at ${relPath}`);
  return recorded.sha256;
}

describe('AssetLane link fixes', () => {
  const linkFixAdds = (from: number) =>
    counterAdds
      .slice(from)
      .filter((add) => add.name === 'ok.daemon.asset.link_fixes_total')
      .map((add) => add.attrs);

  function recordDrop(rig: Rig, relPath: string, documentPaths: readonly string[]): void {
    const sha256 = dropDigest(rig, relPath);
    const localHints = dropHints(rig, relPath);
    for (const [index, documentPath] of documentPaths.entries()) {
      rig.custody.recordLink(WS, {
        relPath: rel(relPath),
        documentPath,
        createdMs: index + 1,
        sha256,
        ...(localHints === null ? {} : { localHints }),
      });
    }
  }

  function allLinks(rig: Rig): string[] {
    return rig.store.assets
      .pendingLinkFixes(WS)
      .map((link) => `${link.relPath} ${link.documentPath} -> ${link.fix?.to}`);
  }

  test.each([
    ['image.png', 'pasted-20260922-130405.png', 'naming'],
    ['shot.png', 'shot-1.png', 'suffix-walk'],
  ])(
    'a drop at %s the cloud reserves as %s has exactly its recorded pages rewritten there, counted as %s',
    async (local, reserved, trigger) => {
      useFakeClock();
      const from = counterAdds.length;
      const rig = createRig({ mode: 'upload-only' });
      rig.cloud.nameAs(local, reserved);
      rig.cloud.pages.set('notes', [local]);
      rig.cloud.pages.set('other', [local]);
      rig.write(local, bytes(40, 90));
      recordDrop(rig, local, ['notes']);

      rig.lane.touch([rel(local)]);
      await rig.settle();

      expect(rig.cloud.linkRewrites).toEqual([
        { from: local, to: reserved, documentPaths: ['notes'] },
      ]);
      expect(Object.fromEntries(rig.cloud.pages)).toEqual({
        notes: [reserved],
        other: [local],
      });
      expect(rig.files()).toEqual([]);
      expect(rig.custody.linksAt(WS, pathFold(local))).toEqual([]);
      expect(rig.custody.linksAt(WS, pathFold(reserved))).toEqual([]);
      expect(allLinks(rig)).toEqual([]);
      expect(linkFixAdds(from)).toEqual([{ trigger, outcome: 'rewritten', root: 'staging' }]);
    },
  );

  test('a drop linked from more pages than one request may name has every one of them rewritten', async () => {
    useFakeClock();
    const rig = createRig({ mode: 'upload-only' });
    rig.cloud.nameAs('shot.png', 'shot-1.png');
    const pages = Array.from(
      { length: ASSET_RENAME_REFERENCE_CEILING + 1 },
      (_, index) => `page-${String(index).padStart(4, '0')}`,
    );
    for (const page of pages) rig.cloud.pages.set(page, ['shot.png']);
    rig.write('shot.png', bytes(41, 90));
    recordDrop(rig, 'shot.png', pages);

    rig.lane.touch([rel('shot.png')]);
    await rig.settle();

    expect(pages.filter((page) => rig.cloud.pages.get(page)?.[0] !== 'shot-1.png')).toEqual([]);
    expect(allLinks(rig)).toEqual([]);
  });

  test('while the dropping window owns a page link the daemon sends no rewrite for it, and fixes the page once the window lets go', async () => {
    const rig = createRig({ mode: 'upload-only' });
    const held = Promise.withResolvers<void>();
    rig.cloud.partGate = () => held.promise;
    rig.cloud.nameAs('shot.png', 'shot-1.png');
    rig.cloud.pages.set('notes', ['shot.png']);
    rig.cloud.pages.set('other', ['shot.png']);
    await rig.tick();
    rig.write('shot.png', bytes(53, 90));
    recordDrop(rig, 'shot.png', ['notes', 'other']);
    rig.lane.leaseLinks(rel('shot.png'), 'notes');

    rig.lane.touch([rel('shot.png')]);
    await yieldUntil(
      () => rig.cloud.pages.get('other')?.[0] === 'shot-1.png',
      'the page no window owns was never pointed at the reserved name',
    );
    await rig.tick();
    await yieldToIo();

    expect(rig.cloud.linkRewrites).toEqual([
      { from: 'shot.png', to: 'shot-1.png', documentPaths: ['other'] },
    ]);
    expect(rig.cloud.pages.get('notes')).toEqual(['shot.png']);
    expect(allLinks(rig)).toEqual(['shot.png notes -> shot-1.png']);

    rig.lane.releaseLinks(rel('shot.png'), 'notes');
    await yieldUntil(
      () => rig.cloud.pages.get('notes')?.[0] === 'shot-1.png',
      'the page was never fixed after the window let go',
    );
    expect(rig.cloud.linkRewrites).toEqual([
      { from: 'shot.png', to: 'shot-1.png', documentPaths: ['other'] },
      { from: 'shot.png', to: 'shot-1.png', documentPaths: ['notes'] },
    ]);

    held.resolve();
    await rig.settle();
    expect(rig.files()).toEqual([]);
    expect(rig.custody.linksAt(WS, pathFold('shot-1.png'))).toEqual([]);
    expect(allLinks(rig)).toEqual([]);
  });

  test('a fix asked before the window took the page waits for no backoff once the window lets go', async () => {
    useFakeClock();
    const rig = createRig({ mode: 'upload-only' });
    rig.cloud.nameAs('shot.png', 'shot-1.png');
    rig.cloud.pages.set('notes', []);
    rig.write('shot.png', bytes(55, 90));
    recordDrop(rig, 'shot.png', ['notes']);
    rig.lane.touch([rel('shot.png')]);
    await rig.settle();
    expect(rig.cloud.linkRewrites).toHaveLength(1);

    rig.lane.leaseLinks(rel('shot.png'), 'notes');
    rig.cloud.pages.set('notes', ['shot.png']);
    await rig.drain();
    expect(rig.cloud.linkRewrites).toHaveLength(1);

    rig.lane.releaseLinks(rel('shot.png'), 'notes');
    await rig.drain();
    expect(rig.cloud.linkRewrites).toHaveLength(2);
    expect(rig.cloud.pages.get('notes')).toEqual(['shot-1.png']);
  });

  test('a lease on another page, or naming another file, holds nothing', async () => {
    const rig = createRig({ mode: 'upload-only' });
    const held = Promise.withResolvers<void>();
    rig.cloud.partGate = () => held.promise;
    rig.cloud.nameAs('shot.png', 'shot-1.png');
    rig.cloud.pages.set('notes', ['shot.png']);
    await rig.tick();
    rig.write('shot.png', bytes(54, 90));
    recordDrop(rig, 'shot.png', ['notes']);
    rig.lane.leaseLinks(rel('shot.png'), 'elsewhere');
    rig.lane.leaseLinks(rel('shot-1.png'), 'notes');

    rig.lane.touch([rel('shot.png')]);
    await yieldUntil(
      () => rig.cloud.pages.get('notes')?.[0] === 'shot-1.png',
      'a lease on another page or another file held the page',
    );
    expect(rig.cloud.linkRewrites).toHaveLength(1);
    held.resolve();
    await rig.settle();
  });

  test('with no window owning the link, a page is pointed at the reserved name as soon as the cloud reserves it, while the upload is still open', async () => {
    const rig = createRig({ mode: 'upload-only' });
    const held = Promise.withResolvers<void>();
    rig.cloud.partGate = () => held.promise;
    rig.cloud.nameAs('shot.png', 'shot-1.png');
    rig.cloud.pages.set('notes', ['shot.png']);
    await rig.tick();
    rig.write('shot.png', bytes(52, 90));
    recordDrop(rig, 'shot.png', ['notes']);

    rig.lane.touch([rel('shot.png')]);
    try {
      await yieldUntil(
        () => rig.cloud.pages.get('notes')?.[0] === 'shot-1.png',
        'the page was never pointed at the reserved name',
      );

      expect(rig.custody.uploads(WS).map((row) => [row.relPath, row.cloudName])).toEqual([
        ['shot.png', 'shot-1.png'],
      ]);
      expect(rig.files()).toEqual(['shot.png']);
      await yieldUntil(() => allLinks(rig).length === 0, 'the link rewrite stayed pending');
      expect(rig.custody.linksAt(WS, pathFold('shot-1.png'))).toHaveLength(1);
    } finally {
      held.resolve();
    }
    await rig.settle();
    expect(rig.files()).toEqual([]);
    expect(rig.custody.linksAt(WS, pathFold('shot-1.png'))).toEqual([]);
    expect(rig.cloud.linkRewrites).toHaveLength(1);
  });

  test('a reserved name the cloud only cases differently rewrites nothing and drops the record at settle', async () => {
    useFakeClock();
    const rig = createRig();
    rig.cloud.nameAs('shot.png', 'Shot.png');
    rig.cloud.pages.set('notes', ['shot.png']);
    rig.write('shot.png', bytes(43, 90));
    recordDrop(rig, 'shot.png', ['notes']);

    rig.lane.touch([rel('shot.png')]);
    await rig.settle();

    expect(rig.cloud.uploads.map((upload) => upload.outcome)).toEqual(['stored']);
    expect(rig.cloud.linkRewrites).toEqual([]);
    expect(rig.custody.linksAt(WS, pathFold('shot.png'))).toEqual([]);
  });

  test('a fix the cloud could not take is retried after its backoff, from the custody record', async () => {
    useFakeClock();
    const rig = createRig({ mode: 'upload-only' });
    rig.cloud.nameAs('shot.png', 'shot-1.png');
    rig.cloud.pages.set('notes', ['shot.png']);
    rig.cloud.answerRewrites({ kind: 'transient' });
    rig.write('shot.png', bytes(44, 90));
    recordDrop(rig, 'shot.png', ['notes']);

    rig.lane.touch([rel('shot.png')]);
    await rig.settle();

    expect(rig.cloud.linkRewrites).toHaveLength(1);
    expect(rig.cloud.pages.get('notes')).toEqual(['shot.png']);
    expect(allLinks(rig)).toEqual(['shot.png notes -> shot-1.png']);

    await elapse(LADDER_MS[0]);
    await rig.drain();
    expect(rig.cloud.linkRewrites).toHaveLength(2);
    const [failedAt = 0, retriedAt = 0] = rig.cloud.linkRewriteTimes;
    expect(retriedAt - failedAt).toBeGreaterThanOrEqual(LADDER_MS[0]);
    expect(retriedAt - failedAt).toBeLessThan(LADDER_MS[1]);
    expect(rig.cloud.pages.get('notes')).toEqual(['shot-1.png']);
    expect(allLinks(rig)).toEqual([]);
    expect(rig.custody.linksAt(WS, pathFold('shot-1.png'))).toEqual([]);
  });

  test('a lane restarted before a failed fix succeeds still rewrites the recorded page', async () => {
    useFakeClock();
    const rig = createRig({ mode: 'upload-only' });
    rig.cloud.nameAs('shot.png', 'shot-1.png');
    rig.cloud.pages.set('notes', ['shot.png']);
    rig.cloud.answerRewrites({ kind: 'transient', unreachable: true });
    rig.write('shot.png', bytes(45, 90));
    recordDrop(rig, 'shot.png', ['notes']);
    rig.lane.touch([rel('shot.png')]);
    await rig.settle();
    expect(allLinks(rig)).toEqual(['shot.png notes -> shot-1.png']);

    await rig.lane.stop();
    rig.lane = rig.newLane();
    await rig.tick();
    await rig.drain();

    expect(rig.cloud.linkRewrites.map(({ from, to }) => `${from} -> ${to}`)).toEqual([
      'shot.png -> shot-1.png',
      'shot.png -> shot-1.png',
    ]);
    expect(rig.cloud.pages.get('notes')).toEqual(['shot-1.png']);
    expect(allLinks(rig)).toEqual([]);
  });

  test('a reconnect retries a fix that failed for want of a connection at once', async () => {
    useFakeClock();
    const rig = createRig({ mode: 'upload-only' });
    rig.cloud.nameAs('shot.png', 'shot-1.png');
    rig.cloud.pages.set('notes', ['shot.png']);
    rig.cloud.answerRewrites({ kind: 'transient', unreachable: true });
    rig.write('shot.png', bytes(46, 90));
    recordDrop(rig, 'shot.png', ['notes']);
    rig.lane.touch([rel('shot.png')]);
    await rig.settle();
    expect(rig.cloud.linkRewrites).toHaveLength(1);

    rig.lane.reconnected();
    await rig.drain();

    expect(rig.cloud.linkRewrites).toHaveLength(2);
    expect(rig.cloud.pages.get('notes')).toEqual(['shot-1.png']);
  });

  test('a page that is gone leaves the record, a page in conflict keeps it until a later try lands, a page already linking the final path counts as fixed, and every count stays in the closed sets', async () => {
    useFakeClock();
    const from = counterAdds.length;
    const rig = createRig({ mode: 'upload-only' });
    rig.cloud.nameAs('shot.png', 'shot-1.png');
    rig.cloud.pages.set('notes', ['shot.png']);
    rig.cloud.pages.set('held', ['shot.png']);
    rig.cloud.conflictedPages.add('held');
    rig.cloud.pages.set('fixed', ['shot-1.png']);
    rig.write('shot.png', bytes(47, 90));
    recordDrop(rig, 'shot.png', ['notes', 'gone', 'held', 'fixed']);

    rig.lane.touch([rel('shot.png')]);
    await rig.settle();

    expect(rig.cloud.linkRewrites.map(({ documentPaths }) => [...documentPaths].sort())).toEqual([
      ['fixed', 'gone', 'held', 'notes'],
    ]);
    expect(Object.fromEntries(rig.cloud.pages)).toEqual({
      notes: ['shot-1.png'],
      held: ['shot.png'],
      fixed: ['shot-1.png'],
    });
    expect(allLinks(rig)).toEqual(['shot.png held -> shot-1.png']);
    expect(rig.custody.linksAt(WS, pathFold('shot-1.png'))).toEqual([]);

    rig.cloud.conflictedPages.delete('held');
    await elapse(LADDER_MS[0]);
    await rig.drain();

    expect(rig.cloud.pages.get('held')).toEqual(['shot-1.png']);
    expect(allLinks(rig)).toEqual([]);
    expect(rig.custody.linksAt(WS, pathFold('shot.png'))).toEqual([]);
    const adds = linkFixAdds(from);
    expect(adds.map((attrs) => attrs.outcome).sort()).toEqual([
      'already-linked',
      'page-gone',
      'rewritten',
      'rewritten',
    ]);
    for (const attrs of adds) {
      expect(Object.keys(attrs).sort()).toEqual(['outcome', 'root', 'trigger']);
      expect(attrs.root).toBe('staging');
      expect(['naming', 'suffix-walk', 'kept-both']).toContain(attrs.trigger);
      expect(['rewritten', 'already-linked', 'page-gone', 'refused', 'not-linked']).toContain(
        attrs.outcome,
      );
    }
  });

  test('a page that does not link the drop yet is asked again on the backoff ladder and its record kept, timed from the first answer that later answers never restart, then given up thirty days after that first answer', async () => {
    useFakeClock();
    const from = counterAdds.length;
    const rig = createRig({ mode: 'upload-only' });
    rig.cloud.nameAs('shot.png', 'shot-1.png');
    rig.cloud.pages.set('late', []);
    rig.cloud.pages.set('never', []);
    rig.write('shot.png', bytes(48, 90));
    recordDrop(rig, 'shot.png', ['late', 'never']);
    rig.lane.touch([rel('shot.png')]);
    await rig.settle();
    expect(rig.cloud.linkRewrites).toHaveLength(1);
    const firstAnswerMs = rig.cloud.linkRewriteTimes[0] ?? Number.NaN;
    const neverRecord = () => rig.custody.linkAt(WS, pathFold('shot.png'), 'never');
    expect(neverRecord()?.notLinkedSinceMs).toBe(firstAnswerMs);

    rig.cloud.pages.set('late', ['shot.png']);
    for (const wait of LADDER_MS) {
      await elapse(wait);
      await rig.drain();
    }

    expect(rig.cloud.linkRewrites.map(({ documentPaths }) => [...documentPaths].sort())).toEqual([
      ['late', 'never'],
      ['late', 'never'],
      ['never'],
      ['never'],
      ['never'],
      ['never'],
    ]);
    expect(rig.cloud.pages.get('late')).toEqual(['shot-1.png']);
    expect(allLinks(rig)).toEqual(['shot.png never -> shot-1.png']);
    expect(neverRecord()?.notLinkedSinceMs).toBe(firstAnswerMs);

    const lastRungMs = LADDER_MS.at(-1) ?? 0;
    vi.setSystemTime(firstAnswerMs + THIRTY_DAYS_MS - 3 * lastRungMs);
    const beforeExpiry = rig.cloud.linkRewrites.length;
    await elapse(lastRungMs);
    await rig.drain();

    expect(rig.cloud.linkRewrites.length).toBeGreaterThan(beforeExpiry);
    expect(allLinks(rig)).toEqual(['shot.png never -> shot-1.png']);
    expect(neverRecord()?.notLinkedSinceMs).toBe(firstAnswerMs);

    vi.setSystemTime(firstAnswerMs + THIRTY_DAYS_MS);
    await elapse(lastRungMs);
    await rig.drain();

    expect(allLinks(rig)).toEqual([]);
    expect(neverRecord()).toBeNull();
    expect(linkFixAdds(from)).toEqual([
      { trigger: 'suffix-walk', outcome: 'rewritten', root: 'staging' },
      { trigger: 'suffix-walk', outcome: 'not-linked', root: 'staging' },
    ]);
  });

  function recordPageDrop(
    rig: Rig,
    relPath: string,
    pages: Readonly<Record<string, string>>,
  ): void {
    const sha256 = dropDigest(rig, relPath);
    const localHints = dropHints(rig, relPath);
    for (const [index, [documentPath, pageId]] of Object.entries(pages).entries()) {
      rig.custody.recordLink(WS, {
        relPath: rel(relPath),
        documentPath,
        pageId,
        createdMs: index + 1,
        sha256,
        ...(localHints === null ? {} : { localHints }),
      });
    }
  }

  test('a page renamed before its fix is found by its id and fixed under its new name, and a page whose id the listing no longer holds is given up', async () => {
    useFakeClock();
    const from = counterAdds.length;
    const rig = createRig({ mode: 'upload-only' });
    rig.cloud.nameAs('shot.png', 'shot-1.png');
    rig.cloud.pages.set('notes', ['shot.png']);
    rig.cloud.pageIds.set('notes', 'page-notes');
    rig.cloud.pages.set('kept', ['shot.png']);
    rig.cloud.pageIds.set('kept', 'page-kept');
    rig.write('shot.png', bytes(50, 90));
    recordPageDrop(rig, 'shot.png', {
      notes: 'page-notes',
      kept: 'page-kept',
      deleted: 'page-deleted',
    });
    rig.cloud.renamePage('notes', 'renamed-notes');

    rig.lane.touch([rel('shot.png')]);
    await rig.settle();

    expect(rig.cloud.pageListings).toEqual([new Set(['page-notes', 'page-deleted'])]);
    expect(allLinks(rig)).toEqual(['shot.png renamed-notes -> shot-1.png']);
    expect(rig.custody.linkAt(WS, pathFold('shot.png'), 'renamed-notes')?.pageId).toBe(
      'page-notes',
    );

    await elapse(LADDER_MS[0]);
    await rig.drain();

    expect(rig.cloud.linkRewrites.map(({ documentPaths }) => [...documentPaths].sort())).toEqual([
      ['deleted', 'kept', 'notes'],
      ['renamed-notes'],
    ]);
    expect(Object.fromEntries(rig.cloud.pages)).toEqual({
      'renamed-notes': ['shot-1.png'],
      kept: ['shot-1.png'],
    });
    expect(allLinks(rig)).toEqual([]);
    expect(
      linkFixAdds(from)
        .map((attrs) => attrs.outcome)
        .sort(),
    ).toEqual(['page-gone', 'rewritten', 'rewritten']);
  });

  test('a renamed page whose listing fails keeps its record and is found by its id on a later try', async () => {
    useFakeClock();
    const rig = createRig({ mode: 'upload-only' });
    rig.cloud.nameAs('shot.png', 'shot-1.png');
    rig.cloud.pages.set('notes', ['shot.png']);
    rig.cloud.pageIds.set('notes', 'page-notes');
    rig.write('shot.png', bytes(51, 90));
    recordPageDrop(rig, 'shot.png', { notes: 'page-notes' });
    rig.cloud.renamePage('notes', 'renamed-notes');
    rig.cloud.answerPageNames({ kind: 'transient', unreachable: true });

    rig.lane.touch([rel('shot.png')]);
    await rig.settle();

    expect(rig.cloud.pageListings).toHaveLength(1);
    expect(allLinks(rig)).toEqual(['shot.png notes -> shot-1.png']);

    for (const wait of LADDER_MS.slice(0, 2)) {
      await elapse(wait);
      await rig.drain();
    }

    expect(rig.cloud.pageListings).toHaveLength(2);
    expect(rig.cloud.pages.get('renamed-notes')).toEqual(['shot-1.png']);
    expect(allLinks(rig)).toEqual([]);
  });

  test('a page the listing still names at its recorded name keeps its record on the not-linked clock and is not moved', async () => {
    useFakeClock();
    const rig = createRig({ mode: 'upload-only' });
    rig.cloud.nameAs('shot.png', 'shot-1.png');
    rig.cloud.pages.set('notes', ['shot.png']);
    rig.cloud.pageIds.set('notes', 'page-notes');
    rig.write('shot.png', bytes(52, 90));
    recordPageDrop(rig, 'shot.png', { notes: 'page-notes' });
    rig.cloud.answerRewrites({
      kind: 'answered',
      rewritten: [],
      skipped: [{ path: 'notes', reason: 'not_found' }],
    });

    rig.lane.touch([rel('shot.png')]);
    await rig.settle();

    expect(rig.cloud.pageListings).toHaveLength(1);
    expect(allLinks(rig)).toEqual(['shot.png notes -> shot-1.png']);
    expect(rig.custody.linkAt(WS, pathFold('shot.png'), 'notes')?.notLinkedSinceMs).toBe(
      rig.cloud.linkRewriteTimes[0],
    );

    await elapse(LADDER_MS[0]);
    await rig.drain();

    expect(rig.cloud.pages.get('notes')).toEqual(['shot-1.png']);
    expect(allLinks(rig)).toEqual([]);
  });

  test('a page whose id an incomplete listing cannot place keeps its record and is given up thirty days after the first such answer', async () => {
    useFakeClock();
    const from = counterAdds.length;
    const rig = createRig({ mode: 'upload-only' });
    rig.cloud.nameAs('shot.png', 'shot-1.png');
    rig.write('shot.png', bytes(53, 90));
    recordPageDrop(rig, 'shot.png', { notes: 'page-notes' });
    const unplaced: PageNamesOutcome = { kind: 'listed', names: new Map(), complete: false };
    rig.cloud.answerPageNames(unplaced, unplaced);

    rig.lane.touch([rel('shot.png')]);
    await rig.settle();

    const firstAnswerMs = rig.cloud.linkRewriteTimes[0] ?? Number.NaN;
    expect(allLinks(rig)).toEqual(['shot.png notes -> shot-1.png']);
    expect(rig.custody.linkAt(WS, pathFold('shot.png'), 'notes')?.notLinkedSinceMs).toBe(
      firstAnswerMs,
    );

    vi.setSystemTime(firstAnswerMs + THIRTY_DAYS_MS);
    await elapse(LADDER_MS.at(-1) ?? 0);
    await rig.drain();

    expect(rig.cloud.pageListings).toHaveLength(2);
    expect(allLinks(rig)).toEqual([]);
    expect(linkFixAdds(from)).toEqual([
      { trigger: 'suffix-walk', outcome: 'not-linked', root: 'staging' },
    ]);
  });

  test('a permanently refused document leaves the later document eligible for repair', async () => {
    useFakeClock();
    const rig = createRig({ mode: 'upload-only' });
    rig.cloud.nameAs('shot.png', 'shot-1.png');
    rig.cloud.pages.set('blocked', ['shot.png']);
    rig.cloud.pages.set('later', ['shot.png']);
    rig.cloud.answerRewrites({
      kind: 'interrupted',
      rewritten: [],
      refusedDocs: ['blocked'],
    });
    rig.write('shot.png', bytes(49, 90));
    recordDrop(rig, 'shot.png', ['blocked', 'later']);
    rig.lane.touch([rel('shot.png')]);
    await rig.settle();
    expect(allLinks(rig)).toEqual(['shot.png later -> shot-1.png']);
    await elapse(LADDER_MS[0]);
    await rig.drain();
    expect(rig.cloud.linkRewrites.map(({ documentPaths }) => documentPaths)).toEqual([
      ['blocked', 'later'],
      ['later'],
    ]);
    expect(rig.cloud.pages.get('blocked')).toEqual(['shot.png']);
    expect(rig.cloud.pages.get('later')).toEqual(['shot-1.png']);
    expect(allLinks(rig)).toEqual([]);
  });

  test('a refused fix drops the record and is counted refused', async () => {
    useFakeClock();
    const from = counterAdds.length;
    const rig = createRig({ mode: 'upload-only' });
    rig.cloud.nameAs('shot.png', 'shot-1.png');
    rig.cloud.pages.set('notes', ['shot.png']);
    rig.cloud.answerRewrites({ kind: 'refused' });
    rig.write('shot.png', bytes(49, 90));
    recordDrop(rig, 'shot.png', ['notes']);

    rig.lane.touch([rel('shot.png')]);
    await rig.settle();

    expect(rig.cloud.linkRewrites).toHaveLength(1);
    expect(rig.cloud.pages.get('notes')).toEqual(['shot.png']);
    expect(allLinks(rig)).toEqual([]);
    expect(linkFixAdds(from)).toEqual([
      { trigger: 'suffix-walk', outcome: 'refused', root: 'staging' },
    ]);
  });

  test('a drop whose name a peer record takes first moves to a sibling, and its page links follow it there', async () => {
    useFakeClock();
    const from = counterAdds.length;
    const rig = createRig();
    const mine = bytes(50, 90);
    const theirs = bytes(51, 91);
    rig.write('shot.png', mine);
    recordDrop(rig, 'shot.png', ['notes']);
    rig.cloud.pages.set('notes', ['shot.png']);
    rig.cloud.pages.set('peer-page', ['shot.png']);
    rig.cloud.seed('shot.png', theirs);

    await rig.start();
    await rig.settle();

    const sibling = rig.files().find((f) => f.startsWith('shot.png.sync-conflict-')) ?? '';
    expect(sibling).toMatch(/^shot\.png\.sync-conflict-\d{8}-\d{6}-ab12cd34$/);
    expect(rig.cloud.linkRewrites).toEqual([
      { from: 'shot.png', to: sibling, documentPaths: ['notes'] },
    ]);
    expect(Object.fromEntries(rig.cloud.pages)).toEqual({
      notes: [sibling],
      'peer-page': ['shot.png'],
    });
    expect(rig.cloud.pathsToSha()).toEqual({
      'shot.png': sha256Bytes(theirs),
      [sibling]: sha256Bytes(mine),
    });
    expect(allLinks(rig)).toEqual([]);
    expect(rig.custody.linksAt(WS, pathFold(sibling))).toEqual([]);
    expect(linkFixAdds(from)).toEqual([
      { trigger: 'kept-both', outcome: 'rewritten', root: 'folder' },
    ]);
  });

  test('a link record left by other bytes at a kept-both name is forgotten instead of following the sibling', async () => {
    useFakeClock();
    const rig = createRig();
    rig.write('shot.png', bytes(52, 90));
    recordDrop(rig, 'shot.png', ['notes']);
    rig.custody.recordLink(WS, {
      relPath: rel('shot.png'),
      documentPath: 'old',
      createdMs: 1,
      sha256: sha256Bytes(bytes(9, 90)),
    });
    rig.cloud.pages.set('notes', ['shot.png']);
    rig.cloud.pages.set('old', ['shot.png']);
    rig.cloud.seed('shot.png', bytes(53, 91));

    await rig.start();
    await rig.settle();

    const sibling = rig.files().find((f) => f.startsWith('shot.png.sync-conflict-')) ?? '';
    expect(rig.cloud.linkRewrites).toEqual([
      { from: 'shot.png', to: sibling, documentPaths: ['notes'] },
    ]);
    expect(rig.cloud.pages.get('old')).toEqual(['shot.png']);
    expect(rig.custody.linksOf(WS, pathFold('shot.png'))).toEqual([]);
    expect(rig.custody.linksOf(WS, pathFold(sibling))).toEqual([]);
  });

  test('a drop edited in place before it uploads has exactly its recorded pages follow the name the cloud reserves for the edited bytes', async () => {
    useFakeClock();
    const rig = createRig({ mode: 'upload-only' });
    rig.cloud.nameAs('shot.png', 'shot-1.png');
    rig.cloud.pages.set('notes', ['shot.png']);
    rig.cloud.pages.set('other', ['shot.png']);
    rig.write('shot.png', bytes(62, 90));
    recordDrop(rig, 'shot.png', ['notes']);
    handOver(rig, 'shot.png');
    const dropped = rig.hintsOf('shot.png').ino;
    rig.write('shot.png', bytes(63, 90));
    expect(rig.hintsOf('shot.png').ino).toBe(dropped);

    rig.lane.touch([rel('shot.png')]);
    await rig.settle();

    expect(rig.cloud.linkRewrites).toEqual([
      { from: 'shot.png', to: 'shot-1.png', documentPaths: ['notes'] },
    ]);
    expect(rig.cloud.pages.get('other')).toEqual(['shot.png']);
    expect(rig.cloud.pathsToSha()).toEqual({ 'shot-1.png': sha256Bytes(bytes(63, 90)) });
    expect(allLinks(rig)).toEqual([]);
  });

  function handOver(rig: Rig, relPath: string): void {
    rig.handOverPending = true;
    rig.lane.uploadNow({
      relPath: rel(relPath),
      sha256: sha256Bytes(rig.read(relPath)),
      hints: rig.hintsOf(relPath),
    });
  }

  function saveByReplacing(rig: Rig, relPath: string, data: Uint8Array): void {
    const before = rig.hintsOf(relPath).ino;
    const saves = mkdtempSync(join(tmpdir(), 'ok-asset-lane-save-'));
    try {
      writeFileSync(join(saves, 'saved'), data);
      renameSync(join(saves, 'saved'), join(rig.folder, relPath));
    } finally {
      rmSync(saves, { recursive: true, force: true });
    }
    expect(rig.hintsOf(relPath).ino).not.toBe(before);
  }

  test('a drop an editor saves by replacing the file before it uploads has exactly its recorded pages follow the name the cloud reserves for the saved bytes', async () => {
    useFakeClock();
    const rig = createRig({ mode: 'upload-only' });
    rig.cloud.nameAs('shot.png', 'shot-1.png');
    rig.cloud.pages.set('notes', ['shot.png']);
    rig.cloud.pages.set('other', ['shot.png']);
    rig.write('shot.png', bytes(66, 90));
    recordDrop(rig, 'shot.png', ['notes']);
    handOver(rig, 'shot.png');
    saveByReplacing(rig, 'shot.png', bytes(67, 90));

    rig.lane.touch([rel('shot.png')]);
    await rig.settle();

    expect(rig.cloud.linkRewrites).toEqual([
      { from: 'shot.png', to: 'shot-1.png', documentPaths: ['notes'] },
    ]);
    expect(rig.cloud.pages.get('other')).toEqual(['shot.png']);
    expect(rig.cloud.pathsToSha()).toEqual({ 'shot-1.png': sha256Bytes(bytes(67, 90)) });
    expect(allLinks(rig)).toEqual([]);
  });

  test('a replacement the lane saw while offline still belongs to the drop after the lane restarts', async () => {
    useFakeClock();
    const rig = createRig({ mode: 'upload-only' });
    rig.cloud.nameAs('shot.png', 'shot-1.png');
    rig.cloud.pages.set('notes', ['shot.png']);
    rig.write('shot.png', bytes(68, 90));
    recordDrop(rig, 'shot.png', ['notes']);
    handOver(rig, 'shot.png');
    saveByReplacing(rig, 'shot.png', bytes(69, 90));
    rig.lane.touch([rel('shot.png')]);
    await rig.schedule(() => rig.lane.tick(null));
    await rig.lane.stop();

    rig.lane = rig.newLane();
    await rig.start();
    await rig.settle();

    expect(rig.cloud.linkRewrites).toEqual([
      { from: 'shot.png', to: 'shot-1.png', documentPaths: ['notes'] },
    ]);
    expect(rig.cloud.pathsToSha()).toEqual({ 'shot-1.png': sha256Bytes(bytes(69, 90)) });
    expect(allLinks(rig)).toEqual([]);
  });

  test('a drop the watcher saw deleted never follows the file that takes its name before the lane looks again, even one the file system gives the inode and mtime of the drop', async () => {
    useFakeClock();
    let dropped: StatHints | null = null;
    const rig = createRig({
      mode: 'upload-only',
      fs: {
        ...defaultAssetLaneFs,
        async lstat(absPath) {
          const probe = await defaultAssetLaneFs.lstat(absPath);
          return dropped !== null && probe.kind === 'file' && basename(absPath) === 'shot.png'
            ? { ...probe, hints: { ...probe.hints, ino: dropped.ino, mtimeMs: dropped.mtimeMs } }
            : probe;
        },
      },
    });
    rig.cloud.nameAs('shot.png', 'shot-1.png');
    rig.cloud.pages.set('notes', ['shot.png']);
    rig.write('shot.png', bytes(70, 90));
    recordDrop(rig, 'shot.png', ['notes']);
    handOver(rig, 'shot.png');
    dropped = rig.hintsOf('shot.png');
    rmSync(join(rig.folder, 'shot.png'));
    rig.lane.touch([rel('shot.png')], [rel('shot.png')]);
    rig.write('shot.png', bytes(71, 90));

    rig.lane.touch([rel('shot.png')]);
    await rig.settle();

    expect(rig.cloud.pathsToSha()).toEqual({ 'shot-1.png': sha256Bytes(bytes(71, 90)) });
    expect(rig.cloud.linkRewrites).toEqual([]);
    expect(rig.cloud.pages.get('notes')).toEqual(['shot.png']);
    expect(rig.custody.linksOf(WS, pathFold('shot.png'))).toEqual([]);
  });

  test('a drop replaced while the lane was stopped is not followed by the file the restarted lane finds there', async () => {
    useFakeClock();
    const rig = createRig({ mode: 'upload-only' });
    rig.cloud.nameAs('shot.png', 'shot-1.png');
    rig.cloud.pages.set('notes', ['shot.png']);
    rig.write('shot.png', bytes(72, 90));
    recordDrop(rig, 'shot.png', ['notes']);
    handOver(rig, 'shot.png');
    await rig.lane.stop();
    saveByReplacing(rig, 'shot.png', bytes(73, 90));

    rig.lane = rig.newLane();
    await rig.start();
    await rig.settle();

    expect(rig.cloud.pathsToSha()).toEqual({ 'shot-1.png': sha256Bytes(bytes(73, 90)) });
    expect(rig.cloud.linkRewrites).toEqual([]);
    expect(rig.cloud.pages.get('notes')).toEqual(['shot.png']);
    expect(rig.custody.linksOf(WS, pathFold('shot.png'))).toEqual([]);
  });

  test.each([
    ['another size', 120, 0],
    ['the same size and another modified time', 90, 5],
  ])(
    'a drop replaced while the lane was stopped by a file the file system gives the drop’s inode, with %s, is not followed by the restarted lane',
    async (_, size, laterSeconds) => {
      useFakeClock();
      let reuse: { readonly real: number; readonly dropped: number } | null = null;
      const rig = createRig({
        mode: 'upload-only',
        fs: {
          ...defaultAssetLaneFs,
          async lstat(absPath) {
            const probe = await defaultAssetLaneFs.lstat(absPath);
            return reuse !== null && probe.kind === 'file' && probe.hints.ino === reuse.real
              ? { ...probe, hints: { ...probe.hints, ino: reuse.dropped } }
              : probe;
          },
        },
      });
      const quietSeconds = Math.floor(Date.now() / 1_000) - 60;
      rig.cloud.nameAs('shot.png', 'shot-1.png');
      rig.cloud.pages.set('notes', ['shot.png']);
      rig.write('shot.png', bytes(74, 90));
      utimesSync(join(rig.folder, 'shot.png'), quietSeconds, quietSeconds);
      recordDrop(rig, 'shot.png', ['notes']);
      handOver(rig, 'shot.png');
      const dropped = rig.hintsOf('shot.png');
      await rig.lane.stop();
      rmSync(join(rig.folder, 'shot.png'));
      rig.write('shot.png', bytes(75, size));
      const mtimeSeconds = quietSeconds + laterSeconds;
      utimesSync(join(rig.folder, 'shot.png'), mtimeSeconds, mtimeSeconds);
      const replacement = rig.hintsOf('shot.png');
      expect([replacement.size === dropped.size, replacement.mtimeMs === dropped.mtimeMs]).toEqual([
        size === 90,
        laterSeconds === 0,
      ]);
      reuse = { real: replacement.ino, dropped: dropped.ino };

      rig.lane = rig.newLane();
      await rig.start();
      await rig.settle();

      expect(rig.cloud.pathsToSha()).toEqual({ 'shot-1.png': sha256Bytes(bytes(75, size)) });
      expect(rig.cloud.linkRewrites).toEqual([]);
      expect(rig.cloud.pages.get('notes')).toEqual(['shot.png']);
      expect(rig.custody.linksOf(WS, pathFold('shot.png'))).toEqual([]);
    },
  );

  test('a drop edited in place while the lane watched it still belongs to the drop after the lane restarts', async () => {
    useFakeClock();
    const rig = createRig({ mode: 'upload-only' });
    rig.cloud.nameAs('shot.png', 'shot-1.png');
    rig.cloud.pages.set('notes', ['shot.png']);
    rig.write('shot.png', bytes(76, 90));
    recordDrop(rig, 'shot.png', ['notes']);
    handOver(rig, 'shot.png');
    const dropped = rig.hintsOf('shot.png');
    rig.write('shot.png', bytes(77, 120));
    expect(rig.hintsOf('shot.png').ino).toBe(dropped.ino);
    rig.lane.touch([rel('shot.png')]);
    await rig.schedule(() => rig.lane.tick(null));
    await rig.lane.stop();

    rig.lane = rig.newLane();
    await rig.start();
    await rig.settle();

    expect(rig.cloud.linkRewrites).toEqual([
      { from: 'shot.png', to: 'shot-1.png', documentPaths: ['notes'] },
    ]);
    expect(rig.cloud.pathsToSha()).toEqual({ 'shot-1.png': sha256Bytes(bytes(77, 120)) });
    expect(allLinks(rig)).toEqual([]);
  });

  test.each([
    ['online', false],
    ['offline', true],
  ])(
    'a drop whose name the lane once saw empty while %s never follows a later file there, even one that reuses its inode',
    async (_, offline) => {
      useFakeClock();
      let reused: number | null = null;
      const rig = createRig({
        mode: 'upload-only',
        fs: {
          ...defaultAssetLaneFs,
          async lstat(absPath) {
            const probe = await defaultAssetLaneFs.lstat(absPath);
            return reused !== null && probe.kind === 'file' && basename(absPath) === 'shot.png'
              ? { ...probe, hints: { ...probe.hints, ino: reused } }
              : probe;
          },
        },
      });
      rig.cloud.nameAs('shot.png', 'shot-1.png');
      rig.cloud.pages.set('notes', ['shot.png']);
      rig.write('shot.png', bytes(64, 90));
      const dropped = rig.hintsOf('shot.png');
      rig.custody.recordLink(WS, {
        relPath: rel('shot.png'),
        documentPath: 'notes',
        createdMs: Date.now(),
        sha256: dropDigest(rig, 'shot.png'),
        localHints: dropped,
      });
      rmSync(join(rig.folder, 'shot.png'));
      rig.lane.touch([rel('shot.png')]);
      if (offline) await rig.schedule(() => rig.lane.tick(null));
      else await rig.settle();
      expect(
        rig.custody.linksOf(WS, pathFold('shot.png')).map((link) => link.documentPath),
      ).toEqual(['notes']);

      reused = dropped.ino;
      rig.write('shot.png', bytes(65, 90));
      rig.lane.touch([rel('shot.png')]);
      await rig.settle();

      expect(rig.cloud.pathsToSha()).toEqual({ 'shot-1.png': sha256Bytes(bytes(65, 90)) });
      expect(rig.cloud.linkRewrites).toEqual([]);
      expect(rig.cloud.pages.get('notes')).toEqual(['shot.png']);
      expect(rig.custody.linksOf(WS, pathFold('shot.png'))).toEqual([]);
    },
  );

  test('a link record whose dropped file stays gone for thirty days is forgotten, while a younger one or one whose file is still there is kept', async () => {
    useFakeClock();
    const rig = createRig();
    const day = 24 * 60 * 60 * 1000;
    const record = (relPath: string, documentPath: string, ageMs: number) =>
      rig.custody.recordLink(WS, {
        relPath: rel(relPath),
        documentPath,
        createdMs: Date.now() - ageMs,
        sha256: sha256Bytes(bytes(8, 90)),
      });
    record('gone.png', 'expired', 30 * day);
    record('young.png', 'young', 29 * day);
    record('held.png', 'present', 31 * day);
    rig.write('held.png', bytes(8, 90));
    rig.cloud.refuse('held.png', { kind: 'name-refused' });

    await rig.start();
    await rig.settle();

    expect(rig.custody.linksAt(WS, pathFold('gone.png'))).toEqual([]);
    expect(rig.custody.linksAt(WS, pathFold('young.png')).map((link) => link.documentPath)).toEqual(
      ['young'],
    );
    expect(rig.surface.projected).toEqual([['asset:held.png', 'name-refused', 'held.png']]);
    expect(rig.custody.linksAt(WS, pathFold('held.png')).map((link) => link.documentPath)).toEqual([
      'present',
    ]);
    expect(rig.cloud.linkRewrites).toEqual([]);
  });
});

describe('AssetLane link removals', () => {
  const PARTS: UploadLimits = {
    maxSize: 1024 * 1024,
    singlePartMaxSize: 64,
    partSize: 32,
    maxConcurrentParts: 2,
  };

  const linkWorkAdds = (from: number) =>
    counterAdds
      .slice(from)
      .filter((add) => add.name === 'ok.daemon.asset.link_fixes_total')
      .map((add) => add.attrs);

  function recordDrop(rig: Rig, relPath: string, documentPaths: readonly string[]): void {
    const sha256 = dropDigest(rig, relPath);
    const localHints = dropHints(rig, relPath);
    for (const [index, documentPath] of documentPaths.entries()) {
      rig.custody.recordLink(WS, {
        relPath: rel(relPath),
        documentPath,
        createdMs: index + 1,
        sha256,
        ...(localHints === null ? {} : { localHints }),
      });
    }
  }

  function linkRows(rig: Rig): string[] {
    return [...rig.store.assets.pendingLinkFixes(WS), ...rig.store.assets.pendingLinkRemovals(WS)]
      .map((link) => `${link.relPath} ${link.documentPath}${link.removing ? ' removing' : ''}`)
      .sort();
  }

  test('a removal acts only on the links of the bytes it names, leaving a record other bytes left at that name', async () => {
    const rig = createRig();
    rig.cloud.pages.set('old', ['shot.png']);
    rig.cloud.pages.set('new', ['shot.png']);
    const old = sha256Bytes(bytes(5, 40));
    const current = sha256Bytes(bytes(6, 40));
    rig.custody.recordLink(WS, {
      relPath: rel('shot.png'),
      documentPath: 'old',
      createdMs: 1,
      sha256: old,
    });
    rig.custody.recordLink(WS, {
      relPath: rel('shot.png'),
      documentPath: 'new',
      createdMs: 2,
      sha256: current,
    });

    expect(rig.lane.removeLinks(rel('shot.png'), current)).toBe(1);
    await rig.drain();

    expect(rig.cloud.linkRemovals).toEqual([{ paths: ['shot.png'], documentPaths: ['new'] }]);
    expect(Object.fromEntries(rig.cloud.pages)).toEqual({ old: ['shot.png'], new: [] });
    expect(
      rig.custody
        .linksOf(WS, pathFold('shot.png'))
        .map((link) => [link.documentPath, link.removing]),
    ).toEqual([['old', false]]);
  });

  test('a removal of a drop linked from more pages than one request may name clears every one of them', async () => {
    const rig = createRig();
    const sha256 = sha256Bytes(bytes(7, 40));
    const pages = Array.from(
      { length: ASSET_RENAME_REFERENCE_CEILING + 1 },
      (_, index) => `page-${String(index).padStart(4, '0')}`,
    );
    for (const [index, documentPath] of pages.entries()) {
      rig.cloud.pages.set(documentPath, ['shot.png']);
      rig.custody.recordLink(WS, {
        relPath: rel('shot.png'),
        documentPath,
        createdMs: index + 1,
        sha256,
      });
    }

    expect(rig.lane.removeLinks(rel('shot.png'), sha256)).toBe(pages.length);
    await rig.drain();

    expect(pages.filter((page) => (rig.cloud.pages.get(page) ?? []).length > 0)).toEqual([]);
    expect(rig.custody.linksOf(WS, pathFold('shot.png'))).toEqual([]);
  });

  function settledLinksAt(rig: Rig, relPath: string): string[] {
    return rig.custody
      .linksAt(WS, pathFold(relPath))
      .filter((link) => link.fix === null)
      .map((link) => link.documentPath);
  }

  function holdParts(rig: Rig): void {
    rig.cloud.partGate = (_partNumber, signal) =>
      new Promise<void>((_resolve, reject) => {
        if (signal?.aborted) reject(signal.reason);
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
  }

  async function until(rig: Rig, done: () => boolean): Promise<void> {
    for (let round = 0; round < 200; round++) {
      if (done()) return;
      await rig.tick();
      await yieldToIo();
      await elapse(STABILITY_MS);
    }
    throw new Error('the lane never reached the awaited state');
  }

  test('a removal removes the drop’s links in exactly its recorded pages, without a window, and forgets the record', async () => {
    const from = counterAdds.length;
    const rig = createRig();
    rig.cloud.pages.set('notes', ['shot.png', 'keep.png']);
    rig.cloud.pages.set('cover-page', ['shot.png']);
    rig.cloud.pages.set('other', ['shot.png']);
    recordDrop(rig, 'shot.png', ['notes', 'cover-page']);

    expect(rig.lane.removeLinks(rel('shot.png'), recordedDigest(rig, 'shot.png'))).toBe(2);
    await rig.drain();

    expect(rig.cloud.linkRemovals).toEqual([
      { paths: ['shot.png'], documentPaths: ['notes', 'cover-page'] },
    ]);
    expect(Object.fromEntries(rig.cloud.pages)).toEqual({
      notes: ['keep.png'],
      'cover-page': [],
      other: ['shot.png'],
    });
    expect(rig.custody.linksOf(WS, pathFold('shot.png'))).toEqual([]);
    expect(linkWorkAdds(from)).toEqual([
      { trigger: 'remove', outcome: 'removed', root: 'folder' },
      { trigger: 'remove', outcome: 'removed', root: 'folder' },
    ]);
  });

  test('a removal that cannot reach the cloud is retried after a reconnect and after a restart, then forgets the record', async () => {
    useFakeClock();
    const rig = createRig();
    rig.cloud.pages.set('notes', ['shot.png']);
    rig.cloud.answerRemovals(
      { kind: 'transient', unreachable: true },
      { kind: 'transient', unreachable: true },
    );
    recordDrop(rig, 'shot.png', ['notes']);

    rig.lane.removeLinks(rel('shot.png'), recordedDigest(rig, 'shot.png'));
    await rig.drain();
    rig.lane.reconnected();
    await rig.drain();
    expect(rig.cloud.linkRemovals).toHaveLength(2);
    expect(linkRows(rig)).toEqual(['shot.png notes removing']);

    await rig.lane.stop();
    rig.lane = rig.newLane();
    await rig.tick();
    await rig.drain();

    expect(rig.cloud.linkRemovals).toHaveLength(3);
    expect(rig.cloud.pages.get('notes')).toEqual([]);
    expect(linkRows(rig)).toEqual([]);
  });

  test('a page that does not show the drop’s link yet is asked again on the backoff ladder before the record is given up', async () => {
    useFakeClock();
    const from = counterAdds.length;
    const rig = createRig();
    rig.cloud.pages.set('late', []);
    recordDrop(rig, 'shot.png', ['late']);

    rig.lane.removeLinks(rel('shot.png'), recordedDigest(rig, 'shot.png'));
    await rig.drain();
    rig.cloud.pages.set('late', ['shot.png']);
    await elapse(LADDER_MS[0]);
    await rig.drain();

    expect(rig.cloud.linkRemovals).toHaveLength(2);
    expect(rig.cloud.pages.get('late')).toEqual([]);
    expect(linkRows(rig)).toEqual([]);
    expect(linkWorkAdds(from)).toEqual([{ trigger: 'remove', outcome: 'removed', root: 'folder' }]);
  });

  test('a page that never shows the drop’s link is given up through the not-linked counter', async () => {
    useFakeClock();
    const from = counterAdds.length;
    const rig = createRig();
    rig.cloud.pages.set('never', []);
    rig.cloud.answerRemovals(
      ...Array.from({ length: LADDER_MS.length + 1 }, () => ({
        kind: 'answered' as const,
        removed: [],
        skipped: [{ path: 'never', reason: 'not_linked' }],
      })),
    );
    recordDrop(rig, 'shot.png', ['never']);

    rig.lane.removeLinks(rel('shot.png'), recordedDigest(rig, 'shot.png'));
    await rig.drain();
    for (const wait of LADDER_MS) {
      await elapse(wait);
      await rig.drain();
    }

    expect(rig.cloud.linkRemovals).toHaveLength(LADDER_MS.length + 1);
    expect(linkWorkAdds(from)).toEqual([
      { trigger: 'remove', outcome: 'not-linked', root: 'folder' },
    ]);
    expect(linkRows(rig)).toEqual([]);
  });

  test('a removed file’s pending rename fix is never sent; the removal names both the local and the reserved path', async () => {
    useFakeClock();
    const rig = createRig({ mode: 'upload-only' });
    rig.cloud.nameAs('shot.png', 'shot-1.png');
    rig.cloud.answerRewrites({ kind: 'transient', unreachable: true });
    rig.cloud.pages.set('notes', ['shot-1.png']);
    rig.write('shot.png', bytes(60, 90));
    recordDrop(rig, 'shot.png', ['notes']);
    holdParts(rig);
    await rig.start();
    await until(rig, () => rig.cloud.linkRewrites.length === 1);

    rmSync(join(rig.folder, 'shot.png'));
    rig.lane.removeLinks(rel('shot.png'), recordedDigest(rig, 'shot.png'));
    await yieldUntil(() => linkRows(rig).length === 0, 'the removal never finished');
    for (const wait of LADDER_MS) {
      await elapse(wait);
      await rig.tick();
      await yieldToIo();
    }

    expect(rig.cloud.linkRewrites).toHaveLength(1);
    expect(rig.cloud.linkRemovals).toEqual([
      { paths: ['shot.png', 'shot-1.png'], documentPaths: ['notes'] },
    ]);
    expect(rig.cloud.pages.get('notes')).toEqual([]);
    expect(linkRows(rig)).toEqual([]);
  });

  test('after a fix moved the record to the reserved name and a teammate removed the upload, a removal of the local file still clears the page', async () => {
    useFakeClock();
    const rig = createRig({ mode: 'upload-only', limits: PARTS });
    rig.cloud.limits = PARTS;
    rig.cloud.nameAs('big.bin', 'big-1.bin');
    rig.cloud.pages.set('notes', ['big.bin']);
    rig.write('big.bin', bytes(61, 100));
    recordDrop(rig, 'big.bin', ['notes']);
    holdParts(rig);
    await rig.start();
    await until(
      rig,
      () =>
        settledLinksAt(rig, 'big-1.bin').includes('notes') &&
        rig.custody.linksAt(WS, pathFold('big.bin')).length === 0,
    );
    await rig.lane.stop();
    rig.cloud.partGate = null;
    rig.cloud.endAs('big-1.bin', 'discarded', 'member_delete');
    rig.lane = rig.newLane();
    await rig.start();
    await rig.settle();
    expect(rig.surface.projected).toEqual([
      ['asset:big.bin', 'cloud-removed-by-member', 'big.bin'],
    ]);
    expect(rig.custody.linksAt(WS, pathFold('big.bin'))).toEqual([]);

    rmSync(join(rig.folder, 'big.bin'));
    rig.lane.removeLinks(rel('big.bin'), recordedDigest(rig, 'big.bin'));
    await rig.drain();

    expect(rig.cloud.linkRewrites.map(({ from, to }) => `${from} -> ${to}`)).toEqual([
      'big.bin -> big-1.bin',
    ]);
    expect(rig.cloud.linkRemovals).toEqual([{ paths: ['big-1.bin'], documentPaths: ['notes'] }]);
    expect(rig.cloud.pages.get('notes')).toEqual([]);
    expect(rig.custody.linksOf(WS, pathFold('big.bin'))).toEqual([]);
  });

  test('a retry after a teammate removed the upload points the page from the old reserved name to the new one', async () => {
    useFakeClock();
    const rig = createRig({ mode: 'upload-only', limits: PARTS });
    rig.cloud.limits = PARTS;
    rig.cloud.nameAs('big.bin', 'big-1.bin');
    rig.cloud.pages.set('notes', ['big.bin']);
    rig.write('big.bin', bytes(63, 100));
    recordDrop(rig, 'big.bin', ['notes']);
    holdParts(rig);
    await rig.start();
    await until(
      rig,
      () =>
        settledLinksAt(rig, 'big-1.bin').includes('notes') &&
        rig.custody.linksAt(WS, pathFold('big.bin')).length === 0,
    );
    await rig.lane.stop();
    rig.cloud.partGate = null;
    rig.cloud.endAs('big-1.bin', 'discarded', 'member_delete');
    rig.lane = rig.newLane();
    await rig.start();
    await rig.settle();

    rig.cloud.nameAs('big.bin', 'big-2.bin');
    holdParts(rig);
    await rig.lane.retry('asset:big.bin');
    await until(
      rig,
      () =>
        settledLinksAt(rig, 'big-2.bin').includes('notes') &&
        rig.custody.linksAt(WS, pathFold('big-1.bin')).length === 0,
    );
    expect(rig.custody.uploads(WS).map((row) => row.cloudName)).toEqual(['big-2.bin']);
    await rig.lane.stop();
    rig.cloud.partGate = null;
    rig.lane = rig.newLane();
    await rig.start();
    await rig.settle();

    expect(rig.cloud.linkRewrites.map(({ from, to }) => `${from} -> ${to}`)).toEqual([
      'big.bin -> big-1.bin',
      'big-1.bin -> big-2.bin',
    ]);
    expect(rig.cloud.pages.get('notes')).toEqual(['big-2.bin']);
    expect(linkRows(rig)).toEqual([]);
  });

  test('an upload the cloud discarded stops its pending rename fix, and the record stays for a later removal', async () => {
    useFakeClock();
    const rig = createRig({ mode: 'upload-only', limits: PARTS });
    rig.cloud.limits = PARTS;
    rig.cloud.nameAs('big.bin', 'big-1.bin');
    rig.cloud.answerRewrites({ kind: 'transient' }, { kind: 'transient' });
    rig.cloud.pages.set('notes', ['big.bin']);
    rig.write('big.bin', bytes(62, 100));
    recordDrop(rig, 'big.bin', ['notes']);
    holdParts(rig);
    await rig.start();
    await until(rig, () => rig.cloud.linkRewrites.length === 1);
    await rig.lane.stop();
    rig.cloud.partGate = null;
    rig.cloud.endAs('big-1.bin', 'discarded', 'folder_delete');
    rig.lane = rig.newLane();
    await rig.start();
    await rig.settle();
    expect(rig.surface.projected).toEqual([['asset:big.bin', 'cloud-folder-deleted', 'big.bin']]);
    const sent = rig.cloud.linkRewrites.length;
    for (const wait of LADDER_MS) {
      await elapse(wait);
      await rig.tick();
      await rig.drain();
    }

    expect(rig.cloud.linkRewrites).toHaveLength(sent);
    expect(rig.cloud.pages.get('notes')).toEqual(['big.bin']);
    expect(rig.custody.linksAt(WS, pathFold('big.bin')).map((link) => link.fix)).toEqual([null]);
  });
});

describe('AssetLane writes onto a path it found free', () => {
  interface Arrival {
    folder: string;
    readonly target: () => string;
    readonly data: Uint8Array;
    landed: string | null;
  }

  type ArrivalTrigger = (op: 'link' | 'mkdir', path: string) => boolean;

  const stagingFor =
    (name: string): ArrivalTrigger =>
    (op, path) =>
      op === 'link' && basename(path).startsWith(`${name}.tmp.`);

  const anyMkdir: ArrivalTrigger = (op) => op === 'mkdir';

  function arrivingFs(
    arrival: Arrival,
    trigger: ArrivalTrigger,
    base: AssetLaneFs = defaultAssetLaneFs,
  ): AssetLaneFs {
    const land = (op: 'link' | 'mkdir', path: string): void => {
      if (arrival.landed !== null || !trigger(op, path)) return;
      arrival.landed = arrival.target();
      writeFileSync(join(arrival.folder, arrival.landed), arrival.data, { flag: 'wx' });
    };
    return {
      ...base,
      async link(existingPath, newPath) {
        land('link', existingPath);
        await base.link(existingPath, newPath);
      },
      async mkdir(absDir) {
        await base.mkdir(absDir);
        land('mkdir', absDir);
      },
    };
  }

  function arrivalAt(target: string | (() => string), data: Uint8Array): Arrival {
    return {
      folder: '',
      target: typeof target === 'string' ? () => target : target,
      data,
      landed: null,
    };
  }

  const withoutHardLinks: AssetLaneFs = {
    ...defaultAssetLaneFs,
    link: async () => {
      throw Object.assign(new Error('ENOTSUP: operation not supported on socket, link'), {
        code: 'ENOTSUP',
      });
    },
  };

  const shaOnDisk = (rig: Rig): string[] => rig.files().map((file) => sha256Bytes(rig.read(file)));

  const settleTo = (rig: Rig, until: () => boolean): Promise<boolean> =>
    rig.settle({ until }).then(
      () => true,
      () => false,
    );

  test.for([
    ['hard links', defaultAssetLaneFs],
    ['no hard links', withoutHardLinks],
  ] as const)(
    'a file that lands between the materialize probe and its write keeps its bytes, and the record lands beside it as kept-both (%s)',
    async ([, base]) => {
      useFakeClock();
      const arrival = arrivalAt('photo.png', bytes(120, 90));
      const rig = createRig({ fs: arrivingFs(arrival, stagingFor('photo.png'), base) });
      arrival.folder = rig.folder;
      const theirs = bytes(121, 80);
      rig.cloud.seed('photo.png', theirs);

      await rig.start();
      const reached = await settleTo(
        rig,
        () => rig.files().length === 2 && rig.cloud.uploads.length > 0,
      );

      expect(arrival.landed).not.toBeNull();
      expect(shaOnDisk(rig)).toContain(sha256Bytes(arrival.data));
      expect(reached).toBe(true);
      await rig.settle();
      const sibling = rig.files().find((f) => f.startsWith('photo.png.sync-conflict-')) ?? '';
      expect(sibling).toMatch(/^photo\.png\.sync-conflict-\d{8}-\d{6}-ab12cd34$/);
      expect(rig.files()).toEqual(['photo.png', sibling]);
      expect(hex(rig.read('photo.png'))).toBe(hex(theirs));
      expect(hex(rig.read(sibling))).toBe(hex(arrival.data));
      expect(rig.notices).toEqual([
        { reason: 'asset-kept-both', relPath: 'photo.png', detail: sibling },
      ]);
      expect(rig.cloud.pathsToSha()).toEqual({
        'photo.png': sha256Bytes(theirs),
        [sibling]: sha256Bytes(arrival.data),
      });
      expect(rig.custody.settlements(WS).map((s) => [s.relPath, s.sha256, s.hints])).toEqual([
        ['photo.png', sha256Bytes(theirs), rig.hintsOf('photo.png')],
        [sibling, sha256Bytes(arrival.data), rig.hintsOf(sibling)],
      ]);
    },
  );

  test('a file that lands where a kept-both move just vacated keeps its bytes as its own kept-both sibling', async () => {
    useFakeClock();
    const arrival = arrivalAt('photo.png', bytes(124, 95));
    const rig = createRig({ fs: arrivingFs(arrival, stagingFor('photo.png')) });
    arrival.folder = rig.folder;
    const mine = bytes(122, 70);
    const theirs = bytes(123, 80);
    rig.write('photo.png', mine);
    rig.cloud.seed('photo.png', theirs);

    await rig.start();
    const reached = await settleTo(
      rig,
      () => rig.files().length === 3 && rig.cloud.uploads.length >= 2,
    );

    expect(arrival.landed).not.toBeNull();
    expect(shaOnDisk(rig)).toContain(sha256Bytes(arrival.data));
    expect(reached).toBe(true);
    await rig.settle();
    expect(rig.files()).toHaveLength(3);
    expect(hex(rig.read('photo.png'))).toBe(hex(theirs));
    expect(shaOnDisk(rig).sort()).toEqual(
      [sha256Bytes(mine), sha256Bytes(theirs), sha256Bytes(arrival.data)].sort(),
    );
    expect(rig.notices.map((n) => [n.reason, n.relPath])).toEqual([
      ['asset-kept-both', 'photo.png'],
      ['asset-kept-both', 'photo.png'],
    ]);
    expect(Object.values(rig.cloud.pathsToSha()).sort()).toEqual(
      [sha256Bytes(mine), sha256Bytes(theirs), sha256Bytes(arrival.data)].sort(),
    );
  });

  test('a file that lands where a divergence just moved the local edit keeps its bytes as its own kept-both sibling', async () => {
    useFakeClock();
    const arrival = arrivalAt('photo.png', bytes(128, 95));
    const rig = createRig({ fs: arrivingFs(arrival, stagingFor('photo.png')) });
    arrival.folder = rig.folder;
    const A = bytes(125, 50);
    const mine = bytes(126, 60);
    const theirs = bytes(127, 70);
    const record = rig.seedSettled('photo.png', A);
    rig.write('photo.png', mine);
    rig.cloud.overwrite(record.assetId, theirs);
    rig.lane.touch([rel('photo.png')]);

    const reached = await settleTo(
      rig,
      () => rig.files().length === 3 && rig.cloud.uploads.length >= 2,
    );

    expect(arrival.landed).not.toBeNull();

    expect(shaOnDisk(rig)).toContain(sha256Bytes(arrival.data));

    expect(reached).toBe(true);

    await rig.settle();
    expect(rig.files()).toHaveLength(3);
    expect(hex(rig.read('photo.png'))).toBe(hex(theirs));
    expect(shaOnDisk(rig).sort()).toEqual(
      [sha256Bytes(mine), sha256Bytes(theirs), sha256Bytes(arrival.data)].sort(),
    );
    expect(rig.custody.divergences(WS)).toEqual([]);
    expect(rig.notices.map((n) => [n.reason, n.relPath])).toEqual([
      ['asset-kept-both', 'photo.png'],
      ['asset-kept-both', 'photo.png'],
    ]);
    expect(rig.custody.settlements(WS).find((s) => s.relPath === 'photo.png')?.sha256).toBe(
      sha256Bytes(theirs),
    );
  });

  test('a file that lands on the kept-both sibling name before the occupant moves there keeps its bytes, and the occupant takes a later sibling with its own notice', async () => {
    useFakeClock();
    const arrival = arrivalAt(
      () => conflictSiblingName(rel('photo.png'), new Date(Date.now()), ACTOR),
      bytes(131, 95),
    );
    const rig = createRig({
      fs: arrivingFs(arrival, (op, path) => op === 'mkdir' && path === arrival.folder),
    });
    arrival.folder = rig.folder;
    const mine = bytes(129, 70);
    const theirs = bytes(130, 80);
    rig.write('photo.png', mine);
    rig.cloud.seed('photo.png', theirs);

    await rig.start();
    const reached = await settleTo(
      rig,
      () => rig.files().length === 3 && rig.cloud.uploads.length >= 2,
    );

    expect(arrival.landed).not.toBeNull();
    expect(shaOnDisk(rig)).toContain(sha256Bytes(arrival.data));
    expect(reached).toBe(true);
    await rig.settle();
    const taken = arrival.landed;
    expect(rig.files()).toHaveLength(3);
    expect(hex(rig.read('photo.png'))).toBe(hex(theirs));
    expect(shaOnDisk(rig).sort()).toEqual(
      [sha256Bytes(mine), sha256Bytes(theirs), sha256Bytes(arrival.data)].sort(),
    );
    const kept = rig.files().find((f) => f !== 'photo.png' && hex(rig.read(f)) === hex(mine));
    expect(kept).toBeDefined();
    expect(kept).not.toBe(taken);
    expect(rig.notices).toEqual([
      { reason: 'asset-kept-both', relPath: 'photo.png', detail: kept },
    ]);
  });

  test('a file that lands on a cloud rename target between the probe and the move keeps its bytes', async () => {
    useFakeClock();
    const arrival = arrivalAt('banner.png', bytes(133, 95));
    const rig = createRig({ fs: arrivingFs(arrival, anyMkdir) });
    arrival.folder = rig.folder;
    const P = bytes(132, 68);
    const record = rig.seedSettled('photo.png', P);
    rig.cloud.renameRecord(record.assetId, 'banner.png');

    await rig.start();
    await rig.settle();

    expect(arrival.landed).not.toBeNull();
    expect(shaOnDisk(rig)).toEqual(
      expect.arrayContaining([sha256Bytes(P), sha256Bytes(arrival.data)]),
    );
  });

  test('a file that lands on the origin name a parked upload settles under keeps its bytes as a kept-both sibling, and the parked file stays where it is', async () => {
    useFakeClock();
    const arrival = arrivalAt('a.png', bytes(135, 95));
    let armed = false;
    const rig = createRig({ fs: arrivingFs(arrival, (op) => armed && op === 'mkdir') });
    arrival.folder = rig.folder;
    const mine = bytes(136, 100);
    const settled = rig.seedSettled('a.png', mine);
    await rig.start();
    await rig.settle();
    const parked = parkingPath(rel('a.png'), settled.assetId);
    renameSync(join(rig.folder, 'a.png'), join(rig.folder, parked));
    armed = true;
    rig.cloud.remove(settled.assetId);
    rig.lane.touch([rel('a.png'), parked]);

    await rig.settle({ until: () => arrival.landed !== null });
    await rig.settle();

    expect(arrival.landed).toBe('a.png');
    const sibling = rig.files().find((name) => name.startsWith('a.png.sync-conflict-'));
    expect(rig.files()).toEqual(['a.png', sibling, parked]);
    expect(hex(rig.read(parked))).toBe(hex(mine));
    expect(hex(rig.read(sibling ?? ''))).toBe(hex(arrival.data));
    expect(rig.cloud.pathsToSha()).toEqual({
      'a.png': sha256Bytes(mine),
      [sibling ?? '']: sha256Bytes(arrival.data),
    });
  });
});

describe('AssetLane drops deleted before their upload settled', () => {
  function uploadTrail(rig: Rig): string[] {
    return rig.events.flatMap((event) => {
      switch (event.kind) {
        case 'upload-status':
          return [`${event.relPath} ${event.status.kind}`];
        case 'upload-created':
          return [`${event.relPath} created`];
        case 'upload-settled':
          return [`${event.relPath} settled`];
        default:
          return [];
      }
    });
  }

  function recordDrop(rig: Rig, relPath: string, documentPaths: readonly string[]): void {
    for (const documentPath of documentPaths) {
      rig.custody.recordLink(WS, {
        relPath: rel(relPath),
        documentPath,
        createdMs: Date.now(),
        sha256: dropDigest(rig, relPath),
        localHints: rig.hintsOf(relPath),
      });
    }
  }

  const linkDocs = (rig: Rig, relPath: string): string[] =>
    rig.custody
      .linksOf(WS, pathFold(relPath))
      .map((link) => `${link.documentPath}${link.removing ? ' removing' : ''}`);

  async function until(rig: Rig, done: () => boolean): Promise<void> {
    for (let round = 0; round < 200; round++) {
      if (done()) return;
      await rig.tick();
      await yieldToIo();
      await elapse(STABILITY_MS);
    }
    throw new Error('the lane never reached the awaited state');
  }

  function holdFirstPart(rig: Rig): { readonly held: () => boolean; release(): void } {
    let held = false;
    let release = (): void => {};
    rig.cloud.partGate = (_partNumber, signal) => {
      if (held) return Promise.resolve();
      held = true;
      return new Promise<void>((resolve, reject) => {
        release = resolve;
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    };
    return { held: () => held, release: () => release() };
  }

  test('a lane restarted after a pending drop was deleted reports the drop gone, forgets its upload and its link records', async () => {
    useFakeClock();
    const rig = createRig();
    rig.write('photo.png', bytes(140, 100));
    recordDrop(rig, 'photo.png', ['notes']);
    rig.cloud.refuse('photo.png', { kind: 'transient', unreachable: true });
    await rig.start();
    await elapse(STABILITY_MS);
    await rig.tick();
    await rig.drain();
    expect(uploadTrail(rig)).toEqual(['photo.png settling', 'photo.png waiting-for-connection']);
    expect(rig.custody.uploads(WS).map((row) => row.relPath)).toEqual(['photo.png']);
    await rig.lane.stop();
    rmSync(join(rig.folder, 'photo.png'));
    rig.events.length = 0;

    rig.lane = rig.newLane();
    await rig.start();
    await rig.settle();

    expect(uploadTrail(rig)).toEqual(['photo.png gone']);
    expect(rig.custody.uploads(WS)).toEqual([]);
    expect(linkDocs(rig, 'photo.png')).toEqual([]);
    expect(rig.cloud.uploads.map((upload) => upload.outcome)).toEqual(['transient']);
    expect(rig.files()).toEqual([]);
  });

  test('a lane restarted after a drop deleted mid-upload reports the drop gone, ends the upload and forgets its link records', async () => {
    useFakeClock();
    const rig = createRig();
    rig.write('photo.png', bytes(141, 100));
    recordDrop(rig, 'photo.png', ['notes']);
    const part = holdFirstPart(rig);
    await rig.start();
    await until(rig, part.held);
    expect(uploadTrail(rig)).toEqual(['photo.png settling', 'photo.png created']);
    await rig.lane.stop();
    rig.cloud.partGate = null;
    rmSync(join(rig.folder, 'photo.png'));
    rig.events.length = 0;

    rig.lane = rig.newLane();
    await rig.start();
    await rig.settle();

    expect(uploadTrail(rig)).toEqual(['photo.png gone']);
    expect(rig.cloud.calls.filter((call) => !call.startsWith('part'))).toEqual([
      'create photo.png',
      'status upload-1',
      'end upload-1',
    ]);
    expect(rig.cloud.pathsToSha()).toEqual({});
    expect(rig.custody.uploads(WS)).toEqual([]);
    expect(linkDocs(rig, 'photo.png')).toEqual([]);
  });

  test('a drop deleted mid-upload reports gone once while its discard is in flight, then forgets its link records, and touches no page', async () => {
    useFakeClock();
    const rig = createRig();
    rig.cloud.pages.set('notes', ['photo.png']);
    rig.write('photo.png', bytes(142, 100));
    recordDrop(rig, 'photo.png', ['notes']);
    const part = holdFirstPart(rig);
    let endDiscard = (): void => {};
    rig.cloud.endGate = () => {
      const { promise, resolve } = Promise.withResolvers<void>();
      endDiscard = resolve;
      return promise;
    };
    try {
      await rig.start();
      await until(rig, part.held);

      rmSync(join(rig.folder, 'photo.png'));
      rig.lane.touch([rel('photo.png')]);
      part.release();
      await until(rig, () => rig.cloud.calls.includes('end upload-1'));
      for (let round = 0; round < 3; round++) {
        await elapse(STABILITY_MS);
        await rig.tick();
        await yieldToIo();
      }
      expect(uploadTrail(rig)).toEqual([
        'photo.png settling',
        'photo.png created',
        'photo.png gone',
      ]);
      expect(linkDocs(rig, 'photo.png')).toEqual(['notes']);
    } finally {
      endDiscard();
    }
    await rig.settle();

    expect(uploadTrail(rig)).toEqual(['photo.png settling', 'photo.png created', 'photo.png gone']);
    expect(rig.custody.uploads(WS)).toEqual([]);
    expect(linkDocs(rig, 'photo.png')).toEqual([]);
    expect(rig.cloud.linkRewrites).toEqual([]);
    expect(rig.cloud.linkRemovals).toEqual([]);
    expect(Object.fromEntries(rig.cloud.pages)).toEqual({ notes: ['photo.png'] });
    expect(rig.files()).toEqual([]);
  });

  test('a page link another drop’s fix moved onto the deleted drop’s name is kept', async () => {
    useFakeClock();
    const rig = createRig();
    rig.write('photo.png', bytes(144, 100));
    recordDrop(rig, 'photo.png', ['notes']);
    rig.custody.recordLink(WS, {
      relPath: rel('shot.png'),
      documentPath: 'other',
      createdMs: Date.now(),
      sha256: sha256Bytes(bytes(145, 100)),
    });
    rig.custody.moveLink(WS, pathFold('shot.png'), 'other', rel('photo.png'), null);
    rig.cloud.refuse('photo.png', { kind: 'transient', unreachable: true });
    await rig.start();
    await elapse(STABILITY_MS);
    await rig.tick();
    await rig.drain();
    await rig.lane.stop();
    rmSync(join(rig.folder, 'photo.png'));

    rig.lane = rig.newLane();
    await rig.start();
    await rig.settle();

    expect(rig.custody.uploads(WS)).toEqual([]);
    expect(linkDocs(rig, 'photo.png')).toEqual(['other']);
  });

  test('a drop the uploader removed keeps the link records its removal still has to clear when its upload is dropped', async () => {
    useFakeClock();
    const rig = createRig();
    rig.cloud.pages.set('notes', ['photo.png']);
    rig.write('photo.png', bytes(143, 100));
    recordDrop(rig, 'photo.png', ['notes']);
    rig.cloud.refuse('photo.png', { kind: 'transient', unreachable: true });
    rig.cloud.answerRemovals({ kind: 'transient', unreachable: true });
    await rig.start();
    await elapse(STABILITY_MS);
    await rig.tick();
    await rig.drain();
    expect(rig.custody.uploads(WS).map((row) => row.relPath)).toEqual(['photo.png']);

    const digest = dropDigest(rig, 'photo.png');
    rmSync(join(rig.folder, 'photo.png'));
    expect(rig.lane.removeLinks(rel('photo.png'), digest)).toBe(1);
    rig.lane.touch([rel('photo.png')]);
    await until(rig, () => rig.custody.uploads(WS).length === 0);

    expect(linkDocs(rig, 'photo.png')).toEqual(['notes removing']);
    expect(rig.cloud.linkRemovals).toHaveLength(1);
  });
});

describe('AssetLane statuses inherited from the app after a restart', () => {
  function uploadTrail(rig: Rig): string[] {
    return rig.events.flatMap((event) => {
      switch (event.kind) {
        case 'upload-status':
          return [`${event.relPath} ${event.status.kind}`];
        case 'upload-created':
          return [`${event.relPath} created`];
        case 'upload-settled':
          return [`${event.relPath} settled`];
        default:
          return [];
      }
    });
  }

  function handOver(rig: Rig, relPath: string): void {
    rig.handOverPending = true;
    rig.lane.uploadNow({
      relPath: rel(relPath),
      sha256: sha256Bytes(rig.read(relPath)),
      hints: rig.hintsOf(relPath),
    });
  }

  const offlineTick = (rig: Rig): Promise<void> => rig.schedule(() => rig.lane.tick(null));

  async function dropAfterFailedListing(rig: Rig, relPath: string, seed: number): Promise<void> {
    await offlineTick(rig);
    rig.write(relPath, bytes(seed, 3_000));
    handOver(rig, relPath);
    await elapse(0);
    await rig.drain();
    expect(uploadTrail(rig)).toEqual([`${relPath} waiting-for-connection`]);
    expect(rig.custody.uploads(WS)).toEqual([]);
  }

  async function restart(rig: Rig, inherited: readonly string[]): Promise<void> {
    await rig.lane.stop();
    rig.events.length = 0;
    rig.lane = rig.newLane();
    rig.lane.inheritStatuses(inherited.map(rel));
    await elapse(0);
  }

  test('a lane restarted offline reports gone for an inherited pending drop that has no upload row and is no longer on disk', async () => {
    useFakeClock();
    const rig = createRig();
    await dropAfterFailedListing(rig, 'drop.png', 150);
    rmSync(join(rig.folder, 'drop.png'));

    await restart(rig, ['drop.png']);
    await offlineTick(rig);
    expect(uploadTrail(rig)).toEqual(['drop.png gone']);

    await offlineTick(rig);
    await rig.start();
    await rig.settle();
    expect(uploadTrail(rig)).toEqual(['drop.png gone']);
    expect(rig.cloud.uploads).toEqual([]);
  });

  test('a lane restarted online reports gone for an inherited pending drop that has no upload row and is no longer on disk', async () => {
    useFakeClock();
    const rig = createRig();
    await dropAfterFailedListing(rig, 'drop.png', 151);
    rmSync(join(rig.folder, 'drop.png'));

    await restart(rig, ['drop.png']);
    await rig.start();
    await rig.settle();

    expect(uploadTrail(rig)).toEqual(['drop.png gone']);
    expect(rig.cloud.uploads).toEqual([]);
  });

  test('a lane restarted offline reports gone for an inherited drop whose upload row was written but never created', async () => {
    useFakeClock();
    const rig = createRig();
    rig.write('photo.png', bytes(152, 100));
    rig.cloud.refuse('photo.png', { kind: 'transient', unreachable: true });
    await rig.start();
    await elapse(STABILITY_MS);
    await rig.tick();
    await rig.drain();
    expect(uploadTrail(rig)).toEqual(['photo.png settling', 'photo.png waiting-for-connection']);
    expect(rig.custody.uploads(WS).map((row) => [row.relPath, row.server])).toEqual([
      ['photo.png', null],
    ]);
    rmSync(join(rig.folder, 'photo.png'));

    await restart(rig, ['photo.png']);
    await offlineTick(rig);

    expect(uploadTrail(rig)).toEqual(['photo.png gone']);
  });

  test('a lane restarted offline reports gone for an inherited drop deleted mid-upload, and the connection’s return reports nothing more', async () => {
    useFakeClock();
    const rig = createRig();
    rig.write('photo.png', bytes(156, 100));
    let held = false;
    rig.cloud.partGate = (_partNumber, signal) => {
      if (held) return Promise.resolve();
      held = true;
      return new Promise<void>((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    };
    await rig.start();
    for (let round = 0; round < 200 && !held; round++) {
      await rig.tick();
      await yieldToIo();
      await elapse(STABILITY_MS);
    }
    expect(uploadTrail(rig)).toEqual(['photo.png settling', 'photo.png created']);
    rig.cloud.partGate = null;
    rmSync(join(rig.folder, 'photo.png'));

    await restart(rig, ['photo.png']);
    await offlineTick(rig);
    expect(uploadTrail(rig)).toEqual(['photo.png gone']);

    await rig.start();
    await rig.settle();
    expect(uploadTrail(rig)).toEqual(['photo.png gone']);
    expect(rig.custody.uploads(WS)).toEqual([]);
  });

  test('an inherited pending drop still on disk is never reported gone, offline or online, and uploads once the connection returns', async () => {
    useFakeClock();
    const rig = createRig();
    await dropAfterFailedListing(rig, 'drop.png', 153);

    await restart(rig, ['drop.png']);
    await offlineTick(rig);
    await offlineTick(rig);
    expect(uploadTrail(rig)).not.toContain('drop.png gone');

    await rig.start();
    await rig.settle();

    expect(uploadTrail(rig)).not.toContain('drop.png gone');
    expect(uploadTrail(rig).at(-1)).toBe('drop.png settled');
    expect(rig.cloud.uploads.map((upload) => [upload.name, upload.outcome])).toEqual([
      ['drop.png', 'stored'],
    ]);
  });

  test('an inherited held file whose hold is still open keeps its hold and is never reported gone', async () => {
    useFakeClock();
    const rig = createRig();
    rig.write('bad.png', bytes(154, 100));
    rig.cloud.refuse('bad.png', { kind: 'too-large' });
    await rig.start();
    await elapse(STABILITY_MS);
    await rig.tick();
    await rig.drain();
    await rig.settle();
    expect(uploadTrail(rig)).toContain('bad.png held');

    await restart(rig, ['bad.png']);
    await offlineTick(rig);
    await rig.start();
    await rig.settle();

    expect(uploadTrail(rig)).not.toContain('bad.png gone');
    expect(rig.custody.holds(WS).map((hold) => hold.relPath)).toEqual(['bad.png']);
  });

  test('a path the restarted lane already reported keeps its fresh status when an inheritance names it', async () => {
    useFakeClock();
    const rig = createRig();
    await dropAfterFailedListing(rig, 'drop.png', 155);
    await rig.lane.stop();
    rig.events.length = 0;
    rig.lane = rig.newLane();
    await offlineTick(rig);
    handOver(rig, 'drop.png');
    await elapse(0);
    await rig.drain();
    expect(uploadTrail(rig)).toEqual(['drop.png waiting-for-connection']);

    rig.lane.inheritStatuses([rel('drop.png')]);
    await elapse(0);
    await offlineTick(rig);

    expect(uploadTrail(rig)).toEqual(['drop.png waiting-for-connection']);
  });
});

describe('AssetLane uploads and the account that started them', () => {
  const OWNER = 'principal-owner';
  const OTHER = 'principal-other';

  async function openCloudUpload(
    rig: Rig,
    relPath: string,
    data: Uint8Array,
    owner?: string,
  ): Promise<string> {
    rig.write(relPath, data);
    const sha256 = sha256Bytes(data);
    const key = `legacy-${relPath}`;
    const created = await rig.cloud.createUpload({
      name: relPath,
      size: data.byteLength,
      contentType: 'image/jpeg',
      sha256,
      idempotencyKey: key,
      target: { kind: 'mint', folder: '' },
    });
    if (created.kind !== 'created')
      throw new Error(`expected a created upload, got ${created.kind}`);
    rig.custody.openUpload(WS, {
      relPath: rel(relPath),
      cloudName: rel(relPath),
      intent: { kind: 'mint', supersedes: null },
      idempotencyKey: key,
      sha256,
      hints: rig.hintsOf(relPath),
      createdMs: 1,
      ...(owner === undefined ? {} : { owner }),
    });
    rig.custody.uploadCreated(WS, pathFold(relPath), key, created.plan, rel(relPath));
    rig.cloud.callers.length = 0;
    rig.cloud.calls.length = 0;
    return created.plan.uploadId;
  }

  function seedUnresolvedLink(rig: Rig, name: string, data: Uint8Array, removing: boolean) {
    const db = new DatabaseSync(rig.custodyPath);
    try {
      db.prepare(
        `INSERT INTO asset_link (workspace_id, rel_path_fold, rel_path, doc_name, created_at,
         local_fold, local_path, sha256, removing) VALUES (?, ?, ?, '//unresolved/private.md', 1, ?, ?, ?, ?)`,
      ).run(WS, pathFold(name), name, pathFold(name), name, sha256Bytes(data), Number(removing));
    } finally {
      db.close();
    }
  }

  test('Discard keeps uploads and unsent files with unresolved links without editing the pages', async () => {
    const warn = vi.fn();
    const rig = createRig({
      mode: 'upload-only',
      principal: () => OWNER,
      logger: { ...SILENT, warn },
    });
    const data = bytes(52, 72);
    await openCloudUpload(rig, 'private.jpg', data, OWNER);
    await openCloudUpload(rig, 'other.jpg', bytes(54, 72), OWNER);
    rig.write('unsent.jpg', data);
    rig.cloud.pages.set('verified.md', ['private.jpg', 'unsent.jpg']);
    seedUnresolvedLink(rig, 'private.jpg', data, false);
    seedUnresolvedLink(rig, 'unsent.jpg', data, false);
    await rig.lane.stop();
    rig.lane = rig.newLane();

    expect(await rig.lane.endUploads('discard')).toEqual({
      ended: 1,
      unreachable: 2,
      refused: 0,
      owed: 0,
    });
    expect(rig.files()).toEqual(['private.jpg', 'unsent.jpg']);
    expect(rig.custody.uploads(WS).map(({ relPath }) => relPath)).toEqual(['private.jpg']);
    expect(rig.tap.count('endUpload')).toBe(1);
    expect(rig.tap.count('removeAssetLinks')).toBe(0);
    expect(warn).toHaveBeenCalledWith(
      { event: 'asset.link-record.unresolved', count: 2 },
      expect.stringContaining('support'),
    );
    expect(JSON.stringify(warn.mock.calls)).not.toContain('private');
    expect(await rig.lane.drained()).toBe(false);

    await rig.lane.stop();
    const db = new DatabaseSync(rig.custodyPath);
    try {
      db.prepare(
        `UPDATE asset_link SET doc_name = 'verified.md'
         WHERE workspace_id = ? AND doc_name = '//unresolved/private.md' AND removing = 1`,
      ).run(WS);
    } finally {
      db.close();
    }
    rig.lane = rig.newLane();
    expect(await rig.lane.endUploads('discard')).toEqual({
      ended: 2,
      unreachable: 0,
      refused: 0,
      owed: 0,
    });
    expect(rig.cloud.pages.get('verified.md')).toEqual([]);
    expect(await rig.lane.drained()).toBe(true);
  });

  test('a migrated pending removal prevents a queued upload end from replaying or handing off', async () => {
    const rig = createRig({ mode: 'upload-only', principal: () => OWNER });
    const data = bytes(53, 72);
    const uploadId = await openCloudUpload(rig, 'pending.jpg', data, OWNER);
    rig.custody.recordOwedEnd(WS, { uploadId, owner: OWNER, mode: 'discard', recordedMs: 1 });
    seedUnresolvedLink(rig, 'pending.jpg', data, true);
    await rig.lane.stop();
    rig.lane = rig.newLane();
    await rig.start();
    await rig.drain();
    expect(rig.lane.workStatus()).toBe('blocked');
    expect(rig.tap.count('endUpload')).toBe(0);
    expect(rig.tap.count('removeAssetLinks')).toBe(0);
    expect(rig.custody.owedEnds(WS, OWNER)).toHaveLength(1);
    expect(await rig.lane.endUploads('abandon')).toEqual({
      ended: 0,
      unreachable: 1,
      refused: 0,
      owed: 0,
    });
    expect(rig.read('pending.jpg')).toEqual(data);
  });

  test.each([
    { entry: 'oweEnds', end: (lane: AssetLane) => lane.oweEnds(), ended: false },
    { entry: 'endUploads', end: (lane: AssetLane) => lane.endUploads('abandon'), ended: true },
  ] as const)(
    'a tick already past the park check when $entry parks the lane is waited out and sends nothing',
    async ({ end, ended }) => {
      const { promise: gate, resolve: release } = Promise.withResolvers<void>();
      let armed = false;
      let held = false;
      const rig = createRig({
        mode: 'upload-only',
        principal: () => OWNER,
        fs: {
          ...defaultAssetLaneFs,
          async lstat(absPath) {
            if (armed && !held && absPath.endsWith('photo.jpg')) {
              held = true;
              await gate;
            }
            return defaultAssetLaneFs.lstat(absPath);
          },
        },
      });
      const uploadId = await openCloudUpload(rig, 'photo.jpg', bytes(48, 72), OWNER);

      try {
        armed = true;
        const ticking = rig.tick();
        await yieldUntil(() => held, 'the tick never reached its observation of the upload');
        let returned = false;
        const ending = end(rig.lane).then(() => {
          returned = true;
        });
        await yieldToIo();
        const returnedWhileHeld = returned;
        release();
        await ending;
        await ticking;
        await rig.drainTransfers();

        expect({ returnedWhileHeld, calls: rig.cloud.calls }).toEqual({
          returnedWhileHeld: false,
          calls: ended ? [`end ${uploadId}`] : [],
        });
      } finally {
        release();
      }
    },
  );

  test('oweEnds records the owed end of every created upload before it waits', async () => {
    const rig = createRig({ mode: 'upload-only', principal: () => OWNER });
    const uploadId = await openCloudUpload(rig, 'kept.jpg', bytes(51, 72), OWNER);
    const { promise: gate, resolve: release } = Promise.withResolvers<void>();
    const holding = rig.schedule(() => gate);

    try {
      let returned = false;
      const owing = rig.lane.oweEnds().then((owed) => {
        returned = true;
        return owed;
      });
      await yieldToIo();
      const owedWhileHeld = rig.custody.owedEnds(WS, OWNER).map((end) => [end.uploadId, end.mode]);
      const returnedWhileHeld = returned;
      release();

      expect({ returnedWhileHeld, owedWhileHeld, owed: await owing }).toEqual({
        returnedWhileHeld: false,
        owedWhileHeld: [[uploadId, 'abandon']],
        owed: 1,
      });
      expect(rig.custody.owedEnds(WS, OWNER)).toHaveLength(1);
    } finally {
      release();
      await holding;
    }
  });

  test('a tick replaying owed ends when oweEnds parks the lane sends no further end', async () => {
    const { promise: gate, resolve: release } = Promise.withResolvers<void>();
    const rig = createRig({ mode: 'upload-only', principal: () => OWNER });
    const first = await openCloudUpload(rig, 'first.jpg', bytes(52, 72), OWNER);
    const second = await openCloudUpload(rig, 'second.jpg', bytes(53, 72), OWNER);
    for (const [recordedMs, uploadId] of [first, second].entries()) {
      rig.custody.recordOwedEnd(WS, { uploadId, owner: OWNER, mode: 'abandon', recordedMs });
    }
    let held = false;
    rig.cloud.endGate = async (uploadId) => {
      if (uploadId !== first) return;
      held = true;
      await gate;
    };

    try {
      const ticking = rig.tick();
      await yieldUntil(() => held, 'the tick never replayed the first owed end');
      const owing = rig.lane.oweEnds();
      await yieldToIo();
      release();
      await owing;
      await ticking;
      await rig.drainTransfers();

      expect({
        calls: rig.cloud.calls,
        owed: rig.custody.owedEnds(WS, OWNER).map((end) => end.uploadId),
      }).toEqual({ calls: [`end ${first}`], owed: [second] });
    } finally {
      release();
    }
  });

  test('a tick past the park check when oweEnds parks applies none of its plan', async () => {
    const { promise: gate, resolve: release } = Promise.withResolvers<void>();
    let armed = false;
    let held = false;
    const rig = createRig({
      mode: 'upload-only',
      principal: () => OWNER,
      fs: {
        ...defaultAssetLaneFs,
        async lstat(absPath) {
          if (armed && !held && absPath.endsWith('drop.jpg')) {
            held = true;
            await gate;
          }
          return defaultAssetLaneFs.lstat(absPath);
        },
      },
    });
    const data = bytes(54, 72);
    rig.write('drop.jpg', data);
    rig.custody.openUpload(WS, {
      relPath: rel('drop.jpg'),
      cloudName: rel('drop.jpg'),
      intent: { kind: 'mint', supersedes: null },
      idempotencyKey: 'drop-key',
      sha256: sha256Bytes(data),
      hints: rig.hintsOf('drop.jpg'),
      createdMs: 1,
      owner: OWNER,
    });
    rmSync(join(rig.folder, 'drop.jpg'));
    const before = rig.custody.uploads(WS);

    try {
      armed = true;
      const ticking = rig.tick();
      await yieldUntil(() => held, 'the tick never reached its observation of the upload');
      const owing = rig.lane.oweEnds();
      await yieldToIo();
      release();
      await owing;
      await ticking;
      await rig.drainTransfers();

      expect(rig.custody.uploads(WS)).toEqual(before);
    } finally {
      release();
    }
  });

  test('oweEnds owes an abandon for an upload whose create lands while it waits', async () => {
    const { promise: gate, resolve: release } = Promise.withResolvers<void>();
    let held = false;
    const rig = createRig({ mode: 'upload-only', principal: () => OWNER });
    rig.cloud.createGate = async () => {
      held = true;
      await gate;
    };
    rig.write('late.jpg', bytes(55, 72));

    try {
      await rig.start();
      for (let round = 0; round < 40 && !held; round++) {
        await elapse(STABILITY_MS);
        await rig.tick();
      }
      await yieldUntil(() => held, 'the lane never sent the create');
      const serverAtPark = rig.custody.uploads(WS).map((row) => row.server);
      const owing = rig.lane.oweEnds();
      await yieldToIo();
      release();
      const owed = await owing;

      expect({
        serverAtPark,
        owed,
        created: rig.custody.uploads(WS).map((row) => row.server?.uploadId),
        owedEnds: rig.custody.owedEnds(WS, OWNER).map((end) => [end.uploadId, end.mode]),
      }).toEqual({
        serverAtPark: [null],
        owed: 1,
        created: ['upload-1'],
        owedEnds: [['upload-1', 'abandon']],
      });
    } finally {
      release();
    }
  });

  test.each([
    { code: 'EACCES', hold: 'permission' },
    { code: 'ELOOP', hold: 'path-refused' },
    { code: 'ENAMETOOLONG', hold: 'path-refused' },
    { code: 'ESTALE', hold: 'none' },
    { code: 'EBUSY', hold: 'none' },
  ] as const)(
    'a first refusal of the spelling check with $code opens hold $hold, logs once, and clears on recovery without releasing unrelated holds',
    async ({ code, hold }) => {
      const reason = hold === 'none' ? null : hold;
      useFakeClock();
      let admission: PathAdmission = {
        kind: 'unavailable',
        error: Object.assign(new Error('spelling check failed'), { code }),
      };
      const warn = vi.fn();
      const rig = createRig({
        mode: 'upload-only',
        principal: () => OWNER,
        backoffMs: [100],
        assetAdmission: (path) => (path === 'private.jpg' ? admission : PATH_ADMITTED),
        logger: { ...SILENT, warn },
      });
      const data = bytes(63, 90);
      await openCloudUpload(rig, 'private.jpg', data, OWNER);
      rig.write('other.jpg', data);
      const unrelated = {
        subject: { kind: 'path' as const, fold: pathFold('other.jpg') },
        relPath: rel('other.jpg'),
        reason: 'name-refused' as const,
        fingerprint: { kind: 'name' as const, path: rel('other.jpg') },
        firstSeenMs: Date.now(),
      };
      rig.custody.openHold(WS, unrelated);
      await rig.start();
      await rig.tick();
      await rig.tick();
      expect(warn.mock.calls).toEqual([
        [{ relPath: 'private.jpg', code, err: expect.any(Error) }, expect.any(String)],
      ]);
      const held = rig.custody.holdFor(WS, { kind: 'path', fold: pathFold('private.jpg') });
      expect(held === null ? null : { reason: held.reason, fingerprint: held.fingerprint }).toEqual(
        reason === null ? null : { reason, fingerprint: { kind: 'spelling' } },
      );
      expect(rig.surface.projected?.filter(([subject]) => subject === 'asset:private.jpg')).toEqual(
        reason === null ? [] : [['asset:private.jpg', reason, 'private.jpg']],
      );
      expect(rig.tap.count('readRange')).toBe(0);
      expect(rig.tap.count('unlink')).toBe(0);

      await rig.lane.stop();
      admission = PATH_ADMITTED;
      rig.lane = rig.newLane();
      await rig.start();
      expect(rig.custody.holdFor(WS, { kind: 'path', fold: pathFold('private.jpg') })).toBeNull();
      expect(rig.custody.holdFor(WS, unrelated.subject)).toEqual(unrelated);
    },
  );

  test('spelling-check diagnostics preserve another hold on the same path and restart after recovery', () => {
    const error = Object.assign(new Error('spelling check denied'), { code: 'EACCES' });
    let admission: PathAdmission = { kind: 'unavailable', error };
    const warn = vi.fn();
    const rig = createRig({ assetAdmission: () => admission, logger: { ...SILENT, warn } });
    const held = {
      subject: { kind: 'path' as const, fold: pathFold('private.jpg') },
      relPath: rel('private.jpg'),
      reason: 'name-refused' as const,
      fingerprint: { kind: 'name' as const, path: rel('private.jpg') },
      firstSeenMs: Date.now(),
    };
    rig.custody.openHold(WS, held);
    expect(rig.lane.routesToAsset(rel('private.jpg'))).toBe(true);
    expect(rig.lane.routesToAsset(rel('private.jpg'))).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(rig.custody.holdFor(WS, held.subject)).toEqual(held);
    admission = PATH_ADMITTED;
    expect(rig.lane.routesToAsset(rel('private.jpg'))).toBe(true);
    expect(rig.custody.holdFor(WS, held.subject)).toEqual(held);
    admission = { kind: 'unavailable', error };
    expect(rig.lane.routesToAsset(rel('private.jpg'))).toBe(true);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(rig.custody.holdFor(WS, held.subject)).toEqual(held);
  });

  test.each(['an upload row', 'a drain mark', 'an owed end'] as const)(
    'PRD-9553: paths whose spelling check keeps failing share retry ticks whatever the jitter (%s)',
    async (state) => {
      useFakeClock();
      const ladderMs = 60_000;
      const jitter = [0.1, 0.9, 0.35, 0.65, 0.5];
      let draws = 0;
      const checks = new Map<string, number>();
      const rig = createRig({
        mode: 'upload-only',
        principal: () => OWNER,
        backoffMs: [ladderMs],
        random: () => jitter[draws++ % jitter.length] ?? 0.5,
        assetAdmission: (path) => {
          checks.set(path, (checks.get(path) ?? 0) + 1);
          return unavailableAdmission();
        },
      });
      const paths = Array.from({ length: 8 }, (_, index) => `held-${index}.jpg`);
      for (const [index, path] of paths.entries()) {
        const data = bytes(index + 1, 90);
        if (state === 'a drain mark') {
          rig.write(path, data);
          rig.custody.markDrain(WS, {
            relPath: rel(path),
            hints: rig.hintsOf(path),
            markedMs: Date.now(),
          });
          continue;
        }
        const uploadId = await openCloudUpload(rig, path, data, OWNER);
        if (state === 'an owed end') {
          rig.custody.recordOwedEnd(WS, {
            uploadId,
            owner: OWNER,
            mode: 'discard',
            recordedMs: Date.now(),
          });
        }
      }
      await rig.start();

      const shortestWaitMs = Math.min(...jitter.map((draw) => jitterBackoff(ladderMs, () => draw)));
      const windowMs = 3 * ladderMs;
      const mostTicks = 2 * Math.ceil(windowMs / shortestWaitMs);
      const ticks = () =>
        spanExporter.getFinishedSpans().filter((span) => span.name === 'daemon.asset.tick').length;
      for (let window = 0; window < 2; window++) {
        const ticksBefore = ticks();
        const checksBefore = new Map(checks);
        await elapse(windowMs);
        expect(ticks() - ticksBefore).toBeGreaterThan(0);
        expect(ticks() - ticksBefore).toBeLessThanOrEqual(mostTicks);
        expect(
          paths.filter((path) => (checks.get(path) ?? 0) === (checksBefore.get(path) ?? 0)),
        ).toEqual([]);
      }
    },
  );

  test.each(['a tick', 'the staged-file check'] as const)(
    'PRD-9553: spelling holds opened for many paths in %s reach the surface in one projection',
    async (batch) => {
      const projectionsFor = async (count: number): Promise<number[]> => {
        const projected: number[] = [];
        const rig = createRig({
          mode: batch === 'a tick' ? 'two-way' : 'upload-only',
          assetAdmission: () => unavailableAdmission(),
          surface: {
            project: (holds) => {
              projected.push(holds.length);
            },
          },
        });
        const paths = Array.from({ length: count }, (_, index) => rel(`held-${index}.jpg`));
        for (const [index, path] of paths.entries()) rig.write(path, bytes(index + 1, 90));
        if (batch === 'a tick') {
          rig.lane.observeWalk(paths);
          await rig.tick();
        } else {
          expect(await rig.lane.drained()).toBe(false);
        }
        return projected;
      };
      expect(await projectionsFor(40)).toEqual([40]);
      expect(await projectionsFor(1)).toEqual([1]);
    },
  );

  test.each([
    { entry: 'a hand-off', projections: [['asset:held.jpg']] },
    { entry: 'Discard', projections: [['asset:held.jpg']] },
    { entry: 'a link removal outside a tick', projections: [['asset:held.jpg']] },
    { entry: 'the link pump at the end of a tick', projections: [[], ['asset:held.jpg']] },
  ] as const)(
    'PRD-9553: a spelling hold opened by $entry reaches the surface',
    async ({ entry, projections }) => {
      const projected: string[][] = [];
      const rig = createRig({
        principal: () => OWNER,
        assetAdmission: (path) =>
          path === 'held.jpg' ? unavailableAdmission() : testAdmission(true),
        surface: {
          project: (holds) => {
            projected.push(holds.map((hold) => assetStuckSubject(hold.subject)));
          },
        },
      });
      const data = bytes(63, 90);
      if (entry === 'a hand-off') {
        rig.write('held.jpg', data);
        expect(rig.lane.routesToAsset(rel('held.jpg'))).toBe(true);
      } else if (entry === 'Discard') {
        await openCloudUpload(rig, 'held.jpg', data, OWNER);
        await rig.lane.endUploads('discard');
      } else {
        rig.custody.recordLink(WS, {
          relPath: rel('held.jpg'),
          documentPath: 'notes',
          sha256: sha256Bytes(data),
          createdMs: Date.now(),
        });
        if (entry === 'a link removal outside a tick') {
          rig.lane.removeLinks(rel('held.jpg'), sha256Bytes(data));
          await Promise.resolve();
        } else {
          rig.custody.markLinksRemoved(WS, pathFold('held.jpg'), sha256Bytes(data));
          await rig.tick();
        }
      }
      expect(projected).toEqual(projections);
    },
  );

  test('PRD-9553: direct Discard acts on one spelling-check verdict per upload, so a verdict that recovers mid-Discard ends nothing', async () => {
    let checks = 0;
    const rig = createRig({
      principal: () => OWNER,
      assetAdmission: () => (checks++ === 0 ? unavailableAdmission() : PATH_ADMITTED),
    });
    const data = bytes(63, 90);
    await openCloudUpload(rig, 'private.jpg', data, OWNER);
    rig.custody.recordLink(WS, {
      relPath: rel('private.jpg'),
      documentPath: 'notes',
      sha256: sha256Bytes(data),
      createdMs: Date.now(),
    });
    const uploads = rig.custody.uploads(WS);
    const links = rig.custody.linksOf(WS, pathFold('private.jpg'));

    expect(await rig.lane.endUploads('discard')).toEqual({
      ended: 0,
      unreachable: 1,
      refused: 0,
      owed: 0,
    });
    expect(rig.tap.count('endUpload')).toBe(0);
    expect(rig.tap.count('removeAssetLinks')).toBe(0);
    expect(rig.custody.uploads(WS)).toEqual(uploads);
    expect(rig.custody.linksOf(WS, pathFold('private.jpg'))).toEqual(links);
  });

  test.each(['excluded', 'unavailable'] as const)(
    'PRD-9553: direct Discard keeps an unsent staged file whose spelling check turns %s while another upload ends',
    async (turnsTo) => {
      let late: PathAdmission = PATH_ADMITTED;
      const rig = createRig({
        mode: 'upload-only',
        principal: () => OWNER,
        assetAdmission: (path) => (path === 'staged.jpg' ? late : PATH_ADMITTED),
      });
      await openCloudUpload(rig, 'sent.jpg', bytes(61, 90), OWNER);
      const staged = bytes(62, 90);
      rig.write('staged.jpg', staged);
      rig.cloud.endGate = async () => {
        late = turnsTo === 'excluded' ? PATH_EXCLUDED : unavailableAdmission();
      };

      expect(await rig.lane.endUploads('discard')).toEqual({
        ended: 1,
        unreachable: turnsTo === 'unavailable' ? 1 : 0,
        refused: 0,
        owed: 0,
      });
      expect(rig.read('staged.jpg')).toEqual(staged);
      expect(rig.files()).not.toContain('sent.jpg');
    },
  );

  test.each(['excluded', 'unavailable'] as const)(
    'PRD-9553: direct Discard leaves an upload whose spelling check turns %s while another upload ends for the next Discard',
    async (turnsTo) => {
      let late: PathAdmission = PATH_ADMITTED;
      const rig = createRig({
        principal: () => OWNER,
        assetAdmission: (path) => (path === 'later.jpg' ? late : PATH_ADMITTED),
      });
      const earlierId = await openCloudUpload(rig, 'earlier.jpg', bytes(61, 90), OWNER);
      const laterData = bytes(62, 90);
      await openCloudUpload(rig, 'later.jpg', laterData, OWNER);
      const laterRow = rig.custody.uploads(WS).find((row) => row.relPath === 'later.jpg');
      rig.cloud.endGate = async () => {
        late = turnsTo === 'excluded' ? PATH_EXCLUDED : unavailableAdmission();
      };

      expect(await rig.lane.endUploads('discard')).toEqual({
        ended: 1,
        unreachable: 1,
        refused: 0,
        owed: 0,
      });
      expect(rig.cloud.calls.filter((call) => call.startsWith('end '))).toEqual([
        `end ${earlierId}`,
      ]);
      expect(rig.custody.uploads(WS)).toEqual([laterRow]);
      expect(rig.read('later.jpg')).toEqual(laterData);
    },
  );

  test('PRD-9553: direct Discard leaves an excluded upload whole when its spelling check fails while staged files are listed', async () => {
    let admission: PathAdmission = PATH_EXCLUDED;
    const rig = createRig({
      mode: 'upload-only',
      principal: () => OWNER,
      assetAdmission: () => admission,
      fs: {
        ...defaultAssetLaneFs,
        async list(dir) {
          admission = unavailableAdmission();
          return defaultAssetLaneFs.list(dir);
        },
      },
    });
    const data = bytes(63, 90);
    await openCloudUpload(rig, 'private.jpg', data, OWNER);
    rig.custody.recordLink(WS, {
      relPath: rel('private.jpg'),
      documentPath: 'notes',
      sha256: sha256Bytes(data),
      createdMs: Date.now(),
    });
    const uploads = rig.custody.uploads(WS);
    const links = rig.custody.linksOf(WS, pathFold('private.jpg'));

    expect(await rig.lane.endUploads('discard')).toEqual({
      ended: 0,
      unreachable: 1,
      refused: 0,
      owed: 0,
    });
    expect(rig.cloud.calls.filter((call) => call.startsWith('end '))).toEqual([]);
    expect(rig.custody.uploads(WS)).toEqual(uploads);
    expect(rig.custody.linksOf(WS, pathFold('private.jpg'))).toEqual(links);
    expect(rig.read('private.jpg')).toEqual(data);
  });

  test.each(['not-uploader', 'lost-access'] as const)(
    'PRD-9553: direct Discard keeps custody of an excluded upload whose spelling check fails during a %s answer',
    async (answer) => {
      let admission: PathAdmission = PATH_EXCLUDED;
      const rig = createRig({
        mode: 'upload-only',
        principal: () => OWNER,
        assetAdmission: () => admission,
      });
      const data = bytes(63, 90);
      await openCloudUpload(rig, 'private.jpg', data, OWNER);
      const uploads = rig.custody.uploads(WS);
      rig.cloud.answerEnds({ kind: answer });
      rig.cloud.endGate = async () => {
        admission = unavailableAdmission();
      };

      expect(await rig.lane.endUploads('discard')).toEqual({
        ended: 0,
        unreachable: 0,
        refused: 1,
        owed: 0,
      });
      expect(rig.custody.uploads(WS)).toEqual(uploads);
      expect(rig.read('private.jpg')).toEqual(data);
    },
  );

  test.each([
    { turns: 'ignored', late: PATH_EXCLUDED, uploadsLeft: 0 },
    { turns: 'unverifiable', late: unavailableAdmission(), uploadsLeft: 1 },
  ])(
    'PRD-9553: an ended upload keeps its staged file when the file turns $turns before it is removed',
    async ({ late, uploadsLeft }) => {
      let admission: PathAdmission = PATH_ADMITTED;
      let ended = false;
      const rig = createRig({
        mode: 'upload-only',
        principal: () => OWNER,
        assetAdmission: () => admission,
        fs: {
          ...defaultAssetLaneFs,
          async lstat(absPath) {
            const probe = await defaultAssetLaneFs.lstat(absPath);
            if (ended) admission = late;
            return probe;
          },
        },
      });
      const data = bytes(63, 90);
      await openCloudUpload(rig, 'private.jpg', data, OWNER);
      rig.cloud.endGate = async () => {
        ended = true;
      };

      await rig.lane.endUploads('discard');
      expect(rig.read('private.jpg')).toEqual(data);
      expect(rig.custody.uploads(WS)).toHaveLength(uploadsLeft);
    },
  );

  test.each(['admitted', 'unverifiable, then admitted'] as const)(
    'PRD-9553: a path that turns %s while its exclusion end is in flight keeps its bytes and uploads them',
    async (turn) => {
      useFakeClock();
      let admission: PathAdmission = PATH_EXCLUDED;
      const rig = createRig({
        mode: 'upload-only',
        principal: () => OWNER,
        backoffMs: [100],
        assetAdmission: () => admission,
      });
      const data = bytes(63, 90);
      await openCloudUpload(rig, 'private.jpg', data, OWNER);
      rig.cloud.endGate = async () => {
        admission = turn === 'admitted' ? PATH_ADMITTED : unavailableAdmission();
        rig.cloud.endGate = null;
      };
      await rig.start();
      await rig.drain();
      expect(rig.cloud.calls.filter((call) => call.startsWith('end '))).toHaveLength(1);

      admission = PATH_ADMITTED;
      const uploaded = () => rig.cloud.listing().find((record) => record.path === 'private.jpg');
      await rig.settle({ until: () => uploaded() !== undefined, rounds: 40 });
      expect(uploaded()?.sha256).toBe(sha256Bytes(data));
    },
  );

  test('PRD-9553: an owed end whose spelling check fails during its replay stays owed', async () => {
    let admission: PathAdmission = PATH_ADMITTED;
    const rig = createRig({ principal: () => OWNER, assetAdmission: () => admission });
    const data = bytes(63, 90);
    const uploadId = await openCloudUpload(rig, 'private.jpg', data, OWNER);
    rig.custody.recordOwedEnd(WS, {
      uploadId,
      owner: OWNER,
      mode: 'discard',
      recordedMs: Date.now(),
    });
    rig.cloud.endGate = async () => {
      admission = unavailableAdmission();
    };
    await rig.start();
    expect(rig.cloud.calls.filter((call) => call.startsWith('end '))).toEqual([`end ${uploadId}`]);
    expect(rig.custody.owedEnds(WS, OWNER).map((owed) => owed.uploadId)).toEqual([uploadId]);
    expect(rig.custody.uploads(WS)).toHaveLength(1);
    expect(rig.read('private.jpg')).toEqual(data);
  });

  test('PRD-9553: a Retrying status on a synced file settles once its spelling check recovers', async () => {
    let admission: PathAdmission = {
      kind: 'unavailable',
      error: Object.assign(new Error('locked'), { code: 'EBUSY' }),
    };
    const rig = createRig({ assetAdmission: () => admission });
    rig.seedSettled('photo.jpg', bytes(64, 90));
    rig.lane.observeWalk([rel('photo.jpg')]);
    await rig.tick();
    expect(rig.events).toContainEqual({
      kind: 'upload-status',
      relPath: 'photo.jpg',
      status: { kind: 'retrying' },
    });

    admission = PATH_ADMITTED;
    await rig.tick();
    expect(rig.events).toContainEqual({
      kind: 'upload-settled',
      relPath: 'photo.jpg',
      finalPath: 'photo.jpg',
    });
  });

  test('PRD-9553: a staged file kept only as a possible asset clears its Retrying status once its bytes show it is not one', async () => {
    let admission: PathAdmission = {
      kind: 'unavailable',
      error: Object.assign(new Error('locked'), { code: 'EBUSY' }),
    };
    const rig = createRig({
      mode: 'upload-only',
      assetAdmission: () => admission,
      mayRouteToAssets: (relPath, routed) =>
        routed.kind === 'unavailable' || nameRouter.route(relPath).lane === 'asset',
    });
    rig.write('notes.md', new TextEncoder().encode('# Notes\n'));
    expect(await rig.lane.drained()).toBe(false);
    expect(rig.events).toContainEqual({
      kind: 'upload-status',
      relPath: 'notes.md',
      status: { kind: 'retrying' },
    });

    admission = PATH_ADMITTED;
    expect(await rig.lane.drained()).toBe(true);
    expect(rig.events.at(-1)).toEqual({
      kind: 'upload-status',
      relPath: 'notes.md',
      status: { kind: 'gone' },
    });
  });

  test('PRD-9553: a hand-off read of an unverifiable path reports no Retrying status', () => {
    const rig = createRig({
      assetAdmission: () => ({
        kind: 'unavailable',
        error: Object.assign(new Error('locked'), { code: 'EBUSY' }),
      }),
    });
    expect(rig.lane.routesToAsset(rel('held.jpg'))).toBe(true);
    expect(rig.events.filter((event) => event.kind === 'upload-status')).toEqual([]);
  });

  test('PRD-9553: a failed hold projection after Discard keeps the Discard result and is shown at the next hand-off', async () => {
    let refuseProjection = true;
    const projected: string[][] = [];
    const rig = createRig({
      principal: () => OWNER,
      assetAdmission: (path) => (path === 'held.jpg' ? unavailableAdmission() : PATH_ADMITTED),
      surface: {
        project: (holds) => {
          if (refuseProjection) {
            refuseProjection = false;
            throw new Error('stuck registry write failed');
          }
          projected.push(holds.map((hold) => assetStuckSubject(hold.subject)));
        },
      },
    });
    await openCloudUpload(rig, 'held.jpg', bytes(63, 90), OWNER);
    expect(await rig.lane.endUploads('discard')).toEqual({
      ended: 0,
      unreachable: 1,
      refused: 0,
      owed: 0,
    });
    expect(rig.lane.routesToAsset(rel('other.jpg'))).toBe(true);
    expect(projected).toEqual([['asset:held.jpg']]);
  });

  test('PRD-9553: a failed hold projection after a link removal outside a tick is shown later', async () => {
    let refuseProjection = true;
    const projected: string[][] = [];
    const rig = createRig({
      principal: () => OWNER,
      assetAdmission: (path) => (path === 'held.jpg' ? unavailableAdmission() : PATH_ADMITTED),
      surface: {
        project: (holds) => {
          if (refuseProjection) {
            refuseProjection = false;
            throw new Error('stuck registry write failed');
          }
          projected.push(holds.map((hold) => assetStuckSubject(hold.subject)));
        },
      },
    });
    const data = bytes(63, 90);
    rig.custody.recordLink(WS, {
      relPath: rel('held.jpg'),
      documentPath: 'notes',
      sha256: sha256Bytes(data),
      createdMs: Date.now(),
    });
    rig.lane.removeLinks(rel('held.jpg'), sha256Bytes(data));
    await Promise.resolve();
    expect(projected).toEqual([]);
    expect(rig.lane.routesToAsset(rel('other.jpg'))).toBe(true);
    expect(projected).toEqual([['asset:held.jpg']]);
  });

  test.each([
    { code: 'EBUSY', hold: 'permission' },
    { code: 'ESTALE', hold: 'none' },
  ] as const)(
    'a spelling check that keeps failing with $code shows Retrying and, past the retry ladder, holds as $hold',
    async ({ code, hold }) => {
      useFakeClock();
      const rig = createRig({
        mode: 'upload-only',
        principal: () => OWNER,
        backoffMs: [100],
        assetAdmission: () => ({
          kind: 'unavailable',
          error: Object.assign(new Error('spelling check failed'), { code }),
        }),
      });
      await openCloudUpload(rig, 'private.jpg', bytes(63, 90), OWNER);
      const held = () =>
        rig.custody.holdFor(WS, { kind: 'path', fold: pathFold('private.jpg') })?.reason ?? 'none';

      await rig.start();
      expect(held()).toBe('none');
      expect(rig.events).toContainEqual({
        kind: 'upload-status',
        relPath: 'private.jpg',
        status: { kind: 'retrying' },
      });
      await elapse(1_000);
      expect(held()).toBe(hold);
    },
  );

  test('PRD-9553: a recovered spelling check lets the file upload at once and starts the next failure at the first rung', async () => {
    useFakeClock();
    const failing: PathAdmission = {
      kind: 'unavailable',
      error: Object.assign(new Error('locked'), { code: 'EBUSY' }),
    };
    let admission: PathAdmission = failing;
    const rig = createRig({
      principal: () => OWNER,
      backoffMs: [100, 10_000],
      assetAdmission: () => admission,
    });
    rig.write('photo.jpg', bytes(64, 90));
    await rig.start();
    await elapse(500);
    expect(rig.custody.uploads(WS)).toEqual([]);

    admission = PATH_ADMITTED;
    rig.lane.touch([rel('photo.jpg')]);
    await rig.settle({
      until: () => rig.custody.byFold(WS, pathFold('photo.jpg')) !== null,
      rounds: 20,
    });

    admission = failing;
    rig.lane.touch([rel('photo.jpg')]);
    await elapse(STABILITY_MS);
    const ticks = () =>
      spanExporter.getFinishedSpans().filter((span) => span.name === 'daemon.asset.tick').length;
    const before = ticks();
    await elapse(300);
    expect(ticks()).toBeGreaterThan(before);
  });

  test.each([
    { next: 'ignored', via: 'a hand-off read', admission: PATH_EXCLUDED, status: null },
    { next: 'admitted', via: 'a hand-off read', admission: PATH_ADMITTED, status: null },
    {
      next: 'failing with an unclassified error',
      via: 'a tick',
      admission: {
        kind: 'unavailable',
        error: Object.assign(new Error('stale handle'), { code: 'ESTALE' }),
      },
      status: { kind: 'retrying' },
    },
  ] as const)(
    'PRD-9553: a stored-spelling hold clears itself once its path is $next ($via)',
    async ({ via, admission, status }) => {
      let current: PathAdmission = unavailableAdmission();
      const rig = createRig({
        mode: 'upload-only',
        principal: () => OWNER,
        assetAdmission: () => current,
      });
      await openCloudUpload(rig, 'private.jpg', bytes(63, 90), OWNER);
      await rig.start();
      expect(
        rig.custody.holdFor(WS, { kind: 'path', fold: pathFold('private.jpg') }),
      ).toMatchObject({
        reason: 'permission',
        fingerprint: { kind: 'spelling' },
      });

      current = admission;
      rig.events.length = 0;
      if (via === 'a tick') await rig.tick();
      else rig.lane.routesToAsset(rel('private.jpg'));
      expect(rig.custody.holdFor(WS, { kind: 'path', fold: pathFold('private.jpg') })).toBeNull();
      if (status !== null) {
        expect(rig.events).toContainEqual({
          kind: 'upload-status',
          relPath: 'private.jpg',
          status,
        });
      }
    },
  );

  test('PRD-9553: an ignored path whose occupancy cannot be observed is never written by a cloud download', async () => {
    const rig = createRig({
      assetAdmission: () => PATH_EXCLUDED,
      fs: {
        ...defaultAssetLaneFs,
        async lstat(absPath) {
          if (basename(absPath) === 'private.png') {
            throw Object.assign(new Error('io error'), { code: 'EIO' });
          }
          return defaultAssetLaneFs.lstat(absPath);
        },
      },
    });
    rig.cloud.seed('private.png', bytes(63, 90));
    await rig.tick();
    await rig.drain();
    expect(rig.cloud.fetches).toEqual([]);
    expect(rig.files()).not.toContain('private.png');
  });

  test.each([false, true])(
    'PRD-9553: an unavailable spelling check pauses direct Discard with custody intact until admission recovers to %s',
    async (recovered) => {
      let admitted: boolean | null = null;
      const rig = createRig({
        mode: 'upload-only',
        principal: () => OWNER,
        assetAdmission: () => testAdmission(admitted),
      });
      const data = bytes(63, 90);
      await openCloudUpload(rig, 'private.jpg', data, OWNER);
      rig.custody.recordLink(WS, {
        relPath: rel('private.jpg'),
        documentPath: 'notes',
        sha256: sha256Bytes(data),
        createdMs: Date.now(),
      });
      const uploads = rig.custody.uploads(WS);
      const links = rig.custody.linksOf(WS, pathFold('private.jpg'));

      expect(await rig.lane.endUploads('discard')).toEqual({
        ended: 0,
        unreachable: 1,
        refused: 0,
        owed: 0,
      });
      expect(rig.custody.uploads(WS)).toEqual(uploads);
      expect(rig.custody.linksOf(WS, pathFold('private.jpg'))).toEqual(links);
      expect(rig.tap.count('endUpload')).toBe(0);
      expect(rig.tap.count('removeAssetLinks')).toBe(0);
      expect(rig.tap.count('lstat')).toBe(0);
      expect(rig.tap.count('unlink')).toBe(0);

      admitted = recovered;
      await rig.lane.endUploads('discard');
      expect(rig.custody.uploads(WS)).toEqual([]);
      expect(rig.files().includes('private.jpg')).toBe(!recovered);
    },
  );

  test.each([false, true])(
    'PRD-9553: an unavailable spelling check retains uploads and links during ticks (owed discard=%s)',
    async (owed) => {
      useFakeClock();
      let admitted: boolean | null = null;
      const rig = createRig({
        mode: 'upload-only',
        principal: () => OWNER,
        assetAdmission: () => testAdmission(admitted),
        backoffMs: [100],
      });
      const data = bytes(63, 90);
      const uploadId = await openCloudUpload(rig, 'private.jpg', data, OWNER);
      rig.custody.recordLink(WS, {
        relPath: rel('private.jpg'),
        documentPath: 'notes',
        sha256: sha256Bytes(data),
        createdMs: Date.now(),
      });
      if (owed)
        rig.custody.recordOwedEnd(WS, {
          uploadId,
          owner: OWNER,
          mode: 'discard',
          recordedMs: Date.now(),
        });
      const uploads = rig.custody.uploads(WS);
      const links = rig.custody.linksOf(WS, pathFold('private.jpg'));
      await rig.start();
      await rig.drain();
      expect(rig.custody.uploads(WS)).toEqual(uploads);
      expect(rig.custody.linksOf(WS, pathFold('private.jpg'))).toEqual(links);
      expect(rig.custody.owedEnds(WS, OWNER)).toHaveLength(owed ? 1 : 0);
      expect(rig.tap.count('endUpload')).toBe(0);
      expect(rig.tap.count('lstat')).toBe(0);
      expect(rig.tap.count('readRange')).toBe(0);
      expect(rig.tap.count('unlink')).toBe(0);

      admitted = false;
      await rig.settle({ until: () => rig.custody.uploads(WS).length === 0 });
      expect(rig.custody.uploads(WS)).toEqual([]);
      expect(rig.custody.linksOf(WS, pathFold('private.jpg'))).toEqual([]);
      expect(rig.read('private.jpg')).toEqual(data);
    },
  );

  test('PRD-9553: direct Discard prunes excluded pending links without an upload row or cloud page edits', async () => {
    const rig = createRig({ mode: 'upload-only', assetAdmission: () => PATH_EXCLUDED });
    const data = bytes(63, 90);
    rig.write('private.jpg', data);
    rig.cloud.pages.set('notes', ['private.jpg']);
    rig.custody.recordLink(WS, {
      relPath: rel('private.jpg'),
      documentPath: 'notes',
      sha256: sha256Bytes(data),
      createdMs: Date.now(),
    });
    rig.custody.markLinksRemoved(WS, pathFold('private.jpg'), sha256Bytes(data));
    await rig.lane.endUploads('discard');
    expect(rig.custody.linksOf(WS, pathFold('private.jpg'))).toEqual([]);
    expect(rig.tap.count('removeAssetLinks')).toBe(0);
    expect(rig.cloud.pages.get('notes')).toEqual(['private.jpg']);
    expect(rig.read('private.jpg')).toEqual(data);
  });

  test('PRD-9553: a spelling check becoming unavailable during a discard response pauses its shared ending reaction', async () => {
    let admitted: boolean | null = true;
    const rig = createRig({
      mode: 'upload-only',
      principal: () => OWNER,
      assetAdmission: () => testAdmission(admitted),
    });
    const data = bytes(63, 90);
    await openCloudUpload(rig, 'private.jpg', data, OWNER);
    rig.cloud.endGate = async () => {
      admitted = null;
    };
    await rig.lane.endUploads('discard');
    expect(rig.custody.uploads(WS)).toHaveLength(1);
    expect(rig.tap.count('lstat')).toBe(0);
    expect(rig.tap.count('unlink')).toBe(0);
    expect(rig.read('private.jpg')).toEqual(data);
    rig.cloud.endGate = null;
    admitted = true;
    await rig.lane.endUploads('discard');
    expect(rig.custody.uploads(WS)).toEqual([]);
    expect(rig.files()).not.toContain('private.jpg');
  });

  test('PRD-9553: an unavailable owed upload does not block an admitted owed upload', async () => {
    useFakeClock();
    const rig = createRig({
      mode: 'upload-only',
      principal: () => OWNER,
      assetAdmission: (path) => (path === 'private.jpg' ? unavailableAdmission() : PATH_ADMITTED),
    });
    const data = bytes(63, 90);
    const privateId = await openCloudUpload(rig, 'private.jpg', data, OWNER);
    const publicId = await openCloudUpload(rig, 'public.jpg', data, OWNER);
    rig.custody.recordOwedEnd(WS, {
      uploadId: privateId,
      owner: OWNER,
      mode: 'discard',
      recordedMs: 1,
    });
    rig.custody.recordOwedEnd(WS, {
      uploadId: publicId,
      owner: OWNER,
      mode: 'discard',
      recordedMs: 2,
    });
    await rig.start();
    await rig.drain();
    expect(rig.custody.uploads(WS).map((row) => row.relPath)).toEqual(['private.jpg']);
    expect(rig.custody.owedEnds(WS, OWNER).map((owed) => owed.uploadId)).toEqual([privateId]);
    expect(rig.files()).toEqual(['private.jpg']);
    expect(rig.cloud.calls.filter((call) => call.startsWith('end '))).toEqual([`end ${publicId}`]);
  });

  test('PRD-9553: an unavailable unsent file keeps staging undrained and survives Discard', async () => {
    const rig = createRig({ mode: 'upload-only', assetAdmission: () => unavailableAdmission() });
    const data = bytes(63, 90);
    rig.write('private.jpg', data);
    expect(await rig.lane.drained()).toBe(false);
    expect(await rig.lane.endUploads('discard')).toEqual({
      ended: 0,
      unreachable: 1,
      refused: 0,
      owed: 0,
    });
    expect(rig.read('private.jpg')).toEqual(data);
    expect(rig.tap.count('unlink')).toBe(0);
    expect(await rig.lane.drained()).toBe(false);
  });

  test.each([
    { uploadState: 'unsent', admitted: false },
    { uploadState: 'ended', admitted: false },
    { uploadState: 'complete', admitted: false },
    { uploadState: 'not-uploader', admitted: false },
    { uploadState: 'lost-access', admitted: false },
    { uploadState: 'unsent', admitted: true },
    { uploadState: 'ended', admitted: true },
    { uploadState: 'complete', admitted: true },
  ] as const)(
    'PRD-9553: direct Discard preserves excluded files and deletes admitted files ($uploadState, admitted=$admitted)',
    async ({ uploadState, admitted }) => {
      const rig = createRig({
        mode: 'upload-only',
        principal: () => OWNER,
        assetAdmission: () => testAdmission(admitted),
      });
      const data = bytes(63, 90);
      const name = 'private.jpg';
      if (uploadState === 'unsent') {
        rig.write(name, data);
        rig.custody.openUpload(WS, {
          relPath: rel(name),
          cloudName: rel(name),
          intent: { kind: 'mint', supersedes: null },
          idempotencyKey: 'private-discard',
          sha256: sha256Bytes(data),
          hints: rig.hintsOf(name),
          createdMs: 1,
          owner: OWNER,
        });
      } else {
        const uploadId = await openCloudUpload(rig, name, data, OWNER);
        if (uploadState === 'complete') {
          expect((await rig.cloud.sendPart(uploadId, 1, data, sha256Bytes(data))).kind).toBe(
            'received',
          );
          expect((await rig.cloud.completeUpload(uploadId)).kind).toBe('completed');
        }
        if (uploadState === 'not-uploader' || uploadState === 'lost-access') {
          rig.cloud.answerEnds({ kind: uploadState });
        }
      }
      await rig.lane.endUploads('discard');
      expect(rig.custody.uploads(WS)).toEqual([]);
      expect(rig.custody.holds(WS)).toEqual([]);
      expect(rig.files().includes(name)).toBe(!admitted);
      expect(rig.tap.count('unlink')).toBe(admitted ? 1 : 0);
      expect(rig.tap.count('readRange')).toBe(0);
      if (!admitted) expect(rig.read(name)).toEqual(data);
    },
  );

  test.each([
    { kind: 'transient' },
    { kind: 'throttled', retryAfterMs: 500 },
    { kind: 'principal-mismatch' },
  ] as const)(
    'PRD-9553: an excluded upload survives a $kind end failure until cleanup can retry',
    async (failure) => {
      useFakeClock();
      let now = T;
      const rig = createRig({
        mode: 'upload-only',
        principal: () => OWNER,
        assetAdmission: () => PATH_EXCLUDED,
        now: () => now,
        backoffMs: [500],
      });
      const data = bytes(63, 90);
      const uploadId = await openCloudUpload(rig, 'private.jpg', data, OWNER);
      rig.cloud.answerEnds(failure);

      await rig.start();
      await rig.drain();

      expect(rig.custody.uploads(WS)).toMatchObject([{ owner: OWNER, server: { uploadId } }]);
      expect(rig.cloud.sessions.get(uploadId)?.state).toBe('uploading');
      expect(rig.cloud.callers).toEqual([OWNER]);
      expect(rig.read('private.jpg')).toEqual(data);
      expect(rig.tap.count('readRange')).toBe(0);
      expect(rig.tap.count('unlink')).toBe(0);
      expect(rig.cloud.calls.filter((call) => call.startsWith('end '))).toEqual([
        `end ${uploadId}`,
      ]);

      now += 499;
      await rig.tick();
      await rig.drain();

      expect(rig.custody.uploads(WS)).toMatchObject([{ owner: OWNER, server: { uploadId } }]);
      expect(rig.cloud.sessions.get(uploadId)?.state).toBe('uploading');
      expect(rig.cloud.calls.filter((call) => call.startsWith('end '))).toEqual([
        `end ${uploadId}`,
      ]);

      now += 1;
      await rig.tick();
      await rig.drain();

      expect(rig.custody.uploads(WS)).toEqual([]);
      expect(rig.cloud.sessions.get(uploadId)?.state).toBe('discarded');
      expect(rig.cloud.callers).toEqual([OWNER, OWNER]);
      expect(rig.cloud.calls.filter((call) => call.startsWith('end '))).toEqual([
        `end ${uploadId}`,
        `end ${uploadId}`,
      ]);
      expect(rig.read('private.jpg')).toEqual(data);
      expect(rig.tap.count('readRange')).toBe(0);
      expect(rig.tap.count('unlink')).toBe(0);
      expect(await rig.lane.drained()).toBe(true);
    },
  );

  test.each([false, true])(
    'PRD-9553: direct Discard retires excluded link custody without editing cloud pages (pending removal=%s)',
    async (removing) => {
      const rig = createRig({
        mode: 'upload-only',
        principal: () => OWNER,
        assetAdmission: () => PATH_EXCLUDED,
      });
      const name = 'private.jpg';
      const data = bytes(63, 90);
      await openCloudUpload(rig, name, data, OWNER);
      rig.custody.recordLink(WS, {
        relPath: rel(name),
        documentPath: 'notes',
        sha256: sha256Bytes(data),
        createdMs: 1,
      });
      if (removing) rig.custody.markLinksRemoved(WS, pathFold(name), sha256Bytes(data));

      await rig.lane.endUploads('discard');

      expect(rig.custody.uploads(WS)).toEqual([]);
      expect(rig.custody.linksOf(WS, pathFold(name))).toEqual([]);
      expect(rig.tap.count('rewriteAssetLinks')).toBe(0);
      expect(rig.tap.count('removeAssetLinks')).toBe(0);
      expect(rig.tap.count('readRange')).toBe(0);
      expect(rig.tap.count('unlink')).toBe(0);
      expect(rig.read(name)).toEqual(data);
    },
  );

  test.each(['ended', 'complete', 'lost-access'] as const)(
    'PRD-9553: an excluded upload ending as %s retires without reading or deleting its staged file',
    async (ending) => {
      useFakeClock();
      const rig = createRig({
        mode: 'upload-only',
        principal: () => OWNER,
        assetAdmission: () => PATH_EXCLUDED,
      });
      const data = bytes(63, 90);
      const uploadId = await openCloudUpload(rig, 'private.jpg', data, OWNER);
      if (ending === 'complete') {
        expect((await rig.cloud.sendPart(uploadId, 1, data, sha256Bytes(data))).kind).toBe(
          'received',
        );
        expect((await rig.cloud.completeUpload(uploadId)).kind).toBe('completed');
      }
      if (ending === 'lost-access') rig.cloud.answerEnds({ kind: 'lost-access' });
      await rig.start();
      await rig.settle();
      expect(rig.custody.uploads(WS)).toEqual([]);
      expect(rig.custody.holds(WS)).toEqual([]);
      expect(rig.read('private.jpg')).toEqual(data);
      expect(rig.tap.count('readRange')).toBe(0);
      expect(rig.tap.count('unlink')).toBe(0);
      expect(rig.cloud.calls.filter((call) => call.startsWith('end '))).toEqual([
        `end ${uploadId}`,
      ]);
      expect(await rig.lane.drained()).toBe(true);
    },
  );

  test('PRD-9553: an excluded upload owned by another account waits for that owner only for remote cleanup', async () => {
    useFakeClock();
    let principal = OTHER;
    const rig = createRig({
      mode: 'upload-only',
      principal: () => principal,
      assetAdmission: () => PATH_EXCLUDED,
    });
    const data = bytes(64, 90);
    const uploadId = await openCloudUpload(rig, 'private.jpg', data, OWNER);
    await rig.start();
    await rig.settle();
    expect(rig.custody.uploads(WS)).toEqual([]);
    expect(rig.custody.owedEnds(WS, OWNER)).toMatchObject([
      { uploadId, owner: OWNER, mode: 'discard' },
    ]);
    expect(rig.cloud.calls).toEqual([]);
    expect(await rig.lane.drained()).toBe(true);
    principal = OWNER;
    await rig.tick();
    await rig.drain();
    expect(rig.custody.owedEnds(WS, OWNER)).toEqual([]);
    expect(rig.cloud.callers).toEqual([OWNER]);
    expect(rig.read('private.jpg')).toEqual(data);
    expect(rig.tap.count('readRange')).toBe(0);
    expect(rig.tap.count('unlink')).toBe(0);
  });

  test('a record from before uploads carried an owner, with no upload yet, is stamped with the signed-in account and created as that account', async () => {
    const rig = createRig({ principal: () => OWNER });
    const data = bytes(61, 80);
    rig.write('legacy.jpg', data);
    rig.custody.openUpload(WS, {
      relPath: rel('legacy.jpg'),
      cloudName: rel('legacy.jpg'),
      intent: { kind: 'mint', supersedes: null },
      idempotencyKey: 'legacy-key',
      sha256: sha256Bytes(data),
      hints: rig.hintsOf('legacy.jpg'),
      createdMs: 1,
    });

    await rig.start();
    await rig.settle({ until: () => rig.cloud.uploads.length > 0 });

    expect(rig.cloud.calls[0]).toBe('create legacy.jpg');
    expect(rig.cloud.callers[0]).toBe(OWNER);
    expect(rig.cloud.uploads.map((upload) => upload.outcome)).toEqual(['stored']);
  });

  test('a record from before uploads carried an owner whose upload already exists is held and sends nothing, and Retry stamps the signed-in account and resumes it as that account', async () => {
    const rig = createRig({ principal: () => OWNER });
    await openCloudUpload(rig, 'open.jpg', bytes(62, 90));

    await rig.start();
    await rig.settle();

    expect(rig.custody.holds(WS).map((hold) => [hold.reason, hold.fingerprint.kind])).toEqual([
      ['not-uploader', 'uploader'],
    ]);
    expect(rig.cloud.calls).toEqual([]);

    await rig.lane.retry(assetStuckSubject({ kind: 'path', fold: pathFold('open.jpg') }));
    await rig.settle({ until: () => rig.cloud.uploads.length > 0 });

    expect(rig.cloud.callers.every((caller) => caller === OWNER)).toBe(true);
    expect(rig.cloud.uploads.map((upload) => upload.outcome)).toEqual(['stored']);
    expect(rig.custody.holds(WS)).toEqual([]);
  });

  test('Retry on an upload another account started stamps nothing and leaves it held', async () => {
    let principal = OWNER;
    const rig = createRig({ principal: () => principal });
    rig.write('theirs.jpg', bytes(63, 70));
    rig.cloud.refusePart('theirs.jpg', { kind: 'transient' });
    await rig.start();
    await rig.settle({ until: () => rig.cloud.uploads.length > 0 });
    const [before] = rig.custody.uploads(WS);
    expect(before?.owner).toBe(OWNER);

    principal = OTHER;
    await rig.settle();
    await rig.lane.retry(assetStuckSubject({ kind: 'path', fold: pathFold('theirs.jpg') }));
    const sent = rig.cloud.calls.length;
    await rig.settle();

    expect(rig.cloud.calls.length).toBe(sent);
    expect(rig.custody.uploads(WS)).toEqual([before]);
    expect(rig.custody.holds(WS).map((hold) => hold.reason)).toEqual(['not-uploader']);
  });

  test('transport 401 during Discard records an owed end and replay keeps it across restart', async () => {
    const authFailures: Error[] = [];
    const transport = createAuthenticatedTransport(
      'http://cloud.test/projects/p1',
      async () => ({ Authorization: 'Bearer expired' }),
      async () => new Response(null, { status: 401 }),
    );
    transport.onAuthFailure?.((error) => authFailures.push(error));
    const rig = createRig({
      mode: 'upload-only',
      principal: () => OWNER,
      http: createAssetHttp('http://cloud.test/projects/p1', transport.fetch, SILENT, {
        channel: 'desktop_daemon',
      }),
    });
    const uploadId = await openCloudUpload(rig, 'open.png', bytes(67, 78));
    rig.custody.claimUpload(WS, pathFold('open.png'), OWNER);
    await expect(rig.lane.endUploads('discard')).resolves.toEqual({
      ended: 0,
      unreachable: 1,
      refused: 0,
      owed: 1,
    });
    expect(rig.custody.owedEnds(WS, OWNER)).toEqual([
      { uploadId, owner: OWNER, mode: 'discard', recordedMs: expect.any(Number) },
    ]);
    await rig.lane.stop();
    rig.lane = rig.newLane();
    await expect(rig.tick()).resolves.toBeUndefined();
    expect(rig.custody.owedEnds(WS, OWNER)).toHaveLength(1);
    expect(rig.files()).toContain('open.png');
    expect(authFailures.length).toBeGreaterThanOrEqual(2);
  });

  const FIRST = resourceIdFromUuid('upload', '11111111-1111-4111-8111-000000000001');
  const SECOND = resourceIdFromUuid('upload', '11111111-1111-4111-8111-000000000002');
  const discardedUpload = (uploadId: string) => ({
    id: uploadId,
    brainId: 'p1',
    status: 'uploading',
    reason: null,
    path: 'owed.png',
    name: 'owed.png',
    size: 4,
    mode: 'single',
    partSize: 4,
    partCount: 1,
    partsReceived: [],
    expiresAt: '2026-10-02T00:00:00.000Z',
    requestId: null,
    createdBy: { id: OWNER, name: '', image: null, email: '' },
    createdAt: '2026-10-01T00:00:00.000Z',
    result: null,
  });

  test.each(['permission', 'superseded'] as const)(
    'owed-end replay distinguishes project-action-%s and continues later ends',
    async (reason) => {
      let now = 1_000;
      let recovered = false;
      const sent: string[] = [];
      const transport = createAuthenticatedTransport(
        'http://cloud.test/projects/p1',
        async () => ({ Authorization: 'Bearer current' }),
        async (input, init) => {
          const request = new Request(input, init);
          const path = new URL(request.url).pathname;
          if (request.method !== 'DELETE') return new Response(null, { status: 503 });
          const id = path.split('/').at(-1) ?? '';
          sent.push(id === FIRST ? 'first' : id === SECOND ? 'second' : id);
          if (id === FIRST && !recovered) {
            return Response.json(
              {
                code: reason === 'permission' ? 'INSUFFICIENT_ROLE' : 'BRAIN_ACTION_SUPERSEDED',
                message: 'Forbidden',
                data: { permission: 'can_edit' },
              },
              { status: 403 },
            );
          }
          return Response.json(discardedUpload(id));
        },
      );
      const rig = createRig({
        principal: () => OWNER,
        now: () => now,
        http: createAssetHttp('http://cloud.test/projects/p1', transport.fetch, SILENT, {
          channel: 'desktop_daemon',
        }),
      });
      for (const uploadId of [FIRST, SECOND]) {
        rig.custody.recordOwedEnd(WS, { uploadId, owner: OWNER, mode: 'discard', recordedMs: now });
      }
      await rig.tick();
      expect(sent).toEqual(['first', 'second']);
      expect(rig.custody.owedEnds(WS, OWNER).map((row) => row.uploadId)).toEqual(
        reason === 'superseded' ? [FIRST] : [],
      );
      await rig.tick();
      expect(sent).toEqual(['first', 'second']);
      recovered = true;
      now += 30_000;
      await rig.tick();
      expect(sent).toEqual(
        reason === 'superseded' ? ['first', 'second', 'first'] : ['first', 'second'],
      );
      expect(rig.custody.owedEnds(WS, OWNER)).toEqual([]);
    },
  );

  test('transport 401 during create backs off without dropping custody or opening a permanent hold', async () => {
    useFakeClock();
    let requests = 0;
    const transport = createAuthenticatedTransport(
      'http://cloud.test/projects/p1',
      async () => ({ Authorization: 'Bearer expired' }),
      async () => {
        requests++;
        return new Response(null, { status: 401 });
      },
    );
    const rig = createRig({
      principal: () => OWNER,
      http: createAssetHttp('http://cloud.test/projects/p1', transport.fetch, SILENT, {
        channel: 'desktop_daemon',
      }),
    });
    rig.write('pending.png', bytes(71, 82));
    await rig.start();
    await elapse(STABILITY_MS);
    await rig.tick();
    await rig.drain();
    expect(requests).toBe(1);
    expect(rig.custody.uploads(WS)).toHaveLength(1);
    for (let i = 0; i < 3; i++) {
      await rig.tick();
      await rig.drain();
    }
    expect(requests).toBe(1);
    expect(rig.custody.holds(WS)).toEqual([]);
    await elapse(60_000);
    await rig.tick();
    await rig.drain();
    expect(requests).toBe(2);
    expect(rig.files()).toContain('pending.png');
  });

  test('a create-time permission response preserves the file and holds until explicit retry', async () => {
    let calls = 0;
    const http = createAssetHttp(
      'http://cloud.test/projects/p1',
      async () => {
        calls++;
        return Response.json(
          {
            code: 'INSUFFICIENT_ROLE',
            message: 'Forbidden',
            data: { permission: 'can_edit' },
          },
          { status: 403 },
        );
      },
      SILENT,
      { channel: 'desktop_daemon' },
    );
    const rig = createRig({ principal: () => OWNER, http });
    rig.write('refused.jpg', bytes(70, 81));
    await rig.start();
    await rig.settle({ until: () => rig.custody.holds(WS).length > 0 });
    expect(rig.custody.holds(WS).map((hold) => hold.reason)).toEqual(['lost-access']);
    const before = calls;
    await rig.settle();
    expect(calls).toBe(before);
    expect(rig.files()).toContain('refused.jpg');
    await rig.lane.retry(assetStuckSubject({ kind: 'path', fold: pathFold('refused.jpg') }));
    await rig.settle();
    expect(calls).toBeGreaterThan(before);
  });

  test('a brain permission refusal holds the existing upload until explicit retry', async () => {
    const rig = createRig({ principal: () => OWNER });
    const data = bytes(70, 81);
    rig.write('refused.jpg', data);
    rig.cloud.refusePart('refused.jpg', { kind: 'lost-access' });
    await rig.start();
    await rig.settle({ until: () => rig.custody.holds(WS).length > 0 });
    expect(rig.custody.holds(WS).map((hold) => hold.reason)).toEqual(['lost-access']);
    const calls = rig.cloud.calls.length;
    await rig.settle();
    await rig.settle();
    expect(rig.cloud.calls).toHaveLength(calls);
    expect(rig.custody.uploads(WS)).toHaveLength(1);
    await rig.lane.retry(assetStuckSubject({ kind: 'path', fold: pathFold('refused.jpg') }));
    await rig.settle({ until: () => rig.custody.uploads(WS).length === 0 });
    expect(rig.custody.holds(WS)).toEqual([]);
    expect(rig.custody.uploads(WS)).toEqual([]);
  });

  test('a part refused with 403 while another account is signed in creates nothing under that account after the file changes or Retry', async () => {
    let principal = OWNER;
    const rig = createRig({ principal: () => principal });
    rig.write('refused.jpg', bytes(70, 81));
    rig.cloud.refusePart('refused.jpg', { kind: 'not-uploader' });
    rig.cloud.partGate = async () => {
      principal = OTHER;
    };

    await rig.start();
    await rig.settle({ until: () => rig.custody.holds(WS).length > 0 });
    rig.cloud.partGate = null;
    await rig.settle();
    const kept = rig.custody.uploads(WS);
    await rig.cloud.endUpload('upload-1', 'abandon');

    rig.write('refused.jpg', bytes(71, 82));
    rig.lane.touch([rel('refused.jpg')]);
    await rig.settle();
    await rig.lane.retry(assetStuckSubject({ kind: 'path', fold: pathFold('refused.jpg') }));
    rig.lane.touch([rel('refused.jpg')]);
    await rig.settle();

    const createsBy = rig.cloud.calls
      .map((call, index) => [call, rig.cloud.callers[index]])
      .filter(([call]) => call?.startsWith('create'));
    expect(createsBy).toEqual([['create refused.jpg', OWNER]]);
    expect(kept.map((row) => row.owner)).toEqual([OWNER]);
    expect(rig.custody.uploads(WS)).toEqual(kept);
    expect(rig.custody.holds(WS).map((hold) => [hold.reason, hold.fingerprint.kind])).toEqual([
      ['not-uploader', 'uploader'],
    ]);
  });

  test('a part refused with 403 while another account is signed in is sent again as its owner once the owner is back', async () => {
    let principal = OWNER;
    const rig = createRig({ principal: () => principal });
    rig.write('refused.jpg', bytes(72, 83));
    rig.cloud.refusePart('refused.jpg', { kind: 'not-uploader' });
    rig.cloud.partGate = async () => {
      principal = OTHER;
    };
    await rig.start();
    await rig.settle({ until: () => rig.custody.holds(WS).length > 0 });
    rig.cloud.partGate = null;
    await rig.settle();

    principal = OWNER;
    await rig.settle({ until: () => rig.cloud.uploads.some((u) => u.outcome === 'stored') });

    expect(rig.cloud.callers.every((caller) => caller === OWNER)).toBe(true);
    expect(rig.custody.holds(WS)).toEqual([]);
  });

  test('an upload whose Retry the cloud did not refuse again resumes for its owner after another account came and went', async () => {
    let principal = OWNER;
    const rig = createRig({ principal: () => principal });
    rig.write('retried.jpg', bytes(73, 84));
    rig.cloud.refusePart('retried.jpg', { kind: 'not-uploader' }, { kind: 'transient' });
    await rig.start();
    await rig.settle({ until: () => rig.custody.holds(WS).length > 0 });

    const sent = rig.cloud.calls.length;
    await rig.lane.retry(assetStuckSubject({ kind: 'path', fold: pathFold('retried.jpg') }));
    await rig.settle({ until: () => rig.cloud.calls.length > sent });
    principal = OTHER;
    await rig.settle({ until: () => rig.custody.holds(WS).length > 0 });
    principal = OWNER;
    await rig.settle({ until: () => rig.cloud.uploads.some((u) => u.outcome === 'stored') });

    expect(rig.cloud.callers.every((caller) => caller === OWNER)).toBe(true);
    expect(rig.custody.holds(WS)).toEqual([]);
  });

  test('a part the cloud refuses because this account is not the uploader keeps the upload and holds the file, creating nothing again when the file changes, and Retry asks the cloud once more as that account', async () => {
    const rig = createRig({ principal: () => OWNER });
    rig.write('refused.jpg', bytes(64, 75));
    rig.cloud.refusePart('refused.jpg', { kind: 'not-uploader' });

    await rig.start();
    await rig.settle({ until: () => rig.custody.holds(WS).length > 0 });
    await rig.settle();
    const kept = rig.custody.uploads(WS);
    const heldAsNotUploader = () =>
      rig.custody.holds(WS).map((hold) => [hold.reason, hold.fingerprint.kind]);
    const creates = () => rig.cloud.calls.filter((call) => call.startsWith('create'));

    expect(kept.map((row) => row.owner)).toEqual([OWNER]);
    expect(heldAsNotUploader()).toEqual([['not-uploader', 'uploader']]);
    expect(creates()).toHaveLength(1);

    await rig.cloud.endUpload('upload-1', 'abandon');
    rig.write('refused.jpg', bytes(65, 76));
    rig.lane.touch([rel('refused.jpg')]);
    await rig.settle();

    expect(creates()).toHaveLength(1);
    expect(rig.custody.uploads(WS)).toEqual(kept);
    expect(heldAsNotUploader()).toEqual([['not-uploader', 'uploader']]);

    rig.cloud.answerEnds({ kind: 'not-uploader' });
    const sent = rig.cloud.calls.length;
    await rig.lane.retry(assetStuckSubject({ kind: 'path', fold: pathFold('refused.jpg') }));
    await rig.settle();

    expect(rig.cloud.calls.slice(sent)).toEqual(['end upload-1']);
    expect(rig.cloud.callers.slice(sent)).toEqual([OWNER]);
    expect(rig.custody.uploads(WS)).toEqual(kept);
    expect(heldAsNotUploader()).toEqual([['not-uploader', 'uploader']]);
  });

  test('a staged file with no link record is not deleted when Discard runs while the cloud is unreachable', async () => {
    const rig = createRig({
      mode: 'upload-only',
      principal: () => OWNER,
      reachCloud: async () => false,
    });
    rig.write('unsent.png', bytes(66, 77));
    expect(rig.custody.linksOf(WS, pathFold('unsent.png'))).toEqual([]);

    await rig.lane.endUploads('discard');

    expect(rig.files()).toEqual(['unsent.png']);
    expect(rig.events).toEqual([]);
    expect(rig.cloud.calls).toEqual([]);
  });

  test('Discard while the cloud is unreachable keeps what Keep keeps: an upload not yet created stays, and an open one is owed an abandon, never a discard', async () => {
    const rig = createRig({
      mode: 'upload-only',
      principal: () => OWNER,
      reachCloud: async () => false,
    });
    const uploadId = await openCloudUpload(rig, 'open.png', bytes(67, 78));
    rig.custody.claimUpload(WS, pathFold('open.png'), OWNER);
    const notCreated = bytes(68, 79);
    rig.write('not-created.png', notCreated);
    rig.custody.openUpload(WS, {
      relPath: rel('not-created.png'),
      cloudName: rel('not-created.png'),
      intent: { kind: 'mint', supersedes: null },
      idempotencyKey: 'not-created-key',
      sha256: sha256Bytes(notCreated),
      hints: rig.hintsOf('not-created.png'),
      createdMs: 1,
      owner: OWNER,
    });
    rig.cloud.answerEnds({ kind: 'transient', unreachable: true });
    const before = rig.custody.uploads(WS);

    await rig.lane.endUploads('discard');

    expect(rig.files()).toEqual(['not-created.png', 'open.png']);
    expect(rig.custody.uploads(WS)).toEqual(before);
    expect(rig.custody.owedEnds(WS, OWNER)).toEqual([
      { uploadId, owner: OWNER, mode: 'abandon', recordedMs: expect.any(Number) },
    ]);
    expect(rig.events).toEqual([]);
  });

  test('Discard once the cloud answers removes a staged file that was never sent and reports it gone', async () => {
    const rig = createRig({ mode: 'upload-only', principal: () => OWNER });
    rig.write('unsent.png', bytes(69, 80));

    expect(await rig.lane.endUploads('discard')).toEqual({
      ended: 1,
      unreachable: 0,
      refused: 0,
      owed: 0,
    });

    expect(rig.files()).toEqual([]);
    expect(rig.events).toContainEqual({
      kind: 'upload-status',
      relPath: 'unsent.png',
      status: { kind: 'gone' },
    });
  });
});

describe('AssetLane staging telemetry', () => {
  const OWNER = 'principal-owner';
  const OTHER = 'principal-other';

  const addsOf = (from: number, name: string): Attributes[] =>
    counterAdds
      .slice(from)
      .filter((add) => add.name === name)
      .map((add) => add.attrs);
  const stagedPngs = (rig: Rig): string[] => rig.files().filter((file) => file.endsWith('.png'));

  test('a staging session counts each staged file once as staged, uploaded and drained, reports how many were staged at start, and labels nothing with a file or folder name', async () => {
    useFakeClock();
    const from = counterAdds.length;
    const gaugesFrom = gaugeRecords.length;
    const rig = createRig({ mode: 'upload-only' });
    mkdirSync(join(rig.folder, 'private-folder'));
    rig.write('first-shot.png', bytes(91, 60));
    rig.write('private-folder/second-shot.png', bytes(92, 61));

    await rig.start();
    await rig.settle({ until: () => stagedPngs(rig).length === 0 });

    expect(addsOf(from, 'ok.daemon.asset.staged_total')).toEqual([
      { root: 'staging' },
      { root: 'staging' },
    ]);
    expect(addsOf(from, 'ok.daemon.asset.uploaded_total')).toEqual([
      { root: 'staging', answer: 'completed' },
      { root: 'staging', answer: 'completed' },
    ]);
    expect(addsOf(from, 'ok.daemon.asset.drained_total')).toEqual([
      { trigger: 'settled' },
      { trigger: 'settled' },
    ]);
    expect(gaugeRecords.slice(gaugesFrom)).toEqual([
      { name: 'ok.daemon.asset.staged_files', value: 2, attrs: {} },
    ]);
    for (const add of [...counterAdds.slice(from), ...gaugeRecords.slice(gaugesFrom)]) {
      for (const value of Object.values(add.attrs)) {
        expect(String(value), add.name).not.toMatch(/shot|private|png|[/\\]/);
      }
    }
  });

  test.skipIf(process.getuid?.() === 0)(
    'a staging folder that cannot be listed at start records no staged count and still uploads what it was told about',
    async () => {
      useFakeClock();
      const gaugesFrom = gaugeRecords.length;
      const rig = createRig({ mode: 'upload-only' });
      rig.write('shot.png', bytes(43, 92));
      const locked = join(rig.folder, 'locked');
      mkdirSync(locked);
      chmodSync(locked, 0o000);
      try {
        rig.lane.observeWalk([rel('shot.png')]);
        await rig.settle({ until: () => rig.cloud.uploads.length > 0 });
      } finally {
        chmodSync(locked, 0o700);
      }

      expect(rig.cloud.uploads.map((upload) => [upload.name, upload.outcome])).toEqual([
        ['shot.png', 'stored'],
      ]);
      expect(gaugeRecords.slice(gaugesFrom)).toEqual([]);
    },
  );

  test('a synced folder counts its uploads under the folder root and records no drain and no staging count', async () => {
    useFakeClock();
    const from = counterAdds.length;
    const gaugesFrom = gaugeRecords.length;
    const rig = createRig();
    rig.write('first-shot.png', bytes(91, 60));
    rig.write('second-shot.png', bytes(92, 61));

    await rig.start();
    await rig.settle();

    expect(stagedPngs(rig)).toEqual(['first-shot.png', 'second-shot.png']);
    expect(addsOf(from, 'ok.daemon.asset.uploaded_total')).toEqual([
      { root: 'folder', answer: 'completed' },
      { root: 'folder', answer: 'completed' },
    ]);
    expect(addsOf(from, 'ok.daemon.asset.drained_total')).toEqual([]);
    expect(gaugeRecords.slice(gaugesFrom)).toEqual([]);
  });

  test('a staged file whose bytes the cloud already holds is counted as uploaded deduped, not completed', async () => {
    useFakeClock();
    const rig = createRig({ mode: 'upload-only' });
    const data = bytes(96, 65);
    rig.cloud.seed('same.png', data);
    rig.write('same.png', data);
    const from = counterAdds.length;

    await rig.start();
    await rig.settle({ until: () => stagedPngs(rig).length === 0 });

    expect(addsOf(from, 'ok.daemon.asset.uploaded_total')).toEqual([
      { root: 'staging', answer: 'deduped' },
    ]);
    expect(addsOf(from, 'ok.daemon.asset.drained_total')).toEqual([{ trigger: 'settled' }]);
  });

  test('a drain interrupted after the custody forget is counted once, as resumed, by the next start', async () => {
    useFakeClock();
    let haltAfter: AssetLaneConfig['drainHaltAfter'] = 'forget';
    const rig = createRig({
      mode: 'upload-only',
      get drainHaltAfter() {
        return haltAfter;
      },
    });
    rig.write('shot.png', bytes(93, 62));
    const from = counterAdds.length;
    await rig.start();
    await rig.settle({ until: () => rig.custody.drainMarks(WS).length === 1 });

    expect(addsOf(from, 'ok.daemon.asset.drained_total')).toEqual([]);

    await rig.lane.stop();
    haltAfter = undefined;
    rig.lane = rig.newLane();
    const gaugesFrom = gaugeRecords.length;
    await rig.tick();
    await rig.drain();

    expect(rig.files()).toEqual([]);
    expect(addsOf(from, 'ok.daemon.asset.drained_total')).toEqual([{ trigger: 'resumed' }]);
    expect(gaugeRecords.slice(gaugesFrom)).toEqual([
      { name: 'ok.daemon.asset.staged_files', value: 0, attrs: {} },
    ]);
  });

  test('a drain that keeps failing to finish is counted on every attempt and logged once', async () => {
    useFakeClock();
    let haltAfter: AssetLaneConfig['drainHaltAfter'] = 'forget';
    const warnings: string[] = [];
    const rig = createRig({
      mode: 'upload-only',
      get drainHaltAfter() {
        return haltAfter;
      },
      fs: {
        ...defaultAssetLaneFs,
        unlink: async () => {
          throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
        },
      },
      logger: { ...SILENT, warn: (_obj, msg) => warnings.push(msg ?? '') },
    });
    rig.write('shot.png', bytes(94, 63));
    await rig.start();
    await rig.settle({ until: () => rig.custody.drainMarks(WS).length === 1 });
    await rig.lane.stop();
    haltAfter = undefined;
    rig.lane = rig.newLane();
    const from = counterAdds.length;
    warnings.length = 0;

    for (let attempt = 0; attempt < 3; attempt += 1) await rig.tick();
    await rig.drain();

    expect(rig.custody.drainMarks(WS)).toHaveLength(1);
    expect(addsOf(from, 'ok.daemon.asset.drain_failures_total')).toEqual([{}, {}, {}]);
    expect(warnings.filter((msg) => msg.includes('drain'))).toEqual([
      'an interrupted drain could not be finished',
    ]);
  });

  test('a link fix for a staged drop the cloud renamed is counted under the staging root', async () => {
    useFakeClock();
    const from = counterAdds.length;
    const rig = createRig({ mode: 'upload-only' });
    rig.cloud.nameAs('shot.png', 'shot-1.png');
    rig.cloud.pages.set('notes', ['shot.png']);
    rig.write('shot.png', bytes(41, 91));
    rig.custody.recordLink(WS, {
      relPath: rel('shot.png'),
      documentPath: 'notes',
      createdMs: 1,
      sha256: sha256Bytes(rig.read('shot.png')),
      localHints: rig.hintsOf('shot.png'),
    });

    await rig.start();
    await rig.settle({ until: () => stagedPngs(rig).length === 0 });

    expect(rig.cloud.pages.get('notes')).toEqual(['shot-1.png']);
    expect(addsOf(from, 'ok.daemon.asset.link_fixes_total')).toEqual([
      { trigger: 'suffix-walk', outcome: 'rewritten', root: 'staging' },
    ]);
  });

  test('an upload another account started is counted once as an owner-check hold however many ticks keep it held', async () => {
    let principal = OWNER;
    const rig = createRig({ principal: () => principal });
    rig.write('theirs.png', bytes(94, 63));
    rig.cloud.refusePart('theirs.png', { kind: 'transient' });
    await rig.start();
    await rig.settle({ until: () => rig.cloud.uploads.length > 0 });
    const from = counterAdds.length;

    principal = OTHER;
    await rig.settle();
    await rig.settle();

    expect(rig.custody.holds(WS).map((hold) => hold.reason)).toEqual(['not-uploader']);
    expect(addsOf(from, 'ok.daemon.asset.owner_holds_total')).toEqual([
      { source: 'owner-check', root: 'folder' },
    ]);
  });

  test.each(['not-uploader', 'principal-mismatch'] as const)(
    'a part the cloud refuses as %s is counted once as an owner hold of that source',
    async (kind) => {
      const rig = createRig({ mode: 'upload-only', principal: () => OWNER });
      rig.write('refused.png', bytes(97, 66));
      rig.cloud.refusePart('refused.png', { kind });
      const from = counterAdds.length;

      await rig.start();
      await rig.settle({ until: () => rig.custody.holds(WS).length > 0 });
      await rig.settle();

      expect(addsOf(from, 'ok.daemon.asset.owner_holds_total')).toEqual([
        { source: kind, root: 'staging' },
      ]);
    },
  );

  test('an upload its own account finishes, and a hold of another kind, are counted as no owner hold', async () => {
    const rig = createRig({ mode: 'upload-only', principal: () => OWNER });
    rig.write('mine.png', bytes(98, 67));
    rig.write('big.png', bytes(99, 68));
    rig.cloud.refuse('big.png', { kind: 'too-large' });
    const from = counterAdds.length;

    await rig.start();
    await rig.settle({
      until: () =>
        !stagedPngs(rig).includes('mine.png') &&
        rig.custody.holds(WS).some((hold) => hold.reason === 'too-large'),
    });

    expect(addsOf(from, 'ok.daemon.asset.uploaded_total')).toHaveLength(1);
    expect(addsOf(from, 'ok.daemon.asset.refused_total')).toEqual([
      { reason: 'too-large', root: 'staging' },
    ]);
    expect(addsOf(from, 'ok.daemon.asset.owner_holds_total')).toEqual([]);
  });

  test('two parts in flight that the cloud refuses together as principal-mismatch are one owner hold of one held file', async () => {
    useFakeClock();
    const limits: UploadLimits = {
      maxSize: 1024 * 1024,
      singlePartMaxSize: 64,
      partSize: 32,
      maxConcurrentParts: 2,
    };
    const rig = createRig({ mode: 'upload-only', principal: () => OWNER, limits });
    rig.cloud.limits = limits;
    rig.write('big.png', bytes(42, 100));
    rig.cloud.refusePart('big.png', { kind: 'principal-mismatch' }, { kind: 'principal-mismatch' });
    const from = counterAdds.length;

    await rig.start();
    await rig.settle({ until: () => rig.custody.holds(WS).length > 0 });
    await rig.settle();

    expect(rig.cloud.calls.filter((call) => call.startsWith('part '))).toHaveLength(2);
    expect(addsOf(from, 'ok.daemon.asset.owner_holds_total')).toEqual([
      { source: 'principal-mismatch', root: 'staging' },
    ]);
    expect(addsOf(from, 'ok.daemon.asset.refused_total')).toEqual([
      { reason: 'not-uploader', root: 'staging' },
    ]);
  });

  test.each([
    { answer: { kind: 'ended' }, counted: ['recorded', 'replayed'], stillOwed: 0 },
    { answer: { kind: 'not-uploader' }, counted: ['recorded', 'refused'], stillOwed: 0 },
    { answer: { kind: 'lost-access' }, counted: ['recorded', 'refused'], stillOwed: 0 },
    { answer: { kind: 'transient' }, counted: ['recorded'], stillOwed: 1 },
  ] as const)(
    'an owed end the next start sends and the cloud answers $answer.kind is counted $counted',
    async ({ answer, counted, stillOwed }) => {
      const rig = createRig({ mode: 'upload-only', principal: () => OWNER });
      const data = bytes(99, 68);
      rig.write('pending.png', data);
      const created = await rig.cloud.createUpload({
        name: 'pending.png',
        size: data.byteLength,
        contentType: 'image/png',
        sha256: sha256Bytes(data),
        idempotencyKey: 'pending-key',
        target: { kind: 'mint', folder: '' },
      });
      if (created.kind !== 'created')
        throw new Error(`expected a created upload, got ${created.kind}`);
      rig.custody.openUpload(WS, {
        relPath: rel('pending.png'),
        cloudName: rel('pending.png'),
        intent: { kind: 'mint', supersedes: null },
        idempotencyKey: 'pending-key',
        sha256: sha256Bytes(data),
        hints: rig.hintsOf('pending.png'),
        createdMs: 1,
        owner: OWNER,
      });
      rig.custody.uploadCreated(
        WS,
        pathFold('pending.png'),
        'pending-key',
        created.plan,
        rel('pending.png'),
      );
      const from = counterAdds.length;

      await rig.lane.oweEnds();
      await rig.lane.stop();
      rig.lane = rig.newLane();
      rig.cloud.answerEnds(answer);
      await rig.tick();
      await rig.drainTransfers();

      expect(
        addsOf(from, 'ok.daemon.asset.owed_ends_total').map((attrs) => [
          attrs.transition,
          attrs.end,
        ]),
      ).toEqual(counted.map((transition) => [transition, 'abandon']));
      expect(rig.custody.owedEnds(WS, OWNER)).toHaveLength(stillOwed);
    },
  );
});

describe('AssetLane empty files', () => {
  const EMPTY = new Uint8Array(0);
  const heldPaths = (rig: Rig) => rig.custody.holds(WS).map((hold) => hold.relPath);

  test('re-saving a settled empty file with its same zero bytes holds nothing and sends nothing, while a synced image truncated to zero bytes stays held with its cloud copy kept', async () => {
    const rig = createRig();
    rig.seedSettled('kept.txt', EMPTY);
    const report = bytes(5, 64);
    rig.seedSettled('report.png', report);
    await rig.start();
    await rig.settle();
    const callsBefore = rig.cloud.calls.length;

    rig.write('kept.txt', EMPTY);
    rig.write('report.png', EMPTY);
    rig.lane.touch([rel('kept.txt'), rel('report.png')]);
    await rig.settle();

    expect(heldPaths(rig)).toContain('report.png');
    expect(rig.cloud.pathsToSha()).toEqual({
      'kept.txt': sha256Bytes(EMPTY),
      'report.png': sha256Bytes(report),
    });
    expect(rig.cloud.calls.slice(callsBefore)).toEqual([]);
    expect(heldPaths(rig)).toEqual(['report.png']);
  });

  async function vanishAndAppear(deleted: Uint8Array, created: Uint8Array, ext: string) {
    const rig = createRig();
    const first = rig.seedSettled(`first.${ext}`, deleted);
    await rig.start();
    await rig.settle();
    rig.write(`second.${ext}`, created);
    rmSync(join(rig.folder, `first.${ext}`));
    rig.lane.touch([rel(`first.${ext}`), rel(`second.${ext}`)]);
    await rig.settle();
    for (let round = 0; round < 5; round++) {
      await elapse(STABILITY_MS);
      await rig.tick();
      await rig.drain();
    }
    await rig.settle();
    const second = rig.cloud.listing().find((record) => record.path === `second.${ext}`);
    return { rig, firstAssetId: first.assetId, secondAssetId: second?.assetId };
  }

  test('a deleted settled empty file is never paired with an unrelated new empty file, while the same non-empty bytes reappearing still move', async () => {
    const moved = await vanishAndAppear(bytes(7, 64), bytes(7, 64), 'png');
    expect(moved.rig.cloud.renames).toEqual([{ from: 'first.png', to: 'second.png' }]);
    expect(moved.secondAssetId).toBe(moved.firstAssetId);

    const unrelated = await vanishAndAppear(EMPTY, EMPTY, 'txt');
    expect({
      renames: unrelated.rig.cloud.renames,
      deletes: unrelated.rig.cloud.deletes,
      paths: Object.keys(unrelated.rig.cloud.pathsToSha()),
      holds: heldPaths(unrelated.rig),
    }).toEqual({
      renames: [],
      deletes: ['first.txt'],
      paths: ['second.txt'],
      holds: [],
    });
    expect(unrelated.secondAssetId).toEqual(expect.any(String));
    expect(unrelated.secondAssetId).not.toBe(unrelated.firstAssetId);
  });

  test('text typed into a synced empty .txt replaces the cloud copy with the typed bytes, and later ticks leave it settled', async () => {
    const rig = createRig();
    rig.seedSettled('notes.txt', EMPTY);
    await rig.start();
    await rig.settle();

    const typed = new TextEncoder().encode('typed into the placeholder\n');
    rig.write('notes.txt', typed);
    rig.lane.touch([rel('notes.txt')]);
    await rig.settle({ until: () => rig.cloud.pathsToSha()['notes.txt'] === sha256Bytes(typed) });
    const spansBefore = spanExporter.getFinishedSpans().length;
    const eventsBefore = rig.events.length;
    const callsBefore = rig.cloud.calls.length;

    for (let round = 0; round < 5; round++) {
      await elapse(STABILITY_MS);
      await rig.tick();
      await rig.drain();
    }

    expect({
      holds: rig.custody.holds(WS).map(({ relPath, reason }) => ({ relPath, reason })),
      local: rig.read('notes.txt'),
      cloud: rig.cloud.pathsToSha(),
      calls: rig.cloud.calls.slice(callsBefore),
      ops: spanExporter
        .getFinishedSpans()
        .slice(spansBefore)
        .filter((span) => span.name === 'daemon.asset.op')
        .map((span) => span.attributes['asset.op']),
      events: rig.events
        .slice(eventsBefore)
        .filter((event) => event.kind !== 'drained' && event.kind !== 'undrained'),
    }).toEqual({
      holds: [],
      local: typed,
      cloud: { 'notes.txt': sha256Bytes(typed) },
      calls: [],
      ops: [],
      events: [],
    });
  });

  test('text typed into a synced empty .txt whose cloud copy was deleted keeps the local text and uploads it again under its own name', async () => {
    const rig = createRig();
    const record = rig.seedSettled('notes.txt', EMPTY);
    await rig.start();
    await rig.settle();

    const typed = new TextEncoder().encode('typed into the placeholder\n');
    rig.write('notes.txt', typed);
    rig.cloud.remove(record.assetId);
    rig.lane.touch([rel('notes.txt')]);
    await rig.settle({ until: () => rig.cloud.pathsToSha()['notes.txt'] === sha256Bytes(typed) });
    const callsBefore = rig.cloud.calls.length;

    for (let round = 0; round < 5; round++) {
      await elapse(STABILITY_MS);
      await rig.tick();
      await rig.drain();
    }

    expect({
      holds: rig.custody.holds(WS).map(({ relPath, reason }) => ({ relPath, reason })),
      local: rig.read('notes.txt'),
      cloud: rig.cloud.pathsToSha(),
      calls: rig.cloud.calls.slice(callsBefore),
    }).toEqual({
      holds: [],
      local: typed,
      cloud: { 'notes.txt': sha256Bytes(typed) },
      calls: [],
    });
  });
});

describe('AssetLane downloads through a staging file', () => {
  const staged = (rig: Rig): string[] => rig.files().filter((name) => name.includes('.tmp.'));

  interface RecordedCopy {
    readonly relPath: string;
    readonly ino: FileId | null;
    readonly onDisk: FileId | null;
  }

  const recorded = (rig: Rig): RecordedCopy[] =>
    rig.store.stagingCopies(WS).map(({ relPath, ino }) => {
      const abs = join(rig.folder, relPath);
      return {
        relPath,
        ino,
        onDisk: existsSync(abs) ? fileIdOf(lstatSync(abs, { bigint: true })) : null,
      };
    });

  const recordedAt = (rig: Rig, ops: readonly IoOp[]): { op: IoOp; rows: RecordedCopy[] }[] => {
    const seen: { op: IoOp; rows: RecordedCopy[] }[] = [];
    rig.tap.onHit = (op) => {
      if (ops.includes(op)) seen.push({ op, rows: recorded(rig) });
    };
    return seen;
  };

  test.each(['rename', 'delete', 'redownload-rename'] as const)(
    'a downloaded asset changed during placement is reconciled as a %s',
    async (kind) => {
      useFakeClock();
      const rig: Rig = createRig({
        fs: actsOnceLanded('a.png', (abs) => {
          if (kind === 'delete') {
            rmSync(abs);
            rig.lane.touch([rel('a.png')]);
          } else {
            renameSync(abs, join(rig.folder, 'b.png'));
            rig.lane.touch([rel('a.png'), rel('b.png')]);
          }
        }),
      });
      const record =
        kind === 'redownload-rename'
          ? rig.seedSettled('a.png', bytes(153, 300))
          : rig.cloud.seed('a.png', bytes(151, 400));
      if (kind === 'redownload-rename') rig.cloud.overwrite(record.assetId, bytes(154, 320));

      if (kind === 'redownload-rename') await rig.start();
      await rig.settle();

      if (kind === 'delete') {
        expect(rig.files()).toEqual([]);
        expect(rig.cloud.listing()).toEqual([]);
        expect(rig.cloud.deletes).toEqual(['a.png']);
      } else {
        expect(rig.files()).toEqual(['b.png']);
        expect(rig.cloud.listing().map((cloud) => [cloud.assetId, cloud.path])).toEqual([
          [record.assetId, 'b.png'],
        ]);
        if (kind === 'redownload-rename') expect(hex(rig.read('b.png'))).toBe(hex(bytes(154, 320)));
        expect(rig.cloud.renames).toEqual([{ from: 'a.png', to: 'b.png' }]);
      }
      expect(rig.cloud.uploads).toEqual([]);
      expect(rig.cloud.fetches).toHaveLength(1);
    },
  );

  test('a replacement at the destination during placement keeps the downloaded asset identity', async () => {
    useFakeClock();
    const original = bytes(155, 400);
    const replacement = bytes(156, 420);
    const rig: Rig = createRig({
      fs: actsOnceLanded('a.png', (abs) => {
        renameSync(abs, join(rig.folder, 'b.png'));
        writeFileSync(abs, replacement);
        rig.lane.touch([rel('a.png'), rel('b.png')]);
      }),
    });
    const record = rig.cloud.seed('a.png', original);

    await rig.settle();

    const listing = rig.cloud.listing();
    expect(listing.find((cloud) => cloud.assetId === record.assetId)?.path).toBe('a.png');
    expect(listing.map((cloud) => cloud.path).sort()).toEqual(['a.png', 'b.png']);
    expect(rig.cloud.pathsToSha()).toEqual({
      'a.png': sha256Bytes(replacement),
      'b.png': sha256Bytes(original),
    });
    expect(rig.cloud.uploads).toHaveLength(1);
    expect(rig.cloud.fetches).toHaveLength(1);
  });

  test('a download records its staging copy before creating it, identifies it before placing it by link, and clears the record once placed', async () => {
    const rig = createRig();
    const data = bytes(148, 600);
    rig.cloud.seed('photo.png', data);
    const seen = recordedAt(rig, ['writeChunks', 'link']);

    await rig.start();
    await rig.drainTransfers();

    const copy = seen[0]?.rows[0]?.relPath;
    const placed = rig.hintsOf('photo.png').ino;
    expect(copy).toMatch(/^photo\.png\.tmp\.[0-9a-f-]{36}$/);
    expect(seen).toEqual([
      { op: 'writeChunks', rows: [{ relPath: copy, ino: null, onDisk: null }] },
      { op: 'link', rows: [{ relPath: copy, ino: placed, onDisk: placed }] },
    ]);
    expect(rig.files()).toEqual(['photo.png']);
    expect(hex(rig.read('photo.png'))).toBe(hex(data));
    expect(recorded(rig)).toEqual([]);
  });

  test('a redownload over an unchanged file clears the record of the staging copy it renamed into place', async () => {
    const rig = createRig();
    const record = rig.seedSettled('photo.png', bytes(149, 300));
    const theirs = bytes(150, 320);
    rig.cloud.overwrite(record.assetId, theirs);
    const seen = recordedAt(rig, ['rename']);

    await rig.start();
    await rig.drainTransfers();

    const placed = rig.hintsOf('photo.png').ino;
    expect(seen).toEqual([
      {
        op: 'rename',
        rows: [
          {
            relPath: expect.stringMatching(/^photo\.png\.tmp\.[0-9a-f-]{36}$/),
            ino: placed,
            onDisk: placed,
          },
        ],
      },
    ]);
    expect(rig.files()).toEqual(['photo.png']);
    expect(hex(rig.read('photo.png'))).toBe(hex(theirs));
    expect(recorded(rig)).toEqual([]);
  });

  test('a download cut off mid-stream clears the record of the staging copy it discards', async () => {
    useFakeClock();
    const rig = createRig();
    const data = bytes(151, 300_000);
    const record = rig.cloud.seed('movie.png', data);
    rig.cloud.fetchGate = async () => ({
      kind: 'serve',
      bytes: data,
      etag: record.etag,
      cutAfter: 100_000,
    });
    const seen = recordedAt(rig, ['unlink']);

    await rig.start();
    await rig.drain();

    const onDisk = seen[0]?.rows[0]?.onDisk;
    expect(onDisk).toEqual(expect.stringMatching(/^-?\d+$/));
    expect(seen).toEqual([
      {
        op: 'unlink',
        rows: [
          {
            relPath: expect.stringMatching(/^movie\.png\.tmp\.[0-9a-f-]{36}$/),
            ino: onDisk,
            onDisk,
          },
        ],
      },
    ]);
    expect(rig.files()).toEqual([]);
    expect(recorded(rig)).toEqual([]);
  });

  test('a download that finishes after stop() clears the record of the staging copy it discards', async () => {
    const rig = createRig();
    const data = bytes(153, 500);
    const record = rig.cloud.seed('photo.png', data);
    rig.cloud.fetchGate = (_record, signal) =>
      new Promise((resolve) => {
        signal?.addEventListener(
          'abort',
          () => resolve({ kind: 'serve', bytes: data, etag: record.etag }),
          { once: true },
        );
      });
    const seen = recordedAt(rig, ['unlink']);

    await rig.start();
    expect(rig.lane.inFlight).toBe(1);
    await rig.lane.stop();

    const onDisk = seen[0]?.rows[0]?.onDisk;
    expect(onDisk).toEqual(expect.stringMatching(/^-?\d+$/));
    expect(seen).toEqual([
      {
        op: 'unlink',
        rows: [
          {
            relPath: expect.stringMatching(/^photo\.png\.tmp\.[0-9a-f-]{36}$/),
            ino: onDisk,
            onDisk,
          },
        ],
      },
    ]);
    expect(rig.files()).toEqual([]);
    expect(recorded(rig)).toEqual([]);
  });

  test('a staging copy whose removal failed stays recorded until the next pass removes it', async () => {
    useFakeClock();
    const rig = createRig();
    const data = bytes(152, 500);
    rig.cloud.seed('photo.png', data);
    rig.tap.failNext.set('unlink', 1);

    await rig.start();
    await rig.drainTransfers();

    const placed = rig.hintsOf('photo.png').ino;
    const left = staged(rig);
    expect(left).toEqual([expect.stringMatching(/^photo\.png\.tmp\.[0-9a-f-]{36}$/)]);
    expect(recorded(rig)).toEqual([{ relPath: left[0], ino: placed, onDisk: placed }]);

    await rig.tick();

    expect(rig.files()).toEqual(['photo.png']);
    expect(hex(rig.read('photo.png'))).toBe(hex(data));
    expect(recorded(rig)).toEqual([]);
  });

  test('a download cut off mid-stream leaves neither the file nor its staging copy, and the next pass fetches it whole', async () => {
    useFakeClock();
    const rig = createRig();
    const data = bytes(140, 300_000);
    const record = rig.cloud.seed('movie.png', data);
    let cuts = 0;
    rig.cloud.fetchGate = async () => {
      cuts++;
      return { kind: 'serve', bytes: data, etag: record.etag, cutAfter: 100_000 };
    };

    await rig.start();
    await rig.drain();

    expect(cuts).toBe(1);
    expect(rig.files()).toEqual([]);
    expect(rig.custody.settlements(WS)).toEqual([]);

    rig.cloud.fetchGate = null;
    await elapse((LADDER_MS[0] ?? 0) * 2);
    await rig.settle({ until: () => existsSync(join(rig.folder, 'movie.png')) });

    expect(rig.files()).toEqual(['movie.png']);
    expect(hex(rig.read('movie.png'))).toBe(hex(data));
    expect(rig.custody.settlements(WS).map((s) => [s.relPath, s.sha256, s.byteLength])).toEqual([
      ['movie.png', sha256Bytes(data), data.byteLength],
    ]);
  });

  test('a body that does not match its digests leaves no staging copy behind and holds the record as damaged', async () => {
    const rig = createRig();
    const record = rig.cloud.seed('photo.png', bytes(141, 900));
    rig.cloud.fetchGate = async () => ({
      kind: 'serve',
      bytes: bytes(142, 900),
      etag: record.etag,
    });

    await rig.start();
    await rig.settle({ until: () => rig.custody.holds(WS).length === 1 });

    expect(rig.custody.holds(WS).map((hold) => hold.reason)).toEqual(['cloud-copy-damaged']);
    expect(rig.files()).toEqual([]);
  });

  test('a staging write that runs out of disk discards the staging copy and reports the folder full while other files still land', async () => {
    const full = Object.assign(new Error("ENOSPC: no space left on device, write 'big.png'"), {
      code: 'ENOSPC',
    });
    const reported: Error[] = [];
    const fs: AssetLaneFs = {
      ...defaultAssetLaneFs,
      writeChunks: async (path, chunks, mode) => {
        if (!basename(path).startsWith('big.png.tmp.')) {
          return defaultAssetLaneFs.writeChunks(path, chunks, mode);
        }
        async function* untilFull(): AsyncGenerator<Uint8Array> {
          for await (const chunk of chunks) {
            yield chunk;
            throw full;
          }
        }
        return defaultAssetLaneFs.writeChunks(path, untilFull(), mode);
      },
    };
    let diskFull = false;
    const rig = createRig({
      fs,
      health: {
        diskFull: () => diskFull,
        reportFolderWide: (err) => {
          reported.push(err);
          if (folderWideFailure(err)?.message === DISK_FULL) diskFull = true;
        },
      },
    });
    const small = bytes(143, 200);
    rig.cloud.seed('big.png', bytes(144, 200_000));
    rig.cloud.seed('small.png', small);

    await rig.start();
    await rig.settle({ until: () => existsSync(join(rig.folder, 'small.png')) });
    await rig.drain();

    expect(reported).toEqual([full]);
    expect(rig.files()).toEqual(['small.png']);
    expect(hex(rig.read('small.png'))).toBe(hex(small));
  });

  test('an unrecorded staging copy at least 30 s old beside the target is swept by the next download of it', async () => {
    const rig = createRig();
    const data = bytes(145, 400);
    rig.cloud.seed('photo.png', data);
    const leftover = join(rig.folder, `photo.png.tmp.${randomUUID()}`);
    writeFileSync(leftover, bytes(146, 4_000));
    const hourAgo = new Date(Date.now() - 3_600_000);
    utimesSync(leftover, hourAgo, hourAgo);

    await rig.start();
    await rig.settle({ until: () => existsSync(join(rig.folder, 'photo.png')) });

    expect(rig.files()).toEqual(['photo.png']);
    expect(hex(rig.read('photo.png'))).toBe(hex(data));
  });

  test('a download that finishes after stop() leaves no staging copy behind', async () => {
    const rig = createRig();
    const data = bytes(147, 500);
    const record = rig.cloud.seed('photo.png', data);
    rig.cloud.fetchGate = (_record, signal) =>
      new Promise((resolve) => {
        signal?.addEventListener(
          'abort',
          () => resolve({ kind: 'serve', bytes: data, etag: record.etag }),
          { once: true },
        );
      });

    await rig.start();
    expect(rig.lane.inFlight).toBe(1);
    await rig.lane.stop();

    expect(rig.lane.inFlight).toBe(0);
    expect(staged(rig)).toEqual([]);
    expect(rig.files()).toEqual([]);
    expect(rig.custody.settlements(WS)).toEqual([]);
  });
});

describe('AssetLane while the disk-full hold is on', () => {
  const heldRig = (): { rig: Rig; release(): void } => {
    let full = true;
    const rig = createRig({ health: { diskFull: () => full, reportFolderWide: () => {} } });
    return {
      rig,
      release: () => {
        full = false;
      },
    };
  };

  test('a file whose record was deleted in the cloud stays in the folder until the hold releases, then moves to the trash', async () => {
    const { rig, release } = heldRig();
    const data = bytes(158, 70);
    const record = rig.seedSettled('gone.png', data);
    rig.cloud.remove(record.assetId);

    await rig.start();
    await rig.settle();

    expect(rig.files()).toEqual(['gone.png']);
    expect(hex(rig.read('gone.png'))).toBe(hex(data));
    expect(rig.notices).toEqual([]);
    expect(rig.custody.settlements(WS).map((s) => s.assetId)).toEqual([record.assetId]);

    release();
    await rig.settle();

    expect(rig.files()).toEqual([]);
    expect(rig.notices).toEqual([
      {
        reason: 'asset-trashed',
        relPath: 'gone.png',
        detail: expect.stringMatching(/\/trash\/[0-9a-f-]+\/gone\.png$/),
      },
    ]);
    expect(rig.custody.settlements(WS)).toEqual([]);
  });

  test('a stale replace fetches nothing while the hold is on, and once it releases the next listing keeps the local bytes as a conflict sibling', async () => {
    useFakeClock();
    const { rig, release } = heldRig();
    const A = bytes(159, 100);
    const B = bytes(160, 110);
    const C = bytes(161, 120);
    const record = rig.seedSettled('photo.png', A);
    const stale = rig.cloud.listing();
    rig.write('photo.png', B);
    rig.cloud.overwrite(record.assetId, C);

    rig.lane.touch([rel('photo.png')]);
    await rig.settle({ listing: () => stale, until: () => rig.cloud.replaces.length > 0 });

    expect(rig.cloud.replaces[0]).toEqual({ assetId: record.assetId, outcome: 'stale' });
    expect(rig.tap.count('fetchRecord')).toBe(0);
    expect(rig.files()).toEqual(['photo.png']);
    expect(hex(rig.read('photo.png'))).toBe(hex(B));
    expect(rig.custody.uploads(WS)).toEqual([]);
    const replaces = rig.cloud.replaces.length;

    await rig.settle();

    expect(rig.tap.count('fetchRecord')).toBe(0);
    expect(rig.files()).toEqual(['photo.png']);
    expect(rig.cloud.replaces).toHaveLength(replaces);

    release();
    await rig.settle({ until: () => rig.files().length === 2 });

    const sibling = rig.files().find((f) => f !== 'photo.png');
    expect(sibling).toMatch(/^photo\.png\.sync-conflict-\d{8}-\d{6}-ab12cd34$/);
    expect(hex(rig.read('photo.png'))).toBe(hex(C));
    expect(hex(rig.read(sibling ?? ''))).toBe(hex(B));
    expect(rig.tap.count('fetchRecord')).toBe(1);
    expect(rig.cloud.replaces).toHaveLength(replaces);
    expect(rig.notices).toEqual([
      { reason: 'asset-kept-both', relPath: 'photo.png', detail: sibling },
    ]);
  });
});

describe('AssetLane files that change too often', () => {
  const CHURN = { firstWaitMs: 1_000, attempts: 3, quietMs: 10_000 };
  const LOG = 'app.log';
  const LOG_SUBJECT = assetStuckSubject({ kind: 'path', fold: pathFold(rel(LOG)) });

  function utf8(text: string): Uint8Array {
    return new TextEncoder().encode(text);
  }

  function churnHolds(rig: Rig): AssetHold[] {
    return rig.custody.holds(WS).filter((hold) => hold.reason === 'changes-too-often');
  }

  async function runFor(rig: Rig, ms: number): Promise<void> {
    for (let spent = 0; spent < ms; spent += STABILITY_MS) {
      await elapse(STABILITY_MS);
      await rig.tick();
      await rig.drain();
    }
  }

  async function runUntil(
    rig: Rig,
    done: () => boolean,
    failure: string,
    limitMs = 60_000,
  ): Promise<void> {
    for (let spent = 0; !done(); spent += STABILITY_MS) {
      if (spent > limitMs) throw new Error(failure);
      await elapse(STABILITY_MS);
      await rig.tick();
      await rig.drain();
    }
  }

  function syncedAsOnDisk(rig: Rig): boolean {
    const settled = rig.custody.settlements(WS).find((row) => row.relPath === LOG);
    return (
      settled !== undefined &&
      settled.sha256 === sha256Bytes(rig.read(LOG)) &&
      rig.custody.uploads(WS).length === 0
    );
  }

  function sameHints(rig: Rig): boolean {
    const settled = rig.custody.settlements(WS).find((row) => row.relPath === LOG);
    return JSON.stringify(settled?.hints) === JSON.stringify(rig.hintsOf(LOG));
  }

  function outrunEveryDigest(rig: Rig): { readAt: number[]; stop(): void } {
    const log = join(rig.folder, LOG);
    const readAt: number[] = [];
    let appending = true;
    rig.tap.onHit = (op) => {
      if (op !== 'readRange') return;
      readAt.push(Date.now());
      if (appending) appendFileSync(log, `appended during read ${readAt.length}\n`);
    };
    return {
      readAt,
      stop: () => {
        appending = false;
      },
    };
  }

  function statusTrail(rig: Rig, relPath: string, from = 0): string[] {
    return rig.events
      .slice(from)
      .flatMap((event) =>
        event.kind === 'upload-status' && event.relPath === relPath
          ? [event.status.kind === 'held' ? `held: ${event.status.reason}` : event.status.kind]
          : [],
      );
  }

  function holdRows(rig: Rig): (readonly [string, HoldReason])[] {
    return rig.custody
      .holds(WS)
      .map((hold) => [hold.relPath, hold.reason] as const)
      .sort(([a], [b]) => a.localeCompare(b));
  }

  async function lookUntil(
    rig: Rig,
    done: () => boolean,
    limitMs: number,
    changing: readonly string[] = [],
  ): Promise<void> {
    for (let spent = 0; !done() && spent < limitMs; spent += STABILITY_MS) {
      for (const relPath of changing) appendFileSync(join(rig.folder, relPath), 'appended\n');
      if (changing.length > 0) rig.lane.touch(changing.map(rel));
      await elapse(STABILITY_MS);
      await rig.tick();
      await rig.drain();
    }
  }

  test('a file whose every digest is outrun waits twice as long before each retry, then holds and is only looked at until it stays quiet', async () => {
    useFakeClock();
    const rig = createRig({ churn: CHURN });
    rig.write(LOG, utf8('line 0\n'));
    const outrun = outrunEveryDigest(rig);
    await rig.start();

    await runUntil(rig, () => churnHolds(rig).length > 0, 'the file never held');

    expect(outrun.readAt).toHaveLength(CHURN.attempts);
    const [first, second, third] = outrun.readAt;
    expect((second ?? 0) - (first ?? 0)).toBeGreaterThanOrEqual(CHURN.firstWaitMs);
    expect((third ?? 0) - (second ?? 0)).toBeGreaterThanOrEqual(2 * CHURN.firstWaitMs);
    expect(rig.cloud.calls).toEqual([]);
    expect(churnHolds(rig).map(({ relPath, fingerprint }) => [relPath, fingerprint])).toEqual([
      [LOG, { kind: 'churn', lastSyncedMs: null, attempts: CHURN.attempts }],
    ]);
    expect(rig.surface.projected).toContainEqual([LOG_SUBJECT, 'changes-too-often', LOG]);

    const looksBefore = rig.tap.count('lstat');
    let lastChangeAt = 0;
    for (let append = 0; append < 5; append++) {
      appendFileSync(join(rig.folder, LOG), `held append ${append}\n`);
      lastChangeAt = Date.now();
      rig.lane.touch([rel(LOG)]);
      await runFor(rig, CHURN.quietMs / 5);
    }
    expect(rig.tap.count('lstat')).toBeGreaterThan(looksBefore);
    expect(outrun.readAt).toHaveLength(CHURN.attempts);
    expect(rig.cloud.calls).toEqual([]);
    expect(churnHolds(rig)).toHaveLength(1);

    outrun.stop();
    await runUntil(rig, () => syncedAsOnDisk(rig), 'the quiet file never synced');

    expect(outrun.readAt[CHURN.attempts]).toBeGreaterThanOrEqual(lastChangeAt + CHURN.quietMs);
    expect(rig.cloud.uploads.map((upload) => upload.name)).toEqual([LOG]);
    expect(churnHolds(rig)).toEqual([]);
  });

  test('Try again releases the hold at once and makes one fresh attempt with the count reset', async () => {
    useFakeClock();
    const rig = createRig({ churn: { ...CHURN, quietMs: 10 * 60_000 } });
    rig.write(LOG, utf8('line 0\n'));
    const outrun = outrunEveryDigest(rig);
    await rig.start();
    await runUntil(rig, () => churnHolds(rig).length > 0, 'the file never held');
    const readsWhenHeld = outrun.readAt.length;

    await rig.schedule(() => rig.lane.retry(LOG_SUBJECT));
    await runUntil(
      rig,
      () => outrun.readAt.length > readsWhenHeld,
      'Try again made no attempt',
      CHURN.firstWaitMs,
    );
    await rig.drain();

    expect(churnHolds(rig)).toEqual([]);
    outrun.stop();
    await runUntil(rig, () => syncedAsOnDisk(rig), 'the file never synced after Try again');
    expect(rig.cloud.uploads.map((upload) => upload.name)).toEqual([LOG]);
    expect(churnHolds(rig)).toEqual([]);
  });

  test('a file that changes now and then, and syncs in between, never holds', async () => {
    useFakeClock();
    const rig = createRig({ churn: CHURN });
    const log = join(rig.folder, LOG);
    let outrunNextRead = true;
    let outrun = 0;
    rig.tap.onHit = (op) => {
      if (op !== 'readRange' || !outrunNextRead) return;
      outrunNextRead = false;
      outrun++;
      rig.write(LOG, utf8(`${readFileSync(log, 'utf8')}appended during a read\n`));
    };
    rig.write(LOG, utf8('version 0\n'));
    await rig.start();
    await runUntil(rig, () => syncedAsOnDisk(rig), 'the first version never synced');

    for (let version = 1; version <= CHURN.attempts + 1; version++) {
      outrunNextRead = true;
      rig.write(LOG, utf8(`version ${version}\n`));
      rig.lane.touch([rel(LOG)]);
      await runUntil(
        rig,
        () => syncedAsOnDisk(rig),
        `version ${version} never synced`,
        CHURN.quietMs / 2,
      );
    }

    expect(outrun).toBe(CHURN.attempts + 2);
    expect(
      rig.events.filter((event) => event.kind === 'upload-status' && event.status.kind === 'held'),
    ).toEqual([]);
  });

  test.each([false, true])(
    'a file that changes back to the bytes it synced counts as synced, so its count starts again (restored timestamp: %s)',
    async (restoreMtime) => {
      useFakeClock();
      const rig = createRig({ churn: { ...CHURN, attempts: 2 } });
      const log = join(rig.folder, LOG);
      const SYNCED = utf8('synced version\n');
      rig.seedSettled(LOG, SYNCED);
      let outrunNextRead = false;
      rig.tap.onHit = (op) => {
        if (op !== 'readRange' || !outrunNextRead) return;
        outrunNextRead = false;
        appendFileSync(log, 'appended during a read\n');
      };
      await rig.start();

      for (let round = 1; round <= 3; round++) {
        outrunNextRead = true;
        rig.write(LOG, utf8(`edit ${round}\n`));
        rig.lane.touch([rel(LOG)]);
        await runUntil(rig, () => !outrunNextRead, `edit ${round} was never read`);
        const settledFrom = rig.events.length;
        rig.write(LOG, SYNCED);
        const mtime = (T + (restoreMtime && round === 2 ? 1 : round) * 1_000) / 1_000;
        utimesSync(log, mtime, mtime);
        if (restoreMtime && round === 2) expect(sameHints(rig)).toBe(true);
        rig.lane.touch([rel(LOG)]);
        await runUntil(
          rig,
          () =>
            rig.events
              .slice(settledFrom)
              .some((event) => event.kind === 'upload-settled' && event.relPath === LOG) &&
            syncedAsOnDisk(rig) &&
            sameHints(rig),
          `round ${round} never settled back`,
          CHURN.quietMs / 2,
        );
      }

      expect(rig.cloud.calls.filter((call) => call.startsWith('create'))).toEqual([]);
      expect(
        rig.events.filter(
          (event) => event.kind === 'upload-status' && event.status.kind === 'held',
        ),
      ).toEqual([]);
    },
  );

  test('a digest spread over ticks is abandoned when the file changes between its chunks', async () => {
    useFakeClock();
    const MIB = 1024 * 1024;
    const rig = createRig({
      churn: { ...CHURN, attempts: 1 },
      budget: {
        downloads: { count: 32, bytes: MIB },
        uploads: { count: 8, bytes: MIB },
        digests: { count: 64, bytes: 1 },
      },
    });
    const log = join(rig.folder, LOG);
    let armed: 'after-read' | 'next-look' | null = null;
    rig.tap.onHit = (op) => {
      if (op === 'readRange' && rig.tap.count('readRange') === 2) armed = 'after-read';
      else if (op === 'lstat' && armed === 'after-read') armed = 'next-look';
      else if (op === 'lstat' && armed === 'next-look') {
        armed = null;
        appendFileSync(log, 'appended between chunks\n');
      }
    };
    rig.write(LOG, new Uint8Array(9 * MIB));
    await rig.start();

    await runUntil(rig, () => churnHolds(rig).length > 0, 'the abandoned digest never counted');

    expect(rig.tap.count('readRange')).toBe(2);
    expect(rig.cloud.calls).toEqual([]);
  });

  test('a held file that synced before names the time its synced copy was last modified', async () => {
    useFakeClock();
    const rig = createRig({ churn: CHURN });
    rig.seedSettled(LOG, utf8('version 0\n'));
    const syncedMtimeMs = rig.hintsOf(LOG).mtimeMs;
    rig.write(LOG, utf8('version 1\n'));
    outrunEveryDigest(rig);
    await rig.start();

    await runUntil(rig, () => churnHolds(rig).length > 0, 'the file never held');

    expect(churnHolds(rig).map((hold) => hold.fingerprint)).toEqual([
      { kind: 'churn', lastSyncedMs: syncedMtimeMs, attempts: CHURN.attempts },
    ]);
  });

  test('deleting a held file lets go of its hold, and a new file at that path syncs without waiting', async () => {
    useFakeClock();
    const rig = createRig({ churn: CHURN });
    rig.write(LOG, utf8('line 0\n'));
    const outrun = outrunEveryDigest(rig);
    await rig.start();
    await runUntil(rig, () => churnHolds(rig).length > 0, 'the file never held');

    rmSync(join(rig.folder, LOG));
    rig.lane.touch([], [rel(LOG)]);
    await runUntil(rig, () => churnHolds(rig).length === 0, 'the hold outlived its file');

    outrun.stop();
    rig.write(LOG, utf8('a new file\n'));
    rig.lane.touch([rel(LOG)]);
    await runUntil(
      rig,
      () => syncedAsOnDisk(rig),
      'the new file waited out a hold it never had',
      CHURN.quietMs / 2,
    );
    expect(churnHolds(rig)).toEqual([]);
  });

  test('a hold kept across a restart still keeps the file unread until it stays quiet', async () => {
    useFakeClock();
    const rig = createRig({ churn: CHURN });
    rig.write(LOG, utf8('line 0\n'));
    const outrun = outrunEveryDigest(rig);
    await rig.start();
    await runUntil(rig, () => churnHolds(rig).length > 0, 'the file never held');

    await rig.lane.stop();
    rig.lane = rig.newLane();
    await rig.start();
    for (let append = 0; append < 3; append++) {
      appendFileSync(join(rig.folder, LOG), `after restart ${append}\n`);
      rig.lane.touch([rel(LOG)]);
      await runFor(rig, CHURN.quietMs / 5);
    }
    expect(outrun.readAt).toHaveLength(CHURN.attempts);
    expect(churnHolds(rig)).toHaveLength(1);

    outrun.stop();
    await runUntil(rig, () => syncedAsOnDisk(rig), 'the quiet file never synced after a restart');
    expect(churnHolds(rig)).toEqual([]);
  });

  test('a hold kept across a restart gives the facts its row names before the lane runs again', async () => {
    useFakeClock();
    const rig = createRig({ churn: CHURN });
    rig.write(LOG, utf8('line 0\n'));
    const outrun = outrunEveryDigest(rig);
    await rig.start();
    await runUntil(rig, () => churnHolds(rig).length > 0, 'the file never held');
    await rig.lane.stop();
    outrun.stop();

    rig.lane = rig.newLane();
    const [hold] = churnHolds(rig);
    if (hold === undefined) throw new Error('the hold did not survive the restart');

    expect(rig.lane.heldFactsOf(assetStuckSubject(hold.subject))).toEqual({
      lastSyncedAt: null,
      automaticRecheck: 'background',
    });
    expect(rig.lane.heldFactsOf('asset:never-held.bin')).toEqual({});
  });

  test('an upload whose file changes before its create is sent counts as an abandoned attempt toward the hold', async () => {
    useFakeClock();
    const rig = createRig({ churn: { ...CHURN, attempts: 2 } });
    const log = join(rig.folder, LOG);
    let looksSinceRead: number | null = null;
    rig.tap.onHit = (op) => {
      if (op === 'readRange') looksSinceRead = 0;
      else if (op === 'lstat' && looksSinceRead !== null && ++looksSinceRead === 2) {
        looksSinceRead = null;
        appendFileSync(log, 'appended before the create\n');
      }
    };
    rig.write(LOG, utf8('line 0\n'));
    await rig.start();

    await runUntil(rig, () => churnHolds(rig).length > 0, 'the file never held');

    expect(rig.tap.count('createUpload')).toBe(0);
    expect(rig.tap.count('readRange')).toBe(2);
    expect(rig.custody.uploads(WS)).toEqual([]);
  });

  test.each([
    ['after the cloud created it', 'end'],
    ['before the cloud answered its create', null],
  ] as const)(
    'an upload outrun %s counts as an abandoned attempt toward the hold',
    async (_when, endCall) => {
      useFakeClock();
      const rig = createRig({ churn: { ...CHURN, attempts: 2 } });
      const log = join(rig.folder, LOG);
      rig.tap.onHit = (op) => {
        if (op !== 'createUpload') return;
        appendFileSync(log, 'appended while uploading\n');
        if (endCall === null) rig.tap.failNext.set('createUpload', 1);
      };
      rig.write(LOG, utf8('line 0\n'));
      await rig.start();

      await runUntil(rig, () => churnHolds(rig).length > 0, 'the file never held');

      expect(rig.tap.count('createUpload')).toBe(2);
      expect(rig.cloud.calls.filter((call) => call.startsWith('end'))).toHaveLength(
        endCall === null ? 0 : 2,
      );
      expect(rig.cloud.calls.filter((call) => call.startsWith('complete'))).toEqual([]);
      expect(rig.custody.uploads(WS)).toEqual([]);
    },
  );

  test('a file changing at every look backs off, syncs when that wait ends once it stops changing during it, and a later single save syncs without backing off', async () => {
    useFakeClock();
    const churn = { ...CHURN, attempts: 5 };
    const rig = createRig({ churn });
    rig.write(LOG, utf8('line 0\n'));
    await rig.start();

    await lookUntil(rig, () => statusTrail(rig, LOG).includes('retrying'), 2 * churn.firstWaitMs, [
      LOG,
    ]);
    expect(statusTrail(rig, LOG)).toContain('retrying');
    const backedOffBy = Date.now();
    const backedOffAfter = backedOffBy - STABILITY_MS;

    await lookUntil(rig, () => false, churn.firstWaitMs / 2, [LOG]);
    expect(Date.now()).toBeLessThan(backedOffAfter + churn.firstWaitMs);
    expect(syncedAsOnDisk(rig)).toBe(false);

    await lookUntil(rig, () => syncedAsOnDisk(rig), 3 * churn.firstWaitMs);
    expect(syncedAsOnDisk(rig)).toBe(true);
    expect(Date.now()).toBeGreaterThan(backedOffAfter + churn.firstWaitMs);
    expect(Date.now()).toBeLessThan(backedOffBy + 2 * churn.firstWaitMs);
    expect(rig.custody.holds(WS)).toEqual([]);

    await runFor(rig, churn.firstWaitMs);
    const savedFrom = rig.events.length;
    const savedAt = Date.now();
    rig.write(LOG, utf8('saved once\n'));
    rig.lane.touch([rel(LOG)]);
    await lookUntil(rig, () => syncedAsOnDisk(rig), churn.firstWaitMs);
    expect(statusTrail(rig, LOG, savedFrom)).not.toContain('retrying');
    expect(syncedAsOnDisk(rig)).toBe(true);
    expect(Date.now()).toBeLessThan(savedAt + churn.firstWaitMs / 2);
  });

  test('a file held as too large keeps that hold while it changes at every look, while a file changing alike backs off and holds', async () => {
    useFakeClock();
    const BIG = 'big.log';
    const rig = createRig({
      churn: { ...CHURN, attempts: 2 },
      limits: { ...CLOUD_UPLOAD_LIMITS, maxSize: 4096 },
    });
    rig.write(BIG, bytes(3, 8192));
    rig.write(LOG, utf8('line 0\n'));
    await rig.start();
    await lookUntil(
      rig,
      () => syncedAsOnDisk(rig) && holdRows(rig).length > 0,
      2 * CHURN.firstWaitMs,
    );
    expect(syncedAsOnDisk(rig)).toBe(true);
    expect(holdRows(rig)).toEqual([[BIG, 'too-large']]);

    const from = rig.events.length;
    await lookUntil(
      rig,
      () => holdRows(rig).some(([relPath]) => relPath === LOG),
      4 * CHURN.firstWaitMs,
      [BIG, LOG],
    );

    expect(holdRows(rig)).toEqual([
      [LOG, 'changes-too-often'],
      [BIG, 'too-large'],
    ]);
    const trail = statusTrail(rig, LOG, from);
    expect(trail.slice(trail.indexOf('retrying'))).toEqual(['retrying', 'held: changes-too-often']);
    expect(statusTrail(rig, BIG, from).filter((status) => status !== 'held: too-large')).toEqual(
      [],
    );
    expect(rig.hintsOf(BIG).size).toBeGreaterThan(8192);
  });
});

describe('AssetLane facts a held row restores after a restart', () => {
  const CLASH: AssetHold = {
    subject: { kind: 'path', fold: pathFold(rel('photo.png')) },
    relPath: rel('photo.png'),
    reason: 'name-clash',
    fingerprint: { kind: 'clash', path: rel('photo.png'), clashesWith: rel('Photo.png') },
    firstSeenMs: T,
  };
  const CHURN_HOLD: AssetHold = {
    subject: { kind: 'path', fold: pathFold(rel('app.log')) },
    relPath: rel('app.log'),
    reason: 'changes-too-often',
    fingerprint: { kind: 'churn', lastSyncedMs: T - 60_000, attempts: 5 },
    firstSeenMs: T,
  };

  function corruptFingerprint(custodyPath: string, relPath: string): void {
    const raw = new DatabaseSync(custodyPath);
    try {
      raw
        .prepare('UPDATE asset_hold SET fingerprint = ? WHERE workspace_id = ? AND rel_path = ?')
        .run('{"kind":"clash"}', WS, relPath);
    } finally {
      raw.close();
    }
  }

  test('a clash row names the file it clashes with and a changes-too-often row its last sync, read from their holds', () => {
    const rig = createRig();
    rig.custody.openHold(WS, CLASH);
    rig.custody.openHold(WS, CHURN_HOLD);
    const restarted = rig.newLane();

    expect(restarted.heldFactsOf(assetStuckSubject(CLASH.subject))).toEqual({
      clashesWith: 'Photo.png',
    });
    expect(restarted.heldFactsOf(assetStuckSubject(CHURN_HOLD.subject))).toEqual({
      lastSyncedAt: T - 60_000,
      automaticRecheck: 'background',
    });
  });

  test('a damaged-copy row names the check that failed, read from its hold, and a hold an earlier build stored without one names none', () => {
    const rig = createRig();
    const photo = rig.cloud.seed('photo.png', bytes(41, 64));
    const chart = rig.cloud.seed('chart.png', bytes(42, 64));
    const damaged: AssetHold = {
      subject: { kind: 'asset', assetId: photo.assetId },
      relPath: rel('photo.png'),
      reason: 'cloud-copy-damaged',
      fingerprint: {
        kind: 'record',
        sha256: photo.sha256,
        path: rel('photo.png'),
        failedCheck: 'download-digest-mismatch',
      },
      firstSeenMs: T,
    };
    const damagedBeforeChecks: AssetHold = {
      subject: { kind: 'asset', assetId: chart.assetId },
      relPath: rel('chart.png'),
      reason: 'cloud-copy-damaged',
      fingerprint: { kind: 'name', path: rel('chart.png') },
      firstSeenMs: T,
    };
    rig.custody.openHold(WS, damaged);
    rig.custody.openHold(WS, damagedBeforeChecks);
    const restarted = rig.newLane();

    expect(restarted.heldFactsOf(assetStuckSubject(damaged.subject))).toEqual({
      failedCheck: 'download-digest-mismatch',
    });
    expect(restarted.heldFactsOf(assetStuckSubject(damagedBeforeChecks.subject))).toEqual({});
  });

  test('an unreadable hold gives its row no extra facts and is logged, while other rows and page rows are unaffected', () => {
    const warnings: string[] = [];
    const logger: DaemonLogger = {
      ...SILENT,
      warn: (_obj, msg) => {
        if (msg !== undefined) warnings.push(msg);
      },
    };
    const rig = createRig({ logger });
    rig.custody.openHold(WS, CLASH);
    rig.custody.openHold(WS, CHURN_HOLD);
    corruptFingerprint(rig.custodyPath, CLASH.relPath);
    const restarted = rig.newLane();

    expect(restarted.heldFactsOf(assetStuckSubject(CLASH.subject))).toEqual({});
    expect(warnings).toEqual([
      'a held file row could not read its hold, so it shows no facts from it',
    ]);
    expect(restarted.heldFactsOf(assetStuckSubject(CHURN_HOLD.subject))).toEqual({
      lastSyncedAt: T - 60_000,
      automaticRecheck: 'background',
    });
    expect(restarted.heldFactsOf('notes')).toEqual({});
  });
});

describe('defaultAssetLaneFs.writeChunks', () => {
  async function* chunksOf(...parts: Uint8Array[]): AsyncGenerator<Uint8Array> {
    for (const part of parts) yield part;
  }

  const scratchDirs: string[] = [];
  const scratch = (): string => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'ok-asset-lane-chunks-')));
    scratchDirs.push(dir);
    return dir;
  };

  afterEach(() => {
    for (const dir of scratchDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  test('reports the inode of the file it creates before writing a byte, and the written file keeps that inode', async () => {
    const path = join(scratch(), 'nested', `photo.png.tmp.${randomUUID()}`);
    const first = bytes(154, 4_000);
    const second = bytes(155, 6_000);
    const reported: { ino: FileId; size: number }[] = [];

    await defaultAssetLaneFs.writeChunks(path, chunksOf(first, second), 0o644, (ino) => {
      reported.push({ ino, size: lstatSync(path).size });
    });

    expect(reported).toEqual([{ ino: fileIdOf(lstatSync(path, { bigint: true })), size: 0 }]);
    expect(hex(new Uint8Array(readFileSync(path)))).toBe(hex(first) + hex(second));
  });

  test('refuses a path that already holds a file and leaves its bytes untouched', async () => {
    const path = join(scratch(), `photo.png.tmp.${randomUUID()}`);
    const existing = bytes(156, 2_000);
    writeFileSync(path, existing);
    const reported: FileId[] = [];

    await expect(
      defaultAssetLaneFs.writeChunks(path, chunksOf(bytes(157, 10)), 0o644, (ino) =>
        reported.push(ino),
      ),
    ).rejects.toMatchObject({ code: 'EEXIST' });

    expect(reported).toEqual([]);
    expect(hex(new Uint8Array(readFileSync(path)))).toBe(hex(existing));
  });
});

describe('PRD-9553 excluded drain recovery', () => {
  test.each([false, true])(
    'an unavailable spelling check preserves drain marks until admission recovers to %s',
    async (recovered) => {
      useFakeClock();
      let admitted: boolean | null = null;
      const rig = createRig({ mode: 'upload-only', assetAdmission: () => testAdmission(admitted) });
      const data = bytes(67, 90);
      rig.write('private.jpg', data);
      rig.custody.markDrain(WS, {
        relPath: rel('private.jpg'),
        hints: rig.hintsOf('private.jpg'),
        markedMs: Date.now(),
      });
      const marks = rig.custody.drainMarks(WS);
      await rig.start();
      expect(rig.custody.drainMarks(WS)).toEqual(marks);
      expect(rig.tap.count('lstat')).toBe(0);
      expect(rig.tap.count('unlink')).toBe(0);
      expect(await rig.lane.drained()).toBe(false);
      admitted = recovered;
      await rig.tick();
      expect(rig.custody.drainMarks(WS)).toEqual([]);
      expect(rig.files().includes('private.jpg')).toBe(!recovered);
    },
  );

  test('a drain keeps a staged file that is ignored while the drain checks it', async () => {
    useFakeClock();
    let admission: PathAdmission = PATH_ADMITTED;
    const rig = createRig({
      mode: 'upload-only',
      assetAdmission: () => admission,
      fs: {
        ...defaultAssetLaneFs,
        async lstat(absPath) {
          const probe = await defaultAssetLaneFs.lstat(absPath);
          if (basename(absPath) === 'private.jpg') admission = PATH_EXCLUDED;
          return probe;
        },
      },
    });
    const data = bytes(67, 90);
    rig.write('private.jpg', data);
    rig.custody.markDrain(WS, {
      relPath: rel('private.jpg'),
      hints: rig.hintsOf('private.jpg'),
      markedMs: Date.now(),
    });
    await rig.tick();
    expect(rig.read('private.jpg')).toEqual(data);
    expect(rig.custody.drainMarks(WS)).toEqual([]);
  });

  test('a persisted drain mark never deletes a file excluded before restart', async () => {
    useFakeClock();
    const rig = createRig({ mode: 'upload-only', assetAdmission: () => PATH_EXCLUDED });
    const data = bytes(67, 90);
    rig.write('private.jpg', data);
    rig.custody.markDrain(WS, {
      relPath: rel('private.jpg'),
      hints: rig.hintsOf('private.jpg'),
      markedMs: Date.now(),
    });
    await rig.start();
    await rig.settle();
    expect(rig.files()).toContain('private.jpg');
    expect(rig.read('private.jpg')).toEqual(data);
    expect(rig.custody.drainMarks(WS)).toEqual([]);
    expect(rig.tap.count('unlink')).toBe(0);
    expect(await rig.lane.drained()).toBe(true);
  });
});

describe('asset effects under a binding safety hold', () => {
  const HOLD = { kind: 'branch-mismatch', detail: { repository: '.' } } as const;

  interface GatedRig {
    readonly rig: Rig;
    readonly gate: BindingSafetyGate;
  }

  function createGatedRig(overrides: Partial<AssetLaneConfig> = {}): GatedRig {
    const made: BindingSafetyGate[] = [];
    const rig = createRig(overrides, {
      safety: (folder, store) => {
        const gate = BindingSafetyGate.load({
          store: store.safetyFor(WS),
          folder,
          identity: {
            serverUrl: 'https://cloud.test/projects/p1',
            workspaceId: WS,
            principalId: null,
          },
          logger: SILENT,
        });
        gate.finishChecking();
        made.push(gate);
        return gate;
      },
    });
    const gate = made[0];
    if (gate === undefined) throw new Error('the rig built no gate');
    gate.onChange((status, previous) => {
      const before = new Set(previous.holds.map((hold) => hold.kind));
      if (status.holds.some((hold) => !before.has(hold.kind))) rig.lane.cancelForHold();
    });
    return { rig, gate };
  }

  function raiseOnAdmit(gate: BindingSafetyGate, effect: SafetyEffectKind): () => boolean {
    const admit = gate.admit.bind(gate);
    let armed = true;
    gate.admit = (kind, scope, options) => {
      const admission = admit(kind, scope, options);
      if (armed && kind === effect && admission.kind === 'permit') {
        armed = false;
        queueMicrotask(() => gate.raise(HOLD.kind, HOLD.detail));
      }
      return admission;
    };
    return () => !armed;
  }

  test.each(['open', 'held'] as const)(
    'a case-only cloud rename rechecks its local landing permit after probing the destination (%s)',
    async (mode) => {
      useFakeClock();
      const { rig, gate } = createGatedRig({
        fs: {
          ...defaultAssetLaneFs,
          async lstat(path) {
            const found = await defaultAssetLaneFs.lstat(path);
            if (found.kind === 'absent' && basename(path) === 'Photo.png')
              return defaultAssetLaneFs.lstat(join(rig.folder, 'photo.png'));
            return found;
          },
        },
      });
      const data = bytes(231, 90);
      const record = rig.seedSettled('photo.png', data);
      await rig.start();
      await rig.settle();
      const raised = mode === 'held' ? raiseOnAdmit(gate, 'local-landing') : () => false;
      rig.cloud.renameRecord(record.assetId, 'Photo.png');
      await rig.tick();
      await rig.drain();
      expect(rig.files()).toEqual(mode === 'held' ? ['photo.png'] : ['Photo.png']);
      expect(rig.custody.byAssetId(WS, record.assetId)?.relPath).toBe(
        mode === 'held' ? 'photo.png' : 'Photo.png',
      );
      if (mode === 'held') {
        expect(raised()).toBe(true);
        expect(gate.clear(HOLD.kind)).toBe(true);
        await rig.settle({ until: () => rig.files().includes('Photo.png') });
      }
      expect(rig.read('Photo.png')).toEqual(data);
    },
  );

  const callsOf = (rig: Rig, prefix: string): string[] =>
    rig.cloud.calls.filter((call) => call.startsWith(prefix));

  async function quietTicks(rig: Rig, rounds = 3): Promise<void> {
    for (let round = 0; round < rounds; round++) {
      await elapse(STABILITY_MS);
      await rig.tick();
      await rig.drain();
    }
  }

  test.each(['open', 'held'] as const)(
    'a destination occupied during completed-upload follow retains the correct durable association (%s)',
    async (mode) => {
      useFakeClock();
      let occupied = false;
      const unknown = bytes(203, 95);
      const { rig, gate } = createGatedRig({
        fs: {
          ...defaultAssetLaneFs,
          async lstat(absPath) {
            const probe = await defaultAssetLaneFs.lstat(absPath);
            if (
              !occupied &&
              basename(absPath) === 'reserved.png' &&
              rig.cloud.byPath('reserved.png') !== null &&
              rig.custody.uploads(WS).length === 0
            ) {
              writeFileSync(absPath, unknown);
              occupied = true;
              if (mode === 'held') gate.raise(HOLD.kind, HOLD.detail);
              return defaultAssetLaneFs.lstat(absPath);
            }
            return probe;
          },
        },
      });
      const original = bytes(204, 90);
      rig.cloud.nameAs('image.png', 'reserved.png');
      rig.write('image.png', original);
      const key = 'legacy-reserved-upload';
      const created = await rig.cloud.createUpload({
        name: 'image.png',
        size: original.byteLength,
        contentType: 'image/png',
        sha256: sha256Bytes(original),
        idempotencyKey: key,
        target: { kind: 'mint', folder: '' },
      });
      if (created.kind !== 'created') throw new Error('the legacy upload was not created');
      expect(created.path).toBe('reserved.png');
      rig.custody.openUpload(WS, {
        relPath: rel('image.png'),
        cloudName: rel('image.png'),
        intent: { kind: 'mint', supersedes: null },
        idempotencyKey: key,
        sha256: sha256Bytes(original),
        hints: rig.hintsOf('image.png'),
        createdMs: Date.now(),
      });
      rig.custody.uploadCreated(WS, pathFold('image.png'), key, created.plan, created.path);
      await rig.start();
      await rig.settle({ until: () => occupied });
      await rig.drain();
      const record = rig.cloud.byPath('reserved.png');
      if (record === null) throw new Error('the first upload did not commit');
      expect(record.sha256).toBe(sha256Bytes(original));
      expect(rig.custody.byAssetId(WS, record.assetId)).toMatchObject({
        relPath: mode === 'held' ? 'image.png' : 'reserved.png',
        hints: null,
      });
      expect(rig.read('image.png')).toEqual(original);
      expect(rig.read('reserved.png')).toEqual(unknown);
      if (mode === 'held') {
        await quietTicks(rig);
        expect(callsOf(rig, 'create ')).toHaveLength(1);
        expect(rig.custody.byAssetId(WS, record.assetId)?.relPath).toBe('image.png');
      }
    },
  );

  test.each(['open', 'raised after admission'] as const)(
    'a completion whose hold lands after admission but before the request publishes nothing until the hold clears (%s)',
    async (mode) => {
      const { rig, gate } = createGatedRig();
      const data = bytes(201, 900);
      const raised = mode === 'open' ? () => false : raiseOnAdmit(gate, 'asset-publication');
      rig.write('photo.png', data);

      await rig.start();
      await rig.settle({ until: () => raised() || rig.cloud.byPath('photo.png') !== null });
      await rig.drain();

      if (mode === 'open') {
        expect(callsOf(rig, 'complete ')).toHaveLength(1);
        expect(hex(rig.cloud.byPath('photo.png')?.bytes ?? new Uint8Array())).toBe(hex(data));
        return;
      }
      expect(gate.holds()).toEqual(['branch-mismatch']);
      expect(callsOf(rig, 'create ')).toHaveLength(1);
      expect(callsOf(rig, 'part ')).toHaveLength(1);
      expect(callsOf(rig, 'complete ')).toEqual([]);
      expect(rig.cloud.byPath('photo.png')).toBeNull();
      expect(rig.custody.uploads(WS)).toHaveLength(1);

      await quietTicks(rig);
      expect(callsOf(rig, 'complete ')).toEqual([]);

      expect(gate.clear('branch-mismatch')).toBe(true);
      await rig.settle({ until: () => rig.cloud.byPath('photo.png') !== null });
      expect(callsOf(rig, 'complete ')).toHaveLength(1);
      expect(hex(rig.cloud.byPath('photo.png')?.bytes ?? new Uint8Array())).toBe(hex(data));
      expect(rig.custody.uploads(WS)).toEqual([]);
    },
  );

  test.each(['open', 'held'] as const)(
    'a kick after the absence window deletes no cloud asset while a hold stands (%s)',
    async (mode) => {
      const { rig, gate } = createGatedRig();
      const record = rig.seedSettled('photo.png', bytes(202, 700));
      await rig.start();
      await rig.settle();

      rmSync(join(rig.folder, 'photo.png'));
      rig.lane.touch([rel('photo.png')]);
      await elapse(STABILITY_MS);
      await rig.tick();
      await rig.drain();
      expect(rig.cloud.deletes).toEqual([]);

      if (mode === 'held') gate.raise(HOLD.kind, HOLD.detail);
      for (let kick = 0; kick < 2; kick++) {
        await elapse(PAIR_WINDOW_MS + STABILITY_MS);
        rig.lane.reconnected();
        rig.lane.touch([rel('photo.png')]);
        await rig.tick();
        await rig.drain();
      }
      await quietTicks(rig);

      if (mode === 'open') {
        expect(rig.cloud.deletes).toEqual(['photo.png']);
        expect(rig.cloud.byPath('photo.png')).toBeNull();
        return;
      }
      expect(gate.holds()).toEqual(['branch-mismatch']);
      expect(rig.cloud.deletes).toEqual([]);
      expect(rig.cloud.byPath('photo.png')?.assetId).toBe(record.assetId);
      expect(rig.custody.settlements(WS).map((settled) => settled.assetId)).toEqual([
        record.assetId,
      ]);
    },
  );

  test.each(['intact', 'cancelled', 'answered anyway'] as const)(
    'a download in flight when the root disappears neither recreates the root nor lands a file (%s)',
    async (mode) => {
      const { rig, gate } = createGatedRig();
      const data = bytes(203, 800);
      rig.cloud.seed('photo.png', data);
      const moved = `${rig.folder}-moved`;
      onTestFinished(() => rmSync(moved, { recursive: true, force: true }));
      const release = Promise.withResolvers<void>();
      let held = false;
      let aborted = false;
      rig.cloud.fetchGate = async (record, signal) => {
        held = true;
        await new Promise<void>((resolve, reject) => {
          if (mode === 'cancelled')
            signal?.addEventListener(
              'abort',
              () => {
                aborted = true;
                reject(signal.reason);
              },
              { once: true },
            );
          void release.promise.then(() => resolve());
        });
        const stored = rig.cloud.byPath(record.path);
        if (stored === null) throw new Error('the seeded record vanished');
        return { kind: 'serve', bytes: stored.bytes, etag: stored.etag };
      };

      await rig.start();
      await yieldUntil(() => held, 'the download never started');
      if (mode !== 'intact') {
        renameSync(rig.folder, moved);
        expect(gate.checkRoot()).toBe('held');
      }
      release.resolve();
      await rig.drainTransfers();

      if (mode === 'intact') {
        expect(hex(rig.read('photo.png'))).toBe(hex(data));
        return;
      }
      expect(gate.holds()).toEqual(['root-missing']);
      expect(aborted).toBe(mode === 'cancelled');
      expect(existsSync(rig.folder)).toBe(false);
      expect(readdirSync(moved)).toEqual([]);
      expect(rig.custody.settlements(WS)).toEqual([]);
    },
  );

  test.each(['open', 'held before landing'] as const)(
    'a fetched asset whose hold lands after its staging copy is written lands nothing (%s)',
    async (mode) => {
      const { rig, gate } = createGatedRig();
      const data = bytes(204, 600);
      rig.cloud.seed('photo.png', data);
      let staged = false;
      let raised = false;
      rig.tap.onHit = (op) => {
        if (op === 'createChunks') staged = true;
        else if (op === 'lstat' && staged && mode !== 'open' && !raised) {
          raised = true;
          gate.raise(HOLD.kind, HOLD.detail);
        }
      };

      await rig.start();
      await rig.drainTransfers();

      expect(staged).toBe(true);
      if (mode === 'open') {
        expect(hex(rig.read('photo.png'))).toBe(hex(data));
        return;
      }
      expect(rig.files()).toEqual([]);
      expect(rig.custody.settlements(WS)).toEqual([]);

      expect(gate.clear(HOLD.kind)).toBe(true);
      await rig.settle({ until: () => existsSync(join(rig.folder, 'photo.png')) });
      expect(hex(rig.read('photo.png'))).toBe(hex(data));
    },
  );

  test.each(['new', 'replacement'] as const)(
    'a hold arriving while staging identity is read prevents a %s download from landing',
    async (kind) => {
      const before = bytes(218, 500);
      const downloaded = bytes(219, 600);
      let gateAtRead: BindingSafetyGate | undefined;
      let raised = false;
      const { rig, gate } = createGatedRig({
        fs: {
          ...defaultAssetLaneFs,
          async lstat(abs) {
            const probe = await defaultAssetLaneFs.lstat(abs);
            if (probe.kind === 'file' && !raised && basename(abs).includes('.tmp.')) {
              raised = true;
              gateAtRead?.raise(HOLD.kind, HOLD.detail);
            }
            return probe;
          },
        },
      });
      gateAtRead = gate;
      if (kind === 'replacement') {
        const record = rig.seedSettled('photo.png', before);
        rig.cloud.overwrite(record.assetId, downloaded);
      } else rig.cloud.seed('photo.png', downloaded);
      const settlements = rig.custody.settlements(WS);

      await rig.start();
      await rig.drainTransfers();

      expect(raised).toBe(true);
      expect(gate.holds()).toEqual(['branch-mismatch']);
      expect(rig.files()).toEqual(kind === 'replacement' ? ['photo.png'] : []);
      if (kind === 'replacement') expect(hex(rig.read('photo.png'))).toBe(hex(before));
      expect(rig.custody.settlements(WS).filter((row) => row.hints !== null)).toEqual(settlements);

      expect(gate.clear(HOLD.kind)).toBe(true);
      await rig.settle({
        until: () =>
          existsSync(join(rig.folder, 'photo.png')) &&
          hex(rig.read('photo.png')) === hex(downloaded),
      });
      expect(hex(rig.read('photo.png'))).toBe(hex(downloaded));
    },
  );

  test.each(['open', 'raised after admission'] as const)(
    'a cloud rename and a cloud delete followed locally leave the files alone once a hold lands before the move (%s)',
    async (mode) => {
      const { rig, gate } = createGatedRig();
      const kept = rig.seedSettled('kept.png', bytes(205, 300));
      const gone = rig.seedSettled('gone.png', bytes(206, 300));
      await rig.start();
      await rig.settle();

      rig.cloud.renameRecord(kept.assetId, 'renamed.png');
      rig.cloud.remove(gone.assetId);
      if (mode !== 'open') raiseOnAdmit(gate, 'local-landing');
      await rig.tick();
      await rig.drain();
      await quietTicks(rig);

      if (mode === 'open') {
        expect(rig.files()).toEqual(['renamed.png']);
        return;
      }
      expect(gate.holds()).toEqual(['branch-mismatch']);
      expect(rig.files()).toEqual(['gone.png', 'kept.png']);
      expect(
        rig.custody
          .settlements(WS)
          .map((settled) => settled.relPath)
          .sort(),
      ).toEqual(['gone.png', 'kept.png']);
    },
  );

  test('an owed upload end and a pending link fix wait out a hold at the first tick and replay once it clears', async () => {
    const { rig, gate } = createGatedRig({ principal: () => 'u1' });
    rig.write('shot.png', bytes(207, 90));
    rig.custody.recordOwedEnd(WS, {
      uploadId: 'upload-owed',
      owner: 'u1',
      mode: 'discard',
      recordedMs: 1,
    });
    rig.custody.recordLink(WS, {
      relPath: rel('shot.png'),
      documentPath: 'notes.md',
      createdMs: 1,
      sha256: sha256Bytes(bytes(207, 90)),
    });
    rig.custody.planLinkFix(WS, pathFold('shot.png'), 'notes.md', {
      to: rel('shot-1.png'),
      trigger: 'naming',
    });
    rig.cloud.pages.set('notes.md', ['shot.png']);
    gate.raise(HOLD.kind, HOLD.detail);

    rig.lane.reconnected();
    await rig.start();
    await rig.drain();
    await quietTicks(rig);
    expect(callsOf(rig, 'end ')).toEqual([]);
    expect(rig.cloud.linkRewrites).toEqual([]);
    expect(rig.custody.owedEnds(WS, 'u1')).toHaveLength(1);

    expect(gate.clear(HOLD.kind)).toBe(true);
    rig.lane.reconnected();
    await rig.tick();
    await rig.drain();
    await yieldUntil(() => rig.cloud.linkRewrites.length > 0, 'the link fix never replayed');
    expect(callsOf(rig, 'end ')).toEqual(['end upload-owed']);
    expect(rig.custody.owedEnds(WS, 'u1')).toEqual([]);
    expect(rig.cloud.linkRewrites).toEqual([
      { from: 'shot.png', to: 'shot-1.png', documentPaths: ['notes.md'] },
    ]);
  });

  test('an upload left open by an earlier lane resumes at the first tick only after the hold clears', async () => {
    const PART = 32;
    const limits: UploadLimits = {
      maxSize: 1024 * 1024,
      singlePartMaxSize: 64,
      partSize: PART,
      maxConcurrentParts: 2,
    };
    const { rig, gate } = createGatedRig({ limits });
    rig.cloud.limits = limits;
    const BIG = bytes(208, 100);
    rig.write('big.bin', BIG);
    let blocked = 0;
    rig.cloud.partGate = (partNumber, signal) =>
      partNumber === 2
        ? new Promise<void>((_resolve, reject) => {
            blocked++;
            if (signal?.aborted) reject(signal.reason);
            signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
          })
        : Promise.resolve();
    await rig.start();
    for (
      let round = 0;
      round < 200 && !(blocked > 0 && rig.cloud.calls.includes('part upload-1 4'));
      round++
    ) {
      await rig.tick();
      await elapse(STABILITY_MS);
    }
    expect(blocked).toBeGreaterThan(0);
    await rig.lane.stop();
    rig.cloud.partGate = null;
    gate.raise(HOLD.kind, HOLD.detail);
    const beforeRestart = rig.cloud.calls.length;

    rig.lane = rig.newLane();
    await rig.start();
    await rig.drain();
    await quietTicks(rig);
    expect(rig.cloud.calls.slice(beforeRestart)).toEqual([]);

    expect(gate.clear(HOLD.kind)).toBe(true);
    await rig.settle({ until: () => rig.cloud.byPath('big.bin') !== null });
    expect(rig.cloud.calls.slice(beforeRestart)).toEqual([
      'status upload-1',
      'part upload-1 2',
      'complete upload-1',
    ]);
    expect(hex(rig.cloud.byPath('big.bin')?.bytes ?? new Uint8Array())).toBe(hex(BIG));
  });

  test('a part upload in flight when a hold lands is cancelled rather than flushed, and the upload resumes after the hold clears', async () => {
    const PART = 32;
    const limits: UploadLimits = {
      maxSize: 1024 * 1024,
      singlePartMaxSize: 64,
      partSize: PART,
      maxConcurrentParts: 2,
    };
    const { rig, gate } = createGatedRig({ limits });
    rig.cloud.limits = limits;
    const BIG = bytes(209, 100);
    rig.write('big.bin', BIG);
    let aborted = 0;
    rig.cloud.partGate = (partNumber, signal) =>
      partNumber === 2
        ? new Promise<void>((_resolve, reject) => {
            signal?.addEventListener(
              'abort',
              () => {
                aborted++;
                reject(signal.reason);
              },
              { once: true },
            );
            queueMicrotask(() => gate.raise(HOLD.kind, HOLD.detail));
          })
        : Promise.resolve();

    await rig.start();
    await rig.settle({ until: () => aborted > 0 });
    await rig.drain();
    await quietTicks(rig);
    expect(gate.holds()).toEqual(['branch-mismatch']);
    expect(callsOf(rig, 'complete ')).toEqual([]);
    expect(rig.cloud.byPath('big.bin')).toBeNull();

    rig.cloud.partGate = null;
    expect(gate.clear(HOLD.kind)).toBe(true);
    await rig.settle({ until: () => rig.cloud.byPath('big.bin') !== null });
    expect(callsOf(rig, 'complete ')).toHaveLength(1);
    expect(hex(rig.cloud.byPath('big.bin')?.bytes ?? new Uint8Array())).toBe(hex(BIG));
  });

  async function ownTimerRounds(rig: Rig, rounds: number, done: () => boolean): Promise<void> {
    for (let round = 0; round < rounds && !done(); round++) {
      await elapse(STABILITY_MS);
      await rig.drain();
    }
  }

  test.each(['ready', 'settling'] as const)(
    'a stability timer armed before the binding starts settling uploads nothing while it settles, then uploads the bytes on disk once settled (%s)',
    async (mode) => {
      const { rig, gate } = createGatedRig();
      await rig.start();
      await rig.settle();
      const first = bytes(210, 700);
      rig.write('photo.png', first);
      rig.lane.touch([rel('photo.png')]);
      if (mode === 'settling') expect(gate.enterSettling()).toBe(true);

      await ownTimerRounds(rig, 12, () => callsOf(rig, 'create ').length > 0);

      if (mode === 'ready') {
        expect(callsOf(rig, 'create ')).toHaveLength(1);
        await rig.settle({ until: () => rig.cloud.byPath('photo.png') !== null });
        expect(hex(rig.cloud.byPath('photo.png')?.bytes ?? new Uint8Array())).toBe(hex(first));
        return;
      }
      expect(gate.phase).toBe('settling');
      expect(callsOf(rig, 'create ')).toEqual([]);
      expect(rig.custody.uploads(WS)).toEqual([]);

      const second = bytes(211, 760);
      rig.write('photo.png', second);
      expect(gate.finishSettling()).toBe(true);
      rig.lane.resume();
      await ownTimerRounds(rig, 40, () => rig.cloud.byPath('photo.png') !== null);

      expect(callsOf(rig, 'create ')).toHaveLength(1);
      expect(hex(rig.cloud.byPath('photo.png')?.bytes ?? new Uint8Array())).toBe(hex(second));
    },
  );

  test.each(['ready', 'settling'] as const)(
    'a multipart upload launched before the binding starts settling publishes nothing until it settles (%s)',
    async (mode) => {
      const PART = 32;
      const limits: UploadLimits = {
        maxSize: 1024 * 1024,
        singlePartMaxSize: 64,
        partSize: PART,
        maxConcurrentParts: 1,
      };
      const { rig, gate } = createGatedRig({ limits });
      rig.cloud.limits = limits;
      const BIG = bytes(212, 100);
      rig.write('big.bin', BIG);
      let entered = false;
      rig.cloud.partGate = async (partNumber) => {
        if (partNumber === 2 && mode === 'settling' && !entered) entered = gate.enterSettling();
      };

      await rig.start();
      await rig.settle({ until: () => entered || rig.cloud.byPath('big.bin') !== null });
      await rig.drain();
      await ownTimerRounds(rig, 12, () => callsOf(rig, 'complete ').length > 0);

      if (mode === 'ready') {
        expect(callsOf(rig, 'complete ')).toHaveLength(1);
        expect(hex(rig.cloud.byPath('big.bin')?.bytes ?? new Uint8Array())).toBe(hex(BIG));
        return;
      }
      expect(gate.phase).toBe('settling');
      expect(callsOf(rig, 'complete ')).toEqual([]);
      expect(rig.cloud.byPath('big.bin')).toBeNull();

      expect(gate.finishSettling()).toBe(true);
      rig.lane.resume();
      await ownTimerRounds(rig, 40, () => rig.cloud.byPath('big.bin') !== null);
      expect(callsOf(rig, 'complete ')).toHaveLength(1);
      expect(hex(rig.cloud.byPath('big.bin')?.bytes ?? new Uint8Array())).toBe(hex(BIG));
    },
  );
});

describe('AssetLane names that differ from a stored name only by Unicode form', () => {
  const NFC = 'café.png'.normalize('NFC');
  const NFD = 'café.png'.normalize('NFD');
  const FORM_KEEPING_BACKING = 'nfd-twin.bin';

  function formKeepingRig(): Rig {
    let folder = '';
    const real = (absPath: string): string =>
      absPath === join(folder, NFD) ? join(folder, FORM_KEEPING_BACKING) : absPath;
    const rig = createRig({
      fs: {
        ...defaultAssetLaneFs,
        lstat: (absPath) => defaultAssetLaneFs.lstat(real(absPath)),
        readRange: (absPath, start, length) =>
          defaultAssetLaneFs.readRange(real(absPath), start, length),
        rename: (from, to) => defaultAssetLaneFs.rename(real(from), real(to)),
        unlink: (path) => defaultAssetLaneFs.unlink(real(path)),
        async entries(absDir) {
          const names = await defaultAssetLaneFs.entries(absDir);
          if (names === null || absDir !== folder) return names;
          return names.map((name) => (name === FORM_KEEPING_BACKING ? NFD : name));
        },
      },
    });
    folder = rig.folder;
    return rig;
  }

  test('a second file whose name is the stored name in another Unicode form is listed as a name clash naming the stored file, uploads nothing and leaves both files alone', async () => {
    const rig = formKeepingRig();
    const { folder } = rig;
    const theirs = bytes(81, 2_000);
    const mine = bytes(82, 2_100);
    const record = rig.seedSettled(NFC, theirs);
    await rig.start();
    await rig.settle();
    expect(rig.surface.projected ?? []).toEqual([]);

    writeFileSync(join(folder, FORM_KEEPING_BACKING), mine);
    rig.lane.touch([rel(NFD)]);
    await rig.settle();

    expect(rig.surface.projected).toEqual([[`asset:${record.assetId}`, 'name-clash', NFD]]);
    expect(rig.cloud.uploads).toEqual([]);
    expect(rig.cloud.renames).toEqual([]);
    expect(rig.custody.holds(WS)).toEqual([]);
    expect(rig.read(NFC)).toEqual(theirs);
    expect(new Uint8Array(readFileSync(join(folder, FORM_KEEPING_BACKING)))).toEqual(mine);
    expect(rig.custody.settlements(WS).map((s) => s.relPath)).toEqual([NFC]);

    rmSync(join(folder, FORM_KEEPING_BACKING));
    rig.lane.touch([], [rel(NFD)]);
    rig.lane.touch([rel(NFC)]);
    await rig.settle();
    expect(rig.surface.projected).toEqual([]);
  });

  test('a restart finds a Unicode-form twin from the walk alone', async () => {
    const rig = formKeepingRig();
    const { folder } = rig;
    const record = rig.seedSettled(NFC, bytes(83, 1_500));
    writeFileSync(join(folder, FORM_KEEPING_BACKING), bytes(84, 1_600));
    rig.lane.observeWalk([rel(NFC), rel(NFD)]);
    await rig.tick();
    await rig.settle();

    expect(rig.surface.projected).toEqual([[`asset:${record.assetId}`, 'name-clash', NFD]]);
    expect(rig.cloud.uploads).toEqual([]);
  });
});

describe('AssetLane names a disk folds onto another stored file', () => {
  const STORED = 'strasse.png';
  const FOLDED = 'Straße.png';

  function foldingRig(): Rig {
    let folder = '';
    const real = (absPath: string): string =>
      absPath === join(folder, FOLDED) ? join(folder, STORED) : absPath;
    const rig = createRig({
      fs: {
        ...defaultAssetLaneFs,
        lstat: (absPath) => defaultAssetLaneFs.lstat(real(absPath)),
        readRange: (absPath, start, length) =>
          defaultAssetLaneFs.readRange(real(absPath), start, length),
        rename: (from, to) => defaultAssetLaneFs.rename(real(from), real(to)),
        link: (existingPath, newPath) => defaultAssetLaneFs.link(real(existingPath), real(newPath)),
        unlink: (path) => defaultAssetLaneFs.unlink(real(path)),
        reserve: (absPath) => defaultAssetLaneFs.reserve(real(absPath)),
        writeChunks: (absPath, chunks, mode, created) =>
          defaultAssetLaneFs.writeChunks(real(absPath), chunks, mode, created),
        async createChunks(absPath, chunks, mode, created) {
          if (defaultAssetLaneFs.createChunks === undefined) throw new Error('no chunk creator');
          return defaultAssetLaneFs.createChunks(real(absPath), chunks, mode, created);
        },
        chmod: (absPath, mode) => defaultAssetLaneFs.chmod(real(absPath), mode),
      },
    });
    folder = rig.folder;
    return rig;
  }

  test.each([
    { bytesOfIncoming: 'other bytes', incoming: bytes(92, 2_100) },
    { bytesOfIncoming: 'the same bytes', incoming: bytes(91, 2_000) },
  ])(
    'an incoming record with $bytesOfIncoming whose name the disk resolves to another stored file is held as a name clash naming that file, with no upload and no conflict copy',
    async ({ incoming }) => {
      const rig = foldingRig();
      const stored = bytes(91, 2_000);
      rig.seedSettled(STORED, stored);
      const record = rig.cloud.seed(FOLDED, incoming);
      await rig.start();
      await rig.settle();

      expect(rig.surface.projected).toEqual([[`asset:${record.assetId}`, 'name-clash', FOLDED]]);
      expect(rig.custody.holds(WS)).toEqual([
        expect.objectContaining({
          reason: 'name-clash',
          fingerprint: { kind: 'clash', path: FOLDED, clashesWith: STORED },
        }),
      ]);
      expect(rig.cloud.uploads).toEqual([]);
      expect(rig.files()).toEqual([STORED]);
      expect(rig.read(STORED)).toEqual(stored);
      expect(rig.custody.settlements(WS).map((settlement) => settlement.relPath)).toEqual([STORED]);
    },
  );
});

describe('AssetLane two listed names on one file', () => {
  test('two hard-linked names that the folder lists both stay settled as two files and nothing is held', async () => {
    const rig = createRig();
    const data = bytes(95, 2_000);
    rig.seedSettled('a.png', data);
    linkSync(join(rig.folder, 'a.png'), join(rig.folder, 'b.png'));
    rig.cloud.seed('b.png', data);
    await rig.start();
    await rig.settle();
    await rig.tick();
    await rig.settle();

    expect(
      rig.custody
        .settlements(WS)
        .map((settlement) => settlement.relPath)
        .sort(),
    ).toEqual(['a.png', 'b.png']);
    expect(
      new Set(rig.custody.settlements(WS).map((settlement) => settlement.hints?.ino)).size,
    ).toBe(1);
    expect(rig.custody.holds(WS)).toEqual([]);
    expect(rig.surface.projected ?? []).toEqual([]);
    expect(rig.cloud.uploads).toEqual([]);
    expect(rig.files()).toEqual(['a.png', 'b.png']);
  });
});

describe('AssetLane upload requests in flight without a width override', () => {
  test('keeps exactly six uploads open at once while more wait, then lands every file once they answer', async () => {
    useFakeClock();
    spanExporter.reset();
    const rig = createRig();
    const names = Array.from({ length: 8 }, (_, i) => `photo-${i}.png`);
    const contents = names.map((_, i) => bytes(140 + i, 40 + i));
    for (const [i, name] of names.entries()) rig.write(name, contents[i] as Uint8Array);
    const { promise: held, resolve: release } = Promise.withResolvers<void>();
    let open = 0;
    let peak = 0;
    rig.cloud.createGate = async () => {
      open++;
      peak = Math.max(peak, open);
      await held;
      open--;
    };

    try {
      await rig.start();
      await elapse(STABILITY_MS);
      await rig.tick();
      await yieldUntil(
        () => cappedMints() > 0,
        'the lane never turned an upload away for want of a free slot',
      );
      await yieldUntil(
        () => open === rig.lane.inFlight,
        'an upload the lane started never reached the cloud',
      );
      expect({ open, peak }).toEqual({ open: 6, peak: 6 });
    } finally {
      release();
    }
    await rig.settle({ until: () => rig.custody.settlements(WS).length === names.length });

    expect(peak).toBe(6);
    expect(
      rig.cloud.uploads
        .filter((u) => u.outcome === 'stored')
        .map((u) => [u.name, hex(u.bytes)])
        .sort(),
    ).toEqual(names.map((name, i) => [name, hex(contents[i] as Uint8Array)]).sort());
  });
});

describe('AssetLane first sync of a folder that waits on upload slots', () => {
  async function firstSync(count: number): Promise<{ lstats: number; uploads: number }> {
    const rig = createRig();
    for (let i = 0; i < count; i++) {
      mkdirSync(join(rig.folder, `m${i % 4}`), { recursive: true });
      rig.write(`m${i % 4}/f${i}.bin`, bytes(i + 1, 64));
    }
    await rig.start();
    await rig.settle({
      until: () => rig.custody.settlements(WS).length === count,
      rounds: 40 * count,
    });
    return { lstats: rig.tap.count('lstat'), uploads: rig.cloud.uploads.length };
  }

  test('each waiting file is looked at a bounded number of times however many files wait behind it', async () => {
    useFakeClock();
    const small = await firstSync(30);
    const large = await firstSync(120);

    expect([small.uploads, large.uploads]).toEqual([30, 120]);
    expect(large.lstats / 120).toBeLessThan((small.lstats / 30) * 1.5);
  });
});

describe('PRD-10181 file IDs above 2^53', () => {
  const ntfsFileId = (sequence: bigint, record: bigint): bigint => (sequence << 48n) | record;
  const ROUNDS_WITH_A = ntfsFileId(86n, 629_005n);
  const ROUNDS_WITH_B = ntfsFileId(86n, 629_004n);
  const ALL_64_BITS = ntfsFileId(65_535n, 629_004n);
  const MTIME = new Date('2026-10-01T12:00:00.123Z');

  afterEach(() => {
    reportedFileIds.clear();
  });

  function placeWithFileId(rig: Rig, relPath: string, data: Uint8Array, id: bigint): FileId {
    const path = join(rig.folder, relPath);
    writeFileSync(path, data);
    utimesSync(path, MTIME, MTIME);
    reportedFileIds.set(lstatSync(path, { bigint: true }).ino, id);
    return `${BigInt.asIntN(64, id)}`;
  }

  test('the fixture file IDs are distinct, above 2^53, and two of them round to the same number', () => {
    expect(ROUNDS_WITH_A).not.toBe(ROUNDS_WITH_B);
    expect(ROUNDS_WITH_B).toBeGreaterThan(2n ** 53n);
    expect(Number(ROUNDS_WITH_A)).toBe(Number(ROUNDS_WITH_B));
    expect(ALL_64_BITS).toBeGreaterThanOrEqual(2n ** 63n);
  });

  test.each([
    ['is above 2^53', ROUNDS_WITH_A],
    ['has its top bit set', ALL_64_BITS],
  ])(
    'an image whose file ID %s uploads once, reads back from custody exactly and is renamed in the cloud when renamed on disk',
    async (_, id) => {
      const rig = createRig();
      const exact = placeWithFileId(rig, 'photo.png', bytes(221, 80), id);
      rig.lane.touch([rel('photo.png')]);
      await rig.settle();

      expect(rig.cloud.uploads.map((upload) => [upload.name, upload.outcome])).toEqual([
        ['photo.png', 'stored'],
      ]);
      const [settled] = rig.custody.settlements(WS);
      expect(settled).toMatchObject({ relPath: 'photo.png', hints: { ino: exact } });
      const reopened = CustodyStore.open(rig.custodyPath, { logger: SILENT });
      try {
        expect(reopened.assets.byInode(WS, exact).map((row) => row.assetId)).toEqual([
          settled?.assetId,
        ]);
      } finally {
        reopened.close();
      }

      renameSync(join(rig.folder, 'photo.png'), join(rig.folder, 'renamed.png'));
      rig.lane.touch([rel('photo.png'), rel('renamed.png')]);
      await rig.settle();

      expect(rig.cloud.renames).toEqual([{ from: 'photo.png', to: 'renamed.png' }]);
      expect(rig.cloud.uploads).toHaveLength(1);
      expect(
        rig.custody.settlements(WS).map((row) => [row.assetId, row.relPath, row.hints?.ino]),
      ).toEqual([[settled?.assetId, 'renamed.png', exact]]);
    },
  );

  test('an image of the same size and modified time that replaces a removed one uploads as its own when their file IDs round to the same number', async () => {
    const rig = createRig();
    const first = bytes(231, 80);
    const second = bytes(232, 80);
    placeWithFileId(rig, 'a.png', first, ROUNDS_WITH_B);
    rig.lane.touch([rel('a.png')]);
    await rig.settle();
    const original = rig.custody.byFold(WS, pathFold('a.png'));
    expect(original).not.toBeNull();

    rmSync(join(rig.folder, 'a.png'));
    const replacement = placeWithFileId(rig, 'b.png', second, ROUNDS_WITH_A);
    rig.lane.touch([rel('a.png'), rel('b.png')]);
    await rig.settle();

    expect(rig.cloud.renames).toEqual([]);
    expect(rig.cloud.uploads.map((upload) => [upload.name, hex(upload.bytes)])).toEqual([
      ['a.png', hex(first)],
      ['b.png', hex(second)],
    ]);
    const settled = rig.custody.byFold(WS, pathFold('b.png'));
    expect(settled?.assetId).not.toBe(original?.assetId);
    expect(settled?.hints?.ino).toBe(replacement);
  });
});

describe('AssetLane upload groups', () => {
  function groupingRig(hold?: Promise<void>): { rig: Rig; groups: string[][] } {
    const groups: string[][] = [];
    const rig = createRig({
      publishGroup: async (members) => {
        groups.push(members.map((member) => member.input.name).sort());
        if (groups.length === 1 && hold !== undefined) await hold;
        for (const { input, options, resolve } of members)
          resolve(http.createUpload(input, options));
      },
    });
    const http = tappedHttp(rig.cloud, rig.tap);
    return { rig, groups };
  }

  test('automatic uploads share one publication only while their combined size fits one part hold on the slowest supported link', async () => {
    useFakeClock();
    const { rig, groups } = groupingRig();
    const names = ['a.bin', 'b.bin', 'c.bin'];
    for (const [i, name] of names.entries()) rig.write(name, bytes(150 + i, 40_000));

    await rig.start();
    await rig.settle({ until: () => rig.custody.settlements(WS).length === names.length });

    expect(groups.map((group) => group.length)).toEqual([2, 1]);
    expect(groups.flat().sort()).toEqual(names);
  });

  test('a handed-over file reports uploading while its first publication is pending', async () => {
    useFakeClock();
    const { promise: held, resolve: release } = Promise.withResolvers<void>();
    const { rig, groups } = groupingRig(held);
    const name = 'drop.png';
    const data = bytes(164, 2_000);

    try {
      await rig.start();
      rig.write(name, data);
      rig.lane.uploadNow({
        relPath: rel(name),
        sha256: sha256Bytes(data),
        hints: rig.hintsOf(name),
      });
      await elapse(0);
      await yieldUntil(
        () => groups.some((group) => group.includes(name)),
        'publication never started',
      );

      expect(rig.events).toContainEqual({
        kind: 'upload-status',
        relPath: name,
        status: { kind: 'uploading' },
      });
    } finally {
      release();
    }
  });

  test('a handed-over file is published apart from automatic uploads that were waiting beside it', async () => {
    useFakeClock();
    spanExporter.reset();
    const { promise: held, resolve: release } = Promise.withResolvers<void>();
    onTestFinished(() => release());
    const { rig, groups } = groupingRig(held);
    rig.write('first.bin', bytes(160, 2_000));
    await rig.start();
    await elapse(STABILITY_MS);
    await rig.tick();
    await yieldUntil(() => groups.length === 1, 'the first upload was never published');

    rig.write('a.bin', bytes(161, 2_000));
    rig.write('b.bin', bytes(162, 2_000));
    rig.lane.touch([rel('a.bin'), rel('b.bin')]);
    const waiting = (): string[] =>
      rig.custody
        .uploads(WS)
        .map((row) => row.relPath)
        .sort();
    for (let round = 0; round < 8 && waiting().length < 3; round++) {
      await elapse(STABILITY_MS);
      await rig.tick();
    }
    expect(waiting()).toEqual(['a.bin', 'b.bin', 'first.bin']);
    expect(cappedMints()).toBe(2);
    rig.write('drop.png', bytes(163, 2_000));
    rig.handOverPending = true;
    rig.lane.uploadNow({
      relPath: rel('drop.png'),
      sha256: sha256Bytes(rig.read('drop.png')),
      hints: rig.hintsOf('drop.png'),
    });
    await elapse(0);
    release();
    await rig.settle({ until: () => rig.custody.settlements(WS).length === 4 });

    expect(groups).toEqual([['first.bin'], ['drop.png'], ['a.bin', 'b.bin']]);
  });
});

describe('AssetLane settlement of a recovered automatic folder sync upload', () => {
  const APPLIED_ASSET = '33333333-3333-4333-8333-333333333333' as AssetId;

  function recoveryHost(rig: Rig): LocalPhaseHost {
    const unexpected = (name: string) => () => {
      throw new Error(`${name} is not part of an attachment's local settlement`);
    };
    return {
      custody: rig.store,
      workspaceId: WS,
      boundFolder: rig.folder,
      assertAdmitted: () => undefined,
      logger: SILENT,
      nextSeq: unexpected('nextSeq'),
      noteAssetCloudChange: (assetId) => rig.lane.noteCloudChange(assetId),
      settleRecoveredAsset: (upload, applied) => rig.lane.settleRecovered(upload, applied),
      dropBinding: unexpected('dropBinding'),
      clearStuck: unexpected('clearStuck'),
      relocateStuck: unexpected('relocateStuck'),
      documentKey: unexpected('documentKey'),
      settleCreatedPage: unexpected('settleCreatedPage'),
      settleDiskLink: unexpected('settleDiskLink'),
    };
  }

  function recoverCreate(
    rig: Rig,
    localPath: string,
    appliedPath: string,
    data: Uint8Array,
    landedPath = appliedPath,
  ) {
    const sha256 = sha256Bytes(data);
    const builder = new ManifestBuilder(
      new SnapshotIndex([
        {
          index: 0,
          subject: { kind: 'path', path: appliedPath },
          kind: 'absent',
          path: appliedPath,
          parent: { kind: 'root' },
          pathVersion: `path-absent-${appliedPath}`,
        } as FolderSyncSnapshotEntry,
      ]),
    );
    const content = {
      digest: `sha256:${sha256}`,
      length: data.byteLength,
      contentType: 'image/png',
    };
    if (landedPath === appliedPath) builder.create('asset_create', appliedPath, content);
    else builder.createKeepingName(appliedPath, content);
    const [operation] = builder.operations();
    if (operation?.kind !== 'asset_create') throw new Error('the builder produced no create');
    return new CustodyLocalPhases(recoveryHost(rig)).settle({
      origin: 'automatic',
      operation,
      receipt: {
        item: { kind: 'asset', itemId: APPLIED_ASSET },
        result: { state: 'present', path: landedPath, version: 'v1' },
        produced: [],
        commitId: 'commit',
      },
      localPath,
      source: null,
      localSource: null,
      assetEtag: null,
      assetByteLength: null,
    });
  }

  function openMint(rig: Rig, relPath: string, cloudName: string, supersedes: AssetId | null) {
    rig.custody.openUpload(WS, {
      relPath: rel(relPath),
      cloudName: rel(cloudName),
      intent: { kind: 'mint', supersedes },
      idempotencyKey: `key-${relPath}`,
      sha256: sha256Bytes(rig.read(relPath)),
      hints: rig.hintsOf(relPath),
      createdMs: 1,
    });
  }

  test('a recovered mint of an edited, parked file ends at its original name, as when the answer arrives', async () => {
    const rig = createRig();
    const earlier = rig.seedSettled('pic.png', bytes(10, 64));
    const parked = parkingPath(rel('pic.png'), earlier.assetId);
    const edited = bytes(20, 80);
    rig.write(parked, edited);
    rmSync(join(rig.folder, 'pic.png'));
    openMint(rig, parked, 'pic.png', earlier.assetId);

    await expect(recoverCreate(rig, parked, 'pic.png', edited)).resolves.toBe('done');

    expect(rig.files()).toEqual(['pic.png']);
    expect(rig.read('pic.png')).toEqual(edited);
    expect(rig.custody.byAssetId(WS, APPLIED_ASSET)).toMatchObject({ relPath: 'pic.png' });
    expect(rig.custody.byAssetId(WS, earlier.assetId)).toBeNull();
    expect(rig.custody.uploads(WS)).toEqual([]);
  });

  test('a recovered drop a page links to leaves no unsettled link record, as when the answer arrives', async () => {
    const rig = createRig({ mode: 'upload-only' });
    const dropped = bytes(30, 72);
    rig.write('drop.png', dropped);
    openMint(rig, 'drop.png', 'drop.png', null);
    rig.custody.recordLink(WS, {
      relPath: rel('drop.png'),
      documentPath: 'notes',
      createdMs: 1,
      sha256: sha256Bytes(dropped),
      localHints: rig.hintsOf('drop.png'),
    });

    await expect(recoverCreate(rig, 'drop.png', 'drop.png', dropped)).resolves.toBe('done');

    expect(rig.custody.uploads(WS)).toEqual([]);
    expect(rig.custody.linksAt(WS, pathFold('drop.png'))).toEqual([]);
  });

  test('a recovered drop the cloud published under the next free name has its page pointed at that name, as when the answer arrives', async () => {
    useFakeClock();
    const rig = createRig({ mode: 'upload-only' });
    const dropped = bytes(31, 72);
    rig.write('drop.png', dropped);
    openMint(rig, 'drop.png', 'drop.png', null);
    rig.cloud.pages.set('notes', ['drop.png']);
    rig.custody.recordLink(WS, {
      relPath: rel('drop.png'),
      documentPath: 'notes',
      createdMs: 1,
      sha256: sha256Bytes(dropped),
      localHints: rig.hintsOf('drop.png'),
    });

    await expect(recoverCreate(rig, 'drop.png', 'drop.png', dropped, 'drop-1.png')).resolves.toBe(
      'done',
    );
    await rig.settle({ until: () => rig.cloud.linkRewrites.length > 0 });

    expect(rig.custody.uploads(WS)).toEqual([]);
    expect(rig.cloud.linkRewrites).toEqual([
      { from: 'drop.png', to: 'drop-1.png', documentPaths: ['notes'] },
    ]);
    expect(rig.cloud.pages.get('notes')).toEqual(['drop-1.png']);
  });
});
