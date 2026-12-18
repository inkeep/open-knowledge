import { createHash } from 'node:crypto';
import { type BigIntStats, constants, type Dirent } from 'node:fs';
import { link, lstat, open, readdir, rename, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { isReservedBrainStatePath } from '@inkeep/openknowledge-core';
import { cloudUploadContentType } from '@inkeep/openknowledge-core/asset-type';
import { boundedErrnoCode } from '@inkeep/openknowledge-core/server';
import {
  type ContentFilter,
  fileRefusal,
  getLogger,
  type LiveContentFilter,
  type RenamedAssetMapping,
  secretFileHeadAt,
  tracedCopyFile,
  tracedRename,
  tracedRm,
} from '@inkeep/openknowledge-server';
import type {
  ExecCatalogPlan,
  ExecCatalogRequest,
  ExecImportedAsset,
  WriterActor,
} from '@inkeep/openknowledge-server/storage-runtime';
import type { BrainStorageBundle } from '@inkeep/openknowledge-sqlite-storage/brain-storage';
import type { BrainTransaction } from '@inkeep/openknowledge-sqlite-storage/db/contract';
import { isRoutablePath, type StoredFileVerdict, storedFileVerdict } from './cloud-scan.ts';
import { documentPathOfFile, lexicalDocClass } from './document-class.ts';
import { GitTransitionDuringPass } from './git-fence.ts';
import { noMoves, type RewriteMovedReferences } from './moved-references.ts';
import { recordFoldersHolding } from './namespace-intake.ts';

type AssetScanFilter = Pick<
  ContentFilter,
  'isExcluded' | 'isPathIgnored' | 'isDirExcluded' | 'isSkillFolderFile'
> &
  Pick<LiveContentFilter, 'isSkillFolderFileAsync'>;

export type AssetLaneFilter = AssetScanFilter & {
  refresh?(): void;
  createWalkSnapshot?(): AssetScanFilter;
};

export type AssetReconcileScope = 'commits' | 'folder';

export interface LocalAssetLaneOptions {
  readonly bindingId: string;
  readonly root: string;
  readonly storage: Pick<BrainStorageBundle, 'transactCanonical' | 'docRegistry'>;
  readonly filter: AssetLaneFilter;
  readonly gitFence?: { assertUnchanged(): void };
  readonly requestPass?: () => void;
  readonly takeRemoved?: (entry: {
    readonly assetId: string;
    readonly relPath: string;
  }) => Promise<'taken' | 'left'>;
  readonly rewriteReferences?: RewriteMovedReferences;
  readonly writer?: WriterActor;
}

interface DiskAsset {
  readonly relPath: string;
  readonly inode: string;
  readonly size: number;
  readonly mtimeMs: number;
}

interface Inventory {
  readonly found: Map<string, DiskAsset>;
  readonly unread: ReadonlyMap<string, string>;
}

interface Custody {
  readonly asset_id: string;
  readonly rel_path: string;
  readonly sha256: string;
  readonly byte_length: number;
  readonly inode: string | null;
  readonly size: number | null;
  readonly file_modified_at: number | null;
}

interface Binding {
  readonly workspaceId: string;
  readonly session: string;
}

interface Hashed {
  readonly sha256: string;
  readonly ext: string;
  readonly byteLength: number;
}

type Hash = { readonly kind: 'hashed'; readonly hashed: Hashed } | { readonly kind: 'document' };

interface Projected {
  readonly pending: Custody[];
  readonly doomed: Custody[];
  readonly sources: Map<string, Set<string>>;
  readonly held: Set<string>;
  readonly kept: Set<string>;
  readonly blocked: { readonly entry: Custody; readonly path: string }[];
}

type Committed = 'applied' | 'refused' | 'stale' | 'failed';

interface PendingAsset {
  readonly assetId: string;
  readonly paths: readonly string[];
}

const log = getLogger('local-asset-lane');
const STORABLE_SNIFF_BATCH = 16;
export const ASSET_HASH_BYTES_PER_PASS = 256 * 1024 * 1024;

const NO_HARD_LINKS = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV', 'ENOSYS']);

function errorCode(error: unknown): string {
  return (
    boundedErrnoCode(error) ??
    (error instanceof Error ? `${error.name}: ${error.message}` : String(error))
  );
}

function sameFile(disk: DiskAsset | undefined, custody: Custody): boolean {
  return (
    disk !== undefined &&
    disk.inode === custody.inode &&
    disk.size === custody.size &&
    disk.mtimeMs === custody.file_modified_at
  );
}

function fingerprint(disk: DiskAsset): string {
  return `${disk.inode}:${disk.size}:${disk.mtimeMs}`;
}

function verdictKey(disk: DiskAsset): string {
  return fingerprint(disk);
}

function underAny(roots: ReadonlyMap<string, string>, relPath: string): boolean {
  for (const root of roots.keys())
    if (root === '' || relPath === root || relPath.startsWith(`${root}/`)) return true;
  return false;
}

function containedPath(relPath: string): boolean {
  return (
    relPath.length > 0 &&
    !isAbsolute(relPath) &&
    relPath
      .split('/')
      .every(
        (segment) =>
          segment !== '' &&
          segment !== '.' &&
          segment !== '..' &&
          !segment.includes('\\') &&
          !segment.includes('\0'),
      )
  );
}

function addSource(sources: Map<string, Set<string>>, sha256: string, relPath: string): void {
  const paths = sources.get(sha256) ?? new Set<string>();
  paths.add(relPath);
  sources.set(sha256, paths);
}

function diskAssetOf(relPath: string, stat: BigIntStats): DiskAsset {
  return {
    relPath,
    inode: String(stat.ino),
    size: Number(stat.size),
    mtimeMs: Number(stat.mtimeMs),
  };
}

async function statOf(path: string, relPath: string): Promise<DiskAsset | undefined> {
  const stat = await lstat(path, { bigint: true }).catch(() => undefined);
  if (!stat?.isFile()) return undefined;
  return diskAssetOf(relPath, stat);
}

type Probed = DiskAsset | 'absent' | { readonly unknown: string };

async function probe(path: string, relPath: string): Promise<Probed> {
  try {
    const stat = await lstat(path, { bigint: true });
    if (!stat.isFile()) return { unknown: 'not-a-file' };
    return diskAssetOf(relPath, stat);
  } catch (error) {
    return boundedErrnoCode(error) === 'ENOENT' ? 'absent' : { unknown: errorCode(error) };
  }
}

async function sameInode(from: string, to: string): Promise<boolean> {
  const [source, target] = await Promise.all([
    lstat(from, { bigint: true }).catch(() => undefined),
    lstat(to, { bigint: true }).catch(() => undefined),
  ]);
  return (
    source !== undefined &&
    target !== undefined &&
    source.dev === target.dev &&
    source.ino === target.ino
  );
}

async function moveWithoutReplacing(
  from: string,
  to: string,
  assertUnchanged: () => void,
): Promise<boolean> {
  try {
    await link(from, to);
  } catch (error) {
    const code = errorCode(error);
    if (code === 'EEXIST') {
      if (!(await sameInode(from, to))) return false;
    } else {
      if (!NO_HARD_LINKS.has(code)) throw error;
      if (
        await lstat(to).then(
          () => true,
          () => false,
        )
      )
        return false;
      assertUnchanged();
      await rename(from, to);
      return true;
    }
  }
  assertUnchanged();
  try {
    await unlink(from);
  } catch (error) {
    if (boundedErrnoCode(error) === 'ENOENT') return true;
    assertUnchanged();
    try {
      await unlink(to);
    } catch (undo) {
      throw new AggregateError(
        [error, undo],
        `${from} and ${to} both remain after a move that could not finish`,
      );
    }
    throw error;
  }
  return true;
}

class FileChangedDuringHash extends Error {}

async function digestOf(
  path: string,
  size: number,
  signal?: AbortSignal,
): Promise<{ readonly sha256: string; readonly byteLength: number }> {
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const hash = createHash('sha256');
    let byteLength = 0;
    if (size > 0) {
      const stream = handle.createReadStream({ autoClose: false, end: size - 1 });
      stream.on('data', (chunk) => {
        byteLength += chunk.length;
      });
      await pipeline(stream, hash, { signal });
    } else hash.end();
    if (byteLength !== size || (await handle.stat()).size !== size)
      throw new FileChangedDuringHash(path);
    return { sha256: hash.digest('hex'), byteLength };
  } finally {
    await handle.close();
  }
}

const SELECT_CUSTODY = `SELECT asset_id, rel_path, sha256, byte_length,
  CAST(inode AS TEXT) AS inode, size, file_modified_at
  FROM asset_custody`;

function deleteCustody(tx: BrainTransaction, workspaceId: string, assetId: string): void {
  tx.query('DELETE FROM asset_custody WHERE workspace_id = ? AND asset_id = ?', [
    workspaceId,
    assetId,
  ]);
}

function writeCustody(
  tx: BrainTransaction,
  workspaceId: string,
  assetId: string,
  relPath: string,
  sha256: string,
  byteLength: number,
  disk: DiskAsset | null,
): void {
  const previous = tx.query<{ seq: number }>(
    'SELECT seq FROM asset_custody WHERE workspace_id = ? AND asset_id = ?',
    [workspaceId, assetId],
  ).rows[0];
  deleteCustody(tx, workspaceId, assetId);
  tx.query(
    `INSERT INTO asset_custody
      (workspace_id, asset_id, rel_path, rel_path_fold, sha256, byte_length, inode, size, file_modified_at, seq)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      workspaceId,
      assetId,
      relPath,
      relPath.normalize('NFC'),
      sha256,
      byteLength,
      disk?.inode ?? null,
      disk?.size ?? null,
      disk?.mtimeMs ?? null,
      (previous?.seq ?? 0) + 1,
    ],
  );
}

async function storedClassOf(
  root: string,
  disk: DiskAsset,
  filter: Pick<AssetScanFilter, 'isSkillFolderFileAsync'>,
): Promise<StoredFileVerdict> {
  return storedFileVerdict(join(root, disk.relPath), disk.relPath, {
    skillFile: await filter.isSkillFolderFileAsync(disk.relPath),
  });
}

export async function scanStorableDiskAssets(
  root: string,
  filter: LocalAssetLaneOptions['filter'],
): Promise<ReadonlyMap<string, DiskAsset>> {
  const { found } = await scanDiskAssets(
    root,
    filter,
    (relPath, skillFile) => !skillFile && lexicalDocClass(relPath) !== undefined,
  );
  const storable = new Map<string, DiskAsset>();
  const candidates = [...found.values()];
  for (let at = 0; at < candidates.length; at += STORABLE_SNIFF_BATCH) {
    await Promise.all(
      candidates.slice(at, at + STORABLE_SNIFF_BATCH).map(async (disk) => {
        try {
          if ((await storedClassOf(root, disk, filter)).kind === 'asset')
            storable.set(disk.relPath, disk);
        } catch (error) {
          const code = boundedErrnoCode(error);
          if (code === 'ENOENT') return;
          if (code === undefined)
            log.error(
              { relPath: disk.relPath, err: error },
              'An asset could not be checked for the first import',
            );
          else
            log.warn(
              { relPath: disk.relPath, detail: code },
              'An asset could not be read for the first import; its embeds stay unresolved',
            );
        }
      }),
    );
  }
  return storable;
}

async function scanDiskAssets(
  root: string,
  liveFilter: LocalAssetLaneOptions['filter'],
  skip: (relPath: string, skillFile: boolean) => boolean,
  documented: (relPath: string) => boolean = () => false,
): Promise<Inventory> {
  const filter = liveFilter.createWalkSnapshot?.() ?? liveFilter;
  const found = new Map<string, DiskAsset>();
  const unread = new Map<string, string>();
  const pending = [''];
  for (let parent = pending.pop(); parent !== undefined; parent = pending.pop()) {
    let entries: Dirent[];
    try {
      entries = await readdir(join(root, parent), { withFileTypes: true });
    } catch (error) {
      if (boundedErrnoCode(error) !== 'ENOENT') unread.set(parent, errorCode(error));
      continue;
    }
    for (const entry of entries) {
      const relPath = parent ? `${parent}/${entry.name}` : entry.name;
      if (entry.isFile() && documented(relPath)) continue;
      const skillFile = entry.isFile() && (await filter.isSkillFolderFileAsync(relPath));
      if (entry.isSymbolicLink() || isReservedBrainStatePath(relPath)) continue;
      if (entry.isDirectory()) {
        if (!filter.isDirExcluded(relPath)) pending.push(relPath);
        continue;
      }
      if (!entry.isFile()) continue;
      if (skip(relPath, skillFile)) continue;
      const readHead = secretFileHeadAt(root, relPath);
      if (!skillFile && !isRoutablePath(relPath, readHead)) continue;
      const admission: Parameters<typeof fileRefusal>[0] = {
        isPathIgnored: (path, opts) => filter.isPathIgnored(path, opts),
        isDirExcluded: (path, opts) => filter.isDirExcluded(path, opts),
        isSkillFolderFile: () => skillFile,
      };
      if (fileRefusal(admission, root, relPath, undefined, readHead) !== undefined) continue;
      try {
        const stat = await lstat(join(root, relPath), { bigint: true });
        if (stat.isFile()) found.set(relPath, diskAssetOf(relPath, stat));
      } catch (error) {
        if (boundedErrnoCode(error) !== 'ENOENT') unread.set(relPath, errorCode(error));
      }
    }
  }
  return { found, unread };
}

export class LocalAssetLane {
  readonly #options: LocalAssetLaneOptions;
  readonly #hashes = new Map<string, { readonly fingerprint: string; readonly hash: Hash }>();
  readonly #reported = new Map<string, string>();
  readonly #recurring = new Set<string>();
  readonly #held = new Map<string, number>();
  readonly #passes = new Set<Promise<void>>();
  readonly #closing = new AbortController();
  #firstPass = true;
  #hashBudget = 0;
  #hashedThisPass = false;
  #deferred = false;

  constructor(options: LocalAssetLaneOptions) {
    this.#options = options;
  }

  async hold(relPath: string): Promise<() => void> {
    this.#held.set(relPath, (this.#held.get(relPath) ?? 0) + 1);
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      const remaining = (this.#held.get(relPath) ?? 1) - 1;
      if (remaining > 0) this.#held.set(relPath, remaining);
      else this.#held.delete(relPath);
    };
    await Promise.allSettled(this.#passes);
    return release;
  }

  #isHeld(relPath: string): boolean {
    for (const held of this.#held.keys())
      if (relPath === held || relPath.startsWith(`${held}/`)) return true;
    return false;
  }

  close(): void {
    this.#closing.abort();
  }

  async reconcile(
    skipRequested: (relPath: string) => boolean = () => false,
    scope: AssetReconcileScope = 'folder',
  ): Promise<void> {
    const pass = this.#reconcile(skipRequested, scope);
    this.#passes.add(pass);
    try {
      await pass;
    } finally {
      this.#passes.delete(pass);
    }
  }

  async #reconcile(
    skipRequested: (relPath: string) => boolean,
    scope: AssetReconcileScope,
  ): Promise<void> {
    const binding = await this.#binding();
    if (!binding) return;
    if (scope === 'commits' && (await this.#pending(binding)).length === 0) return;
    this.#options.filter.refresh?.();
    this.#recurring.clear();
    this.#hashBudget = ASSET_HASH_BYTES_PER_PASS;
    this.#hashedThisPass = false;
    this.#deferred = false;
    const skip = (relPath: string) => skipRequested(relPath) || this.#isHeld(relPath);
    const mappedDocuments = await this.#mappedDocuments(binding.workspaceId);
    const inventory = await scanDiskAssets(
      this.#options.root,
      this.#options.filter,
      skip,
      (relPath) => mappedDocuments.has(relPath) || this.#documented(relPath),
    );
    for (const [relPath, code] of inventory.unread)
      this.#report(relPath === '' ? 'asset-root-unread' : 'asset-folder-unread', relPath, code);
    const disk = inventory.found;
    const custody = await this.#custody(binding.workspaceId);
    const live = this.#liveAssets();
    const projected = await this.#projectCatalog(binding, inventory, custody, live, skip);
    await this.#handOver(binding, disk, live, projected);
    const needed = await this.#materializeCopies(binding, disk, live, projected, skip);
    await this.#removeDeleted(binding, disk, projected, needed, false);
    const stillNeeded = await this.#materializeCopies(binding, disk, live, projected, skip);
    await this.#removeDeleted(binding, disk, projected, stillNeeded, true);
    await this.#moveBlocked(binding, disk, projected);
    const renamed = await this.#admitDisk(binding, inventory, projected, live);
    this.#forget(new Set([...disk.keys(), ...live.values()]));
    await this.#options.rewriteReferences?.({ ...noMoves(), assets: renamed });
    this.#firstPass = false;
    if (this.#deferred && !this.#closing.signal.aborted) this.#options.requestPass?.();
  }

  async pathsForSha256(sha256: string): Promise<readonly string[]> {
    const binding = await this.#binding();
    if (!binding) return [];
    const rows = await this.#options.storage.transactCanonical(
      (tx) =>
        tx.query<Custody>(
          `${SELECT_CUSTODY} WHERE workspace_id = ? AND sha256 = ? ORDER BY rel_path`,
          [binding.workspaceId, sha256],
        ).rows,
    );
    const intact: string[] = [];
    for (const row of rows)
      if (sameFile(await statOf(join(this.#options.root, row.rel_path), row.rel_path), row))
        intact.push(row.rel_path);
    return intact;
  }

  async retireForDocument(relPath: string): Promise<void> {
    const binding = await this.#binding();
    if (!binding) return;
    const assetId = this.#options.storage.docRegistry.resolveAssetPath(relPath)?.assetId;
    if (assetId !== undefined) await this.#retire(binding, relPath, assetId);
  }

  async retireForFolder(relPath: string): Promise<void> {
    const binding = await this.#binding();
    if (!binding) return;
    const record = this.#options.storage.docRegistry.resolveAssetPath(relPath);
    if (record?.path !== relPath) return;
    const custody = await this.#custody(binding.workspaceId);
    if (custody.some((entry) => entry.asset_id === record.assetId && entry.rel_path === relPath))
      await this.#retire(binding, relPath, record.assetId);
  }

  async #retire(binding: Binding, relPath: string, assetId: string): Promise<void> {
    const registry = this.#options.storage.docRegistry;
    await this.#commit(
      binding,
      [relPath],
      { deletedAssets: [relPath], deletes: 'none' },
      (tx) => deleteCustody(tx, binding.workspaceId, assetId),
      { guard: () => registry.resolveAssetPath(relPath)?.assetId === assetId },
    );
  }

  async #pending(binding: Binding): Promise<PendingAsset[]> {
    const custody = await this.#custody(binding.workspaceId);
    const live = this.#liveAssets();
    const pending: PendingAsset[] = [];
    for (const entry of custody) {
      const path = live.get(entry.asset_id);
      if (path !== entry.rel_path)
        pending.push({
          assetId: entry.asset_id,
          paths: path === undefined ? [entry.rel_path] : [entry.rel_path, path],
        });
      live.delete(entry.asset_id);
    }
    for (const [assetId, path] of live) pending.push({ assetId, paths: [path] });
    return pending;
  }

  async #binding(): Promise<Binding | undefined> {
    const { bindingId } = this.#options;
    const row = await this.#options.storage.transactCanonical(
      (tx) =>
        tx.query<{ generation: string; binding_epoch: number }>(
          "SELECT generation, binding_epoch FROM local_projection_bindings WHERE binding_id = ? AND state = 'active'",
          [bindingId],
        ).rows[0],
    );
    return row === undefined
      ? undefined
      : {
          workspaceId: `${bindingId}:${row.generation}:${row.binding_epoch}`,
          session: `filesync:${bindingId}`,
        };
  }

  #report(outcome: string, relPath: string, detail: string, error?: unknown): void {
    const key = `${outcome}\0${relPath}`;
    this.#recurring.add(key);
    if (this.#reported.get(key) === detail) return;
    this.#reported.set(key, detail);
    if (error !== undefined && boundedErrnoCode(error) === undefined)
      log.error({ outcome, relPath, detail, err: error }, 'A project asset step failed');
    else
      log.warn(
        { outcome, relPath, detail, ...(error === undefined ? {} : { err: error }) },
        'A project asset file was left as it is',
      );
  }

  #forget(present: ReadonlySet<string>): void {
    for (const relPath of this.#hashes.keys())
      if (!present.has(relPath)) this.#hashes.delete(relPath);
    for (const key of this.#reported.keys())
      if (!this.#recurring.has(key)) this.#reported.delete(key);
  }

  async #attempt<T>(
    outcome: string,
    relPath: string,
    action: () => Promise<T>,
  ): Promise<T | undefined> {
    try {
      return await action();
    } catch (error) {
      if (error instanceof GitTransitionDuringPass) throw error;
      if (error instanceof FileChangedDuringHash) return undefined;
      if (this.#closing.signal.aborted && (error as Error | undefined)?.name === 'AbortError')
        return undefined;
      this.#report(outcome, relPath, errorCode(error), error);
      return undefined;
    }
  }

  #custody(workspaceId: string): Promise<Custody[]> {
    return this.#options.storage.transactCanonical(
      (tx) =>
        tx.query<Custody>(`${SELECT_CUSTODY} WHERE workspace_id = ? ORDER BY rel_path`, [
          workspaceId,
        ]).rows,
    );
  }

  async #mappedDocuments(workspaceId: string): Promise<ReadonlySet<string>> {
    const rows = await this.#options.storage.transactCanonical(
      (tx) =>
        tx.query<{ rel_path: string }>(
          'SELECT m.rel_path FROM doc_mapping m JOIN docs d ON d.doc_id = m.doc_id WHERE m.workspace_id = ? AND d.deleted_at IS NULL',
          [workspaceId],
        ).rows,
    );
    return new Set(rows.map((row) => row.rel_path));
  }

  #documented(relPath: string): boolean {
    if (lexicalDocClass(relPath) === undefined) return false;
    return this.#options.storage.docRegistry.idForPath(documentPathOfFile(relPath)) !== undefined;
  }

  #liveAssets(): Map<string, string> {
    const live = new Map<string, string>();
    for (const folder of this.#options.storage.docRegistry.folderGraph())
      for (const asset of folder.assets ?? [])
        if (asset.assetId !== undefined && asset.state === undefined)
          live.set(asset.assetId, asset.path);
    return live;
  }

  async #folderOnDisk(relPath: string): Promise<boolean> {
    const folder = dirname(relPath);
    if (folder === '.') return true;
    const stat = await lstat(join(this.#options.root, folder)).catch(() => undefined);
    return stat?.isDirectory() === true;
  }

  async #vacant(relPath: string): Promise<boolean> {
    if (!containedPath(relPath)) return false;
    const segments = relPath.split('/');
    for (let depth = 1; depth <= segments.length; depth++) {
      const stat = await lstat(join(this.#options.root, ...segments.slice(0, depth))).catch(
        () => undefined,
      );
      if (stat === undefined) return true;
      if (depth === segments.length || stat.isSymbolicLink() || !stat.isDirectory()) return false;
    }
    return false;
  }

  async #projectCatalog(
    binding: Binding,
    inventory: Inventory,
    custody: Custody[],
    live: Map<string, string>,
    skip: (relPath: string) => boolean,
  ): Promise<Projected> {
    const { storage } = this.#options;
    const disk = inventory.found;
    const projected: Projected = {
      pending: [],
      doomed: [],
      sources: new Map(),
      held: new Set(custody.map((entry) => entry.asset_id)),
      kept: new Set(),
      blocked: [],
    };
    for (const entry of custody) {
      const path = live.get(entry.asset_id);
      let previous = disk.get(entry.rel_path);
      if (skip(entry.rel_path) || (path !== undefined && skip(path))) {
        projected.kept.add(entry.rel_path);
        continue;
      }
      if (path === undefined) {
        if (previous === undefined && containedPath(entry.rel_path)) {
          const unscanned = await probe(join(this.#options.root, entry.rel_path), entry.rel_path);
          if (unscanned !== 'absent' && 'unknown' in unscanned) {
            this.#report('asset-removal-unread', entry.rel_path, unscanned.unknown);
            continue;
          }
          if (unscanned !== 'absent' && sameFile(unscanned, entry)) {
            previous = unscanned;
            disk.set(entry.rel_path, unscanned);
          }
        }
        if (sameFile(previous, entry)) {
          projected.doomed.push(entry);
          addSource(projected.sources, entry.sha256, entry.rel_path);
          continue;
        }
        if (previous === undefined && underAny(inventory.unread, entry.rel_path)) continue;
        await this.#attempt('asset-custody-release', entry.rel_path, () =>
          storage.transactCanonical((tx) => deleteCustody(tx, binding.workspaceId, entry.asset_id)),
        );
        continue;
      }
      if (path === entry.rel_path) {
        projected.pending.push(entry);
        if (sameFile(previous, entry)) addSource(projected.sources, entry.sha256, path);
        continue;
      }
      const carried = disk.get(path);
      if (carried !== undefined && carried.inode === entry.inode) {
        if (previous?.inode === carried.inode) {
          if (!(await this.#dropTwin(entry.rel_path, carried.inode))) {
            projected.kept.add(entry.rel_path);
            projected.kept.add(path);
            continue;
          }
          disk.delete(entry.rel_path);
        }
        await this.#retarget(binding, projected, entry, carried, sameFile(carried, entry));
        continue;
      }
      if (previous !== undefined && carried === undefined) {
        if (!(await this.#move(entry.rel_path, path))) {
          projected.kept.add(entry.rel_path);
          continue;
        }
        const current = { ...previous, relPath: path };
        disk.delete(entry.rel_path);
        disk.set(path, current);
        await this.#retarget(binding, projected, entry, current, sameFile(previous, entry));
        continue;
      }
      if (previous === undefined && carried === undefined) {
        if (underAny(inventory.unread, entry.rel_path) || underAny(inventory.unread, path))
          continue;
        projected.pending.push({ ...entry, rel_path: path });
        continue;
      }
      if (previous === undefined) {
        this.#report('asset-move-conflict', path, `occupied; source ${entry.rel_path}`);
        continue;
      }
      projected.kept.add(entry.rel_path);
      projected.blocked.push({ entry, path });
    }
    return projected;
  }

  async #moveBlocked(
    binding: Binding,
    disk: Map<string, DiskAsset>,
    projected: Projected,
  ): Promise<void> {
    for (const { entry, path } of projected.blocked) {
      const previous = disk.get(entry.rel_path);
      if (previous === undefined) continue;
      if (disk.has(path)) {
        this.#report('asset-move-conflict', path, `occupied; source ${entry.rel_path}`);
        continue;
      }
      if (!(await this.#move(entry.rel_path, path))) continue;
      const current = { ...previous, relPath: path };
      projected.kept.delete(entry.rel_path);
      disk.delete(entry.rel_path);
      disk.set(path, current);
      await this.#retarget(binding, projected, entry, current, sameFile(previous, entry));
    }
  }

  async #dropTwin(relPath: string, inode: string): Promise<boolean> {
    const absolute = join(this.#options.root, relPath);
    const dropped = await this.#attempt('asset-move', relPath, async () => {
      if (!containedPath(relPath)) return false;
      const current = await probe(absolute, relPath);
      if (current === 'absent') return true;
      if ('unknown' in current) {
        this.#report('asset-move-unread', relPath, current.unknown);
        return false;
      }
      if (current.inode !== inode) return false;
      this.#options.gitFence?.assertUnchanged();
      await tracedRm(absolute);
      return true;
    });
    return dropped === true;
  }

  async #move(from: string, to: string): Promise<boolean> {
    const { root } = this.#options;
    const moved = await this.#attempt('asset-move', to, async () => {
      if (!(await this.#folderOnDisk(to))) return false;
      if (!(await this.#vacant(to)) && !(await sameInode(join(root, from), join(root, to)))) {
        this.#report('asset-move-conflict', to, `occupied; source ${from}`);
        return false;
      }
      this.#options.gitFence?.assertUnchanged();
      let created = false;
      await tracedRename(join(root, from), join(root, to), async (source, target) => {
        this.#options.gitFence?.assertUnchanged();
        created = await moveWithoutReplacing(source, target, () =>
          this.#options.gitFence?.assertUnchanged(),
        );
      });
      if (!created) this.#report('asset-move-conflict', to, `occupied; source ${from}`);
      return created;
    });
    return moved === true;
  }

  async #retarget(
    binding: Binding,
    projected: Projected,
    entry: Custody,
    current: DiskAsset,
    intact: boolean,
  ): Promise<void> {
    const recorded = intact ? current : null;
    const written = await this.#attempt('asset-custody-move', current.relPath, async () => {
      await this.#options.storage.transactCanonical((tx) => {
        writeCustody(
          tx,
          binding.workspaceId,
          entry.asset_id,
          current.relPath,
          entry.sha256,
          entry.byte_length,
          recorded,
        );
        this.#options.gitFence?.assertUnchanged();
      });
      return true;
    });
    if (written !== true) {
      projected.kept.add(current.relPath);
      return;
    }
    projected.pending.push({
      ...entry,
      rel_path: current.relPath,
      inode: recorded?.inode ?? null,
      size: recorded?.size ?? null,
      file_modified_at: recorded?.mtimeMs ?? null,
    });
    if (intact) addSource(projected.sources, entry.sha256, current.relPath);
  }

  async #handOver(
    binding: Binding,
    disk: Map<string, DiskAsset>,
    live: Map<string, string>,
    projected: Projected,
  ): Promise<void> {
    const { storage } = this.#options;
    const waiting = new Map<string, string>();
    for (const [assetId, path] of live)
      if (!projected.held.has(assetId)) waiting.set(path, assetId);
    const handed = new Set<Custody>();
    for (const entry of projected.doomed) {
      const assetId = waiting.get(entry.rel_path);
      const current = disk.get(entry.rel_path);
      if (assetId === undefined || current === undefined) continue;
      if (storage.docRegistry.resolveAssetId(assetId)?.sha256 !== entry.sha256) continue;
      const handedOver = await this.#attempt('asset-handover', entry.rel_path, async () => {
        await storage.transactCanonical((tx) => {
          deleteCustody(tx, binding.workspaceId, entry.asset_id);
          writeCustody(
            tx,
            binding.workspaceId,
            assetId,
            entry.rel_path,
            entry.sha256,
            entry.byte_length,
            current,
          );
        });
        return true;
      });
      if (handedOver !== true) continue;
      handed.add(entry);
      projected.held.add(assetId);
    }
    const remaining = projected.doomed.filter((entry) => !handed.has(entry));
    projected.doomed.splice(0, projected.doomed.length, ...remaining);
  }

  async #materializeCopies(
    binding: Binding,
    disk: Map<string, DiskAsset>,
    live: Map<string, string>,
    projected: Projected,
    skip: (relPath: string) => boolean,
  ): Promise<Set<string>> {
    const { root, storage } = this.#options;
    const needed = new Set<string>();
    const doomedPaths = new Set(projected.doomed.map((entry) => entry.rel_path));
    for (const [assetId, path] of live) {
      if (projected.held.has(assetId) || skip(path)) continue;
      if (disk.has(path) && !doomedPaths.has(path)) continue;
      const record = storage.docRegistry.resolveAssetId(assetId);
      if (record === undefined) continue;
      if (disk.has(path)) {
        needed.add(record.sha256);
        continue;
      }
      const source = [...(projected.sources.get(record.sha256) ?? [])].find((candidate) =>
        disk.has(candidate),
      );
      if (source === undefined) continue;
      const copied = await this.#attempt('asset-copy', path, async () => {
        if (!(await this.#folderOnDisk(path))) return undefined;
        if (!(await this.#vacant(path))) {
          this.#report('asset-copy-conflict', path, `occupied; source ${source}`);
          return undefined;
        }
        this.#options.gitFence?.assertUnchanged();
        await tracedCopyFile(join(root, source), join(root, path), constants.COPYFILE_EXCL);
        const stat = await statOf(join(root, path), path);
        if (stat === undefined) return undefined;
        const verified =
          this.#admits(stat.size) &&
          (await digestOf(join(root, path), stat.size, this.#closing.signal)).sha256 ===
            record.sha256;
        if (verified) this.#charge(stat.size);
        await storage.transactCanonical((tx) => {
          writeCustody(
            tx,
            binding.workspaceId,
            assetId,
            path,
            record.sha256,
            record.byteLength,
            verified ? stat : null,
          );
          this.#options.gitFence?.assertUnchanged();
        });
        return stat;
      });
      if (copied === undefined) {
        needed.add(record.sha256);
        continue;
      }
      disk.set(path, copied);
      projected.held.add(assetId);
      addSource(projected.sources, record.sha256, path);
    }
    return needed;
  }

  async #removeDeleted(
    binding: Binding,
    disk: Map<string, DiskAsset>,
    projected: Projected,
    needed: ReadonlySet<string>,
    final: boolean,
  ): Promise<void> {
    const { root, storage } = this.#options;
    const doomedPaths = new Set(projected.doomed.map((entry) => entry.rel_path));
    const remaining: Custody[] = [];
    for (const entry of projected.doomed) {
      const otherSource = [...(projected.sources.get(entry.sha256) ?? [])].some(
        (candidate) => disk.has(candidate) && !doomedPaths.has(candidate),
      );
      if (needed.has(entry.sha256) && !otherSource) {
        if (final)
          this.#report('asset-removal-held', entry.rel_path, 'only source of a pending copy');
        remaining.push(entry);
        continue;
      }
      const removed = await this.#attempt('asset-removal', entry.rel_path, async () => {
        if (!containedPath(entry.rel_path)) {
          this.#report('asset-removal-refused', entry.rel_path, 'path');
          return false;
        }
        const absolute = join(root, entry.rel_path);
        const current = await probe(absolute, entry.rel_path);
        if (current !== 'absent' && 'unknown' in current) {
          this.#report('asset-removal-unread', entry.rel_path, current.unknown);
          return false;
        }
        this.#options.gitFence?.assertUnchanged();
        if (
          current !== 'absent' &&
          sameFile(current, entry) &&
          (await this.#options.takeRemoved?.({
            assetId: entry.asset_id,
            relPath: entry.rel_path,
          })) !== 'taken'
        )
          await tracedRm(absolute);
        await storage.transactCanonical((tx) => {
          deleteCustody(tx, binding.workspaceId, entry.asset_id);
          this.#options.gitFence?.assertUnchanged();
        });
        return true;
      });
      if (removed !== true) {
        remaining.push(entry);
        continue;
      }
      disk.delete(entry.rel_path);
      doomedPaths.delete(entry.rel_path);
      projected.sources.get(entry.sha256)?.delete(entry.rel_path);
    }
    projected.doomed.splice(0, projected.doomed.length, ...remaining);
  }

  async #admitDisk(
    binding: Binding,
    inventory: Inventory,
    projected: Projected,
    live: Map<string, string>,
  ): Promise<RenamedAssetMapping[]> {
    const { storage } = this.#options;
    const disk = inventory.found;
    const renamedAssets: RenamedAssetMapping[] = [];
    const claimed = new Set([
      ...projected.kept,
      ...projected.doomed.map((entry) => entry.rel_path),
    ]);
    const missing: Custody[] = [];
    const nowDocuments = new Set<string>();
    for (const entry of projected.pending) {
      const current = disk.get(entry.rel_path);
      if (current === undefined) {
        if (!underAny(inventory.unread, entry.rel_path)) missing.push(entry);
        continue;
      }
      claimed.add(entry.rel_path);
      if (sameFile(current, entry)) continue;
      const hash = await this.#hash(current);
      if (hash?.kind === 'hashed') await this.#adopt(binding, entry.asset_id, current, hash.hashed);
      else if (hash?.kind === 'document') {
        missing.push(entry);
        nowDocuments.add(entry.asset_id);
      }
    }
    const unclaimed = new Map([...disk].filter(([relPath]) => !claimed.has(relPath)));
    const byFingerprint = new Map<string, DiskAsset[]>();
    for (const candidate of unclaimed.values()) {
      const twins = byFingerprint.get(fingerprint(candidate)) ?? [];
      twins.push(candidate);
      byFingerprint.set(fingerprint(candidate), twins);
    }
    let retiredForDocument = false;
    for (const entry of missing) {
      const path = live.get(entry.asset_id);
      if (path === undefined) continue;
      const stillAt = () => storage.docRegistry.resolveAssetPath(path)?.assetId === entry.asset_id;
      const renamed = byFingerprint
        .get(`${entry.inode}:${entry.size}:${entry.file_modified_at}`)
        ?.find((candidate) => unclaimed.has(candidate.relPath));
      if (renamed !== undefined) {
        const outcome = await this.#commit(
          binding,
          [renamed.relPath],
          { renamedAssets: [{ from: path, to: renamed.relPath }] },
          (tx) =>
            writeCustody(
              tx,
              binding.workspaceId,
              entry.asset_id,
              renamed.relPath,
              entry.sha256,
              entry.byte_length,
              renamed,
            ),
          { guard: stillAt },
        );
        if (outcome === 'applied') {
          unclaimed.delete(renamed.relPath);
          renamedAssets.push({ fromPath: path, toPath: renamed.relPath });
          retiredForDocument ||= nowDocuments.has(entry.asset_id);
        }
        if (outcome !== 'refused') continue;
      }
      const deleted = await this.#commit(
        binding,
        [path],
        { deletedAssets: [path], deletes: 'none' },
        (tx) => deleteCustody(tx, binding.workspaceId, entry.asset_id),
        { guard: stillAt },
      );
      if (deleted === 'applied') retiredForDocument ||= nowDocuments.has(entry.asset_id);
    }
    if (retiredForDocument) this.#options.requestPass?.();
    const byPath = new Map([...live].map(([assetId, path]) => [path, assetId]));
    const admissions: { readonly asset: ExecImportedAsset; readonly disk: DiskAsset }[] = [];
    for (const candidate of unclaimed.values()) {
      const hash = await this.#hash(candidate);
      if (hash?.kind !== 'hashed') continue;
      const occupant = byPath.get(candidate.relPath);
      if (occupant !== undefined) {
        await this.#adopt(binding, occupant, candidate, hash.hashed);
        continue;
      }
      admissions.push({
        disk: candidate,
        asset: {
          path: candidate.relPath,
          sha256: hash.hashed.sha256,
          ext: hash.hashed.ext,
          byteLength: hash.hashed.byteLength,
          contentType: cloudUploadContentType(hash.hashed.ext),
        },
      });
    }
    if (admissions.length === 0) return renamedAssets;
    if ((await this.#import(binding, admissions)) !== 'refused' || admissions.length === 1)
      return renamedAssets;
    for (const admission of admissions) await this.#import(binding, [admission]);
    return renamedAssets;
  }

  async #adopt(binding: Binding, assetId: string, disk: DiskAsset, hashed: Hashed): Promise<void> {
    const { storage } = this.#options;
    await this.#attempt('asset-adopt', disk.relPath, async () => {
      const record = storage.docRegistry.resolveAssetId(assetId);
      if (record === undefined) return;
      if (record.sha256 !== hashed.sha256) {
        const replaced = await storage.docRegistry.replaceAsset({
          assetId,
          expectedSha256: record.sha256,
          sha256: hashed.sha256,
          ext: hashed.ext,
          byteLength: hashed.byteLength,
          contentType: cloudUploadContentType(hashed.ext),
          replacedBy: 'file-system',
          replacedVia: binding.session,
          ...(this.#options.writer === undefined ? {} : { writer: this.#options.writer }),
        });
        if (replaced.kind !== 'replaced' && replaced.kind !== 'unchanged') {
          this.#report('asset-adopt-refused', disk.relPath, replaced.kind);
          return;
        }
      }
      await storage.transactCanonical((tx) =>
        writeCustody(
          tx,
          binding.workspaceId,
          assetId,
          disk.relPath,
          hashed.sha256,
          disk.size,
          disk,
        ),
      );
    });
  }

  async #import(
    binding: Binding,
    admissions: readonly { readonly asset: ExecImportedAsset; readonly disk: DiskAsset }[],
  ): Promise<Committed> {
    const { storage } = this.#options;
    return this.#commit(
      binding,
      admissions.map((admission) => admission.asset.path),
      { importedAssets: admissions.map((admission) => admission.asset) },
      (tx) => {
        for (const admission of admissions) {
          const assetId = storage.docRegistry.resolveAssetPath(admission.asset.path)?.assetId;
          if (assetId !== undefined)
            writeCustody(
              tx,
              binding.workspaceId,
              assetId,
              admission.asset.path,
              admission.asset.sha256,
              admission.disk.size,
              admission.disk,
            );
        }
      },
      { afterSettle: true, reportRefused: admissions.length === 1 },
    );
  }

  async #commit(
    binding: Binding,
    relPaths: readonly string[],
    changes: Pick<
      ExecCatalogRequest,
      'renamedAssets' | 'deletedAssets' | 'importedAssets' | 'deletes'
    >,
    custody: (tx: BrainTransaction) => void,
    options: {
      readonly afterSettle?: boolean;
      readonly guard?: () => boolean;
      readonly reportRefused?: boolean;
    } = {},
  ): Promise<Committed> {
    const { storage } = this.#options;
    const request: ExecCatalogRequest = {
      origin: 'exec',
      observedOnDisk: true,
      deletedDocs: [],
      deletedFolders: [],
      renamedDocs: [],
      createdFolders: [],
      createdDocs: [],
      createdAssets: [],
      ...changes,
      attribution: {
        actor: 'file-system',
        session: binding.session,
        summary: undefined,
        ...(this.#options.writer === undefined ? {} : { writer: this.#options.writer }),
      },
    };
    try {
      return await storage.docRegistry.runExecCommit(
        async (plan: ExecCatalogPlan): Promise<Committed> => {
          if (!plan.ok) {
            if (options.reportRefused !== false)
              for (const relPath of relPaths)
                this.#report('asset-intake-refused', relPath, plan.reason);
            return 'refused';
          }
          if (options.guard && !options.guard()) return 'stale';
          await storage.transactCanonical((tx) => {
            plan.sql(tx as never);
            recordFoldersHolding(
              tx,
              this.#options.bindingId,
              binding.workspaceId,
              this.#options.root,
              [
                ...(changes.importedAssets ?? []).map((asset) => asset.path),
                ...(changes.renamedAssets ?? []).map((renamed) => renamed.to),
              ],
            );
            if (!options.afterSettle) custody(tx);
          });
          plan.settle();
          if (options.afterSettle) await storage.transactCanonical(custody);
          return 'applied';
        },
        request,
      );
    } catch (error) {
      for (const relPath of relPaths)
        this.#report('asset-intake', relPath, errorCode(error), error);
      return 'failed';
    }
  }

  async #hash(disk: DiskAsset): Promise<Hash | undefined> {
    const cached = this.#hashes.get(disk.relPath);
    if (cached?.fingerprint === verdictKey(disk)) return cached.hash;
    if (this.#closing.signal.aborted || !this.#admits(disk.size)) return undefined;
    const absolute = join(this.#options.root, disk.relPath);
    const hash = await this.#attempt('asset-read', disk.relPath, async (): Promise<Hash> => {
      const stored = await storedClassOf(this.#options.root, disk, this.#options.filter);
      if (stored.kind === 'document') return { kind: 'document' };
      return {
        kind: 'hashed',
        hashed: {
          ...(await digestOf(absolute, disk.size, this.#closing.signal)),
          ext: stored.assetClass,
        },
      };
    });
    if (hash?.kind === 'hashed') this.#charge(disk.size);
    if (hash !== undefined) this.#hashes.set(disk.relPath, { fingerprint: verdictKey(disk), hash });
    return hash;
  }

  #admits(size: number): boolean {
    if (size <= this.#hashBudget || (!this.#hashedThisPass && !this.#firstPass)) return true;
    this.#deferred = true;
    return false;
  }

  #charge(size: number): void {
    this.#hashBudget -= size;
    this.#hashedThisPass = true;
  }
}
