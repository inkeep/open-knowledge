import { type BigIntStats, lstatSync, readdirSync } from 'node:fs';
import { dirname, join, sep } from 'node:path';
import { CustodyStore } from '@inkeep/openknowledge-daemon';
import { tracedMkdir, tracedRename, tracedRmdirSync } from '@inkeep/openknowledge-server';
import type { BrainStorageBundle as ProjectStorageBundle } from '@inkeep/openknowledge-sqlite-storage/brain-storage';
import type { BrainTransaction as ProjectTransaction } from '@inkeep/openknowledge-sqlite-storage/db/contract';
import { portablePathKey } from '@inkeep/openknowledge-sqlite-storage/registry/catalog/portable-name';
import {
  brainFolderIdentity,
  type FolderIdentity,
  holdsRecordedFolder,
} from './folder-identity.ts';
import {
  FolderContentStillMoving,
  FolderRenameConflict,
  FolderRenameTargetTaken,
  type PublicationFailure,
} from './publication-failure.ts';

export type FolderHold =
  | { readonly folderId: string; readonly relPath: string; readonly reason: 'folder-replaced' }
  | {
      readonly folderId: string;
      readonly relPath: string;
      readonly reason: 'publication-failed';
      readonly failure: PublicationFailure;
    };

export interface FolderHolds {
  readonly covered: ReadonlySet<string>;
  covers(relPath: string): boolean;
  withhold(relPath: string): boolean;
  withholdFailed(relPath: string, leaving?: RecordedMove): boolean;
  hold(folderId: string, relPath: string): void;
  fail(folderId: string, relPath: string, failure: PublicationFailure, report: boolean): void;
  reported(): readonly FolderHold[];
}

export interface RecordedMove {
  readonly recordedAt: string;
  readonly liveAt: string;
}

export interface FolderFailures {
  recall(folderId: string): PublicationFailure | undefined;
  record(folderId: string, relPath: string, error: unknown): Promise<PublicationFailure>;
  forget(folderId: string): void;
  forgetUnless(keep: (folderId: string) => boolean): void;
  pageFailureUnder(relPaths: readonly string[]): PublicationFailure | undefined;
}

class FolderAliasError extends Error {
  constructor() {
    super('Folder projection refuses aliases and non-directory paths');
  }
}

export function pathCovers(ancestor: string, relPath: string): boolean {
  return relPath === ancestor || relPath.startsWith(`${ancestor}/`);
}

function oldFolderOf({ needs, waitsOn }: PublicationFailure): string | undefined {
  if (needs?.kind === 'old-folder-on-disk') return needs.relPath;
  if (waitsOn?.kind === 'content-moving') return waitsOn.relPath;
  return undefined;
}

function folderHolding(liveAt: string): string {
  return liveAt.slice(0, Math.max(0, liveAt.lastIndexOf('/')));
}

export function leavesOldFolder(
  hold: FolderHold,
  { recordedAt, liveAt }: RecordedMove,
  holderAt: string | undefined,
): boolean {
  if (hold.reason !== 'publication-failed') return false;
  const oldPath = oldFolderOf(hold.failure);
  return (
    oldPath !== undefined &&
    holderAt !== undefined &&
    recordedAt !== oldPath &&
    pathCovers(oldPath, recordedAt) &&
    (pathCovers(holderAt, liveAt) || hold.failure.waitsOn?.kind === 'content-moving')
  );
}

export function replacedFolder(root: string, relPath: string, expected: FolderIdentity): boolean {
  let observed: FolderIdentity | undefined;
  try {
    observed = folderIdentityAt(root, resolveFolderTarget(root, relPath));
  } catch (error) {
    if (error instanceof FolderAliasError) return false;
    throw error;
  }
  return observed !== undefined && !holdsRecordedFolder(observed, expected);
}

export function belongsToAnotherFolder(
  relPath: string,
  folderId: string,
  live: readonly { readonly folder_id: string; readonly path: string }[],
  recorded: readonly { readonly folder_id: string; readonly rel_path: string }[],
): boolean {
  const key = portablePathKey(relPath);
  const resident = live.find(
    (other) => other.folder_id !== folderId && portablePathKey(other.path) === key,
  );
  if (resident === undefined) return false;
  const record = recorded.find((entry) => entry.folder_id === resident.folder_id);
  return record === undefined || portablePathKey(record.rel_path) === key;
}

function projectablePath(relPath: string): boolean {
  return !relPath
    .split('/')
    .some((part) => !part || part === '.' || part === '..' || part.includes('\\'));
}

function resolveFolderTarget(root: string, relPath: string): string {
  portablePathKey(relPath);
  if (!projectablePath(relPath)) throw new Error('Invalid folder projection path');
  const parts = relPath.split('/');
  let target = root;
  for (const part of parts) {
    target = join(target, part);
    folderStat(target);
  }
  if (!target.startsWith(`${root}${sep}`)) throw new Error('Folder escapes project root');
  return target;
}

function folderStat(path: string): BigIntStats | undefined {
  try {
    const stat = lstatSync(path, { bigint: true });
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new FolderAliasError();
    return stat;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

function folderIdentityAt(root: string, path: string): FolderIdentity | undefined {
  const stat = folderStat(path);
  return stat && brainFolderIdentity(stat, root);
}

export function folderIdentityToRecord(root: string, relPath: string): FolderIdentity | undefined {
  if (!projectablePath(relPath)) return undefined;
  try {
    return folderIdentityAt(root, resolveFolderTarget(root, relPath));
  } catch (error) {
    if (error instanceof FolderAliasError) return undefined;
    throw error;
  }
}

export interface ProjectedFolderRecord {
  readonly bindingId: string;
  readonly generation: string;
  readonly bindingEpoch: number;
  readonly folderId: string;
  readonly relPath: string;
  readonly identity: FolderIdentity;
}

export function insertProjectedFolder(tx: ProjectTransaction, record: ProjectedFolderRecord): void {
  tx.query(
    `INSERT INTO local_projected_folders(binding_id, folder_id, generation, binding_epoch, rel_path, device, inode, birth)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      record.bindingId,
      record.folderId,
      record.generation,
      record.bindingEpoch,
      record.relPath,
      record.identity.device,
      record.identity.inode,
      record.identity.birth,
    ],
  );
}

export interface FolderMove {
  readonly folderId: string;
  readonly from: string;
  readonly to: string;
}

export function movedFolderPath(move: Pick<FolderMove, 'from' | 'to'>, relPath: string): string {
  return `${move.to}${relPath.slice(move.from.length)}`;
}

export function carryFolderRecords<
  Row extends { readonly folder_id: string; readonly rel_path: string },
>(
  tx: ProjectTransaction,
  bindingId: string,
  workspaceId: string,
  records: readonly Row[],
  move: FolderMove,
): Row[] {
  const carried = records.filter(
    (record) =>
      pathCovers(move.from, record.rel_path) &&
      (record.rel_path !== move.from || record.folder_id === move.folderId),
  );
  for (const record of carried)
    tx.query(
      'UPDATE local_projected_folders SET rel_path = ? WHERE binding_id = ? AND folder_id = ?',
      [movedFolderPath(move, record.rel_path), bindingId, record.folder_id],
    );
  CustodyStore.fromTransaction(tx).carryFolderMappings(workspaceId, move.from, move.to);
  return carried;
}

interface FolderMapping extends FolderIdentity {
  readonly folder_id: string;
  rel_path: string;
}

interface ProjectedFolders {
  readonly binding: { generation: string; binding_epoch: number; brain_id: string };
  readonly folders: readonly { folder_id: string; path: string }[];
  readonly mappings: FolderMapping[];
}

type VerifyFolder = (folderId: string, expectedPath: string | null) => Promise<void>;

export const LIVE_FOLDER_PATHS = `WITH RECURSIVE paths(folder_id, path) AS (
  SELECT folder_id, name FROM folders WHERE brain_id = ? AND parent_folder_id IS NULL AND deleted_at IS NULL
  UNION ALL
  SELECT f.folder_id, paths.path || '/' || f.name FROM folders f
  JOIN paths ON f.parent_folder_id = paths.folder_id WHERE f.deleted_at IS NULL
)`;

export interface RecordedContent {
  readonly relPath: string;
  readonly folder: boolean;
  readonly ownerAt: string | null;
}

export function recordedContentUnder(
  tx: ProjectTransaction,
  brainId: string,
  bindingId: string,
  relPath: string,
): readonly RecordedContent[] {
  const prefix = `${relPath}/`;
  return tx
    .query<{ rel_path: string; folder: number; owner_at: string | null }>(
      `${LIVE_FOLDER_PATHS},
      binding AS (
        SELECT generation, binding_epoch, ? || ':' || generation || ':' || binding_epoch AS workspace_id
        FROM local_projection_bindings WHERE binding_id = ? AND state = 'active'
      ),
      recorded(rel_path, folder, owner) AS (
        SELECT m.rel_path, 0, d.parent_folder_id FROM doc_mapping m
        JOIN binding ON m.workspace_id = binding.workspace_id
        JOIN docs d ON d.doc_id = m.doc_id AND d.deleted_at IS NULL
        WHERE substr(m.rel_path, 1, length(?)) = ?
        UNION ALL
        SELECT c.rel_path, 0, a.parent_folder_id FROM asset_custody c
        JOIN binding ON c.workspace_id = binding.workspace_id
        JOIN assets a ON a.asset_id = c.asset_id AND a.deleted_at IS NULL
        WHERE substr(c.rel_path, 1, length(?)) = ?
        UNION ALL
        SELECT c.rel_path, 0, s.parent_folder_id FROM symlink_custody c
        JOIN binding ON c.workspace_id = binding.workspace_id
        JOIN symlinks s ON s.brain_id = ? AND s.deleted_at IS NULL
        LEFT JOIN paths parent ON parent.folder_id = s.parent_folder_id
        WHERE substr(c.rel_path, 1, length(?)) = ?
          AND c.rel_path = CASE WHEN s.parent_folder_id IS NULL THEN s.name
            ELSE parent.path || '/' || s.name END
        UNION ALL
        SELECT f.rel_path, 1, f.folder_id FROM local_projected_folders f
        JOIN binding ON f.generation = binding.generation AND f.binding_epoch = binding.binding_epoch
        JOIN paths live ON live.folder_id = f.folder_id
        WHERE f.binding_id = ? AND substr(f.rel_path, 1, length(?)) = ?
      )
      SELECT recorded.rel_path, recorded.folder, paths.path AS owner_at
      FROM recorded LEFT JOIN paths ON paths.folder_id = recorded.owner
      WHERE recorded.owner IS NULL OR paths.path IS NOT NULL`,
      [
        brainId,
        bindingId,
        bindingId,
        prefix,
        prefix,
        prefix,
        prefix,
        brainId,
        prefix,
        prefix,
        bindingId,
        prefix,
        prefix,
      ],
    )
    .rows.map(({ rel_path, folder, owner_at }) => ({
      relPath: rel_path,
      folder: folder === 1,
      ownerAt: owner_at,
    }));
}

export function namesUnder(relPath: string, content: readonly RecordedContent[]): string[] {
  return content
    .map((entry) => `${entry.relPath.slice(relPath.length + 1)}${entry.folder ? '/' : ''}`)
    .sort();
}

function destinationOf({ folder, ownerAt }: RecordedContent): string {
  const place = ownerAt ?? '';
  return folder ? folderHolding(place) : place;
}

export function destinationsOf(content: readonly RecordedContent[]): string[] {
  return [...new Set(content.map(destinationOf))].sort();
}

export function movingItemsUnder(
  relPath: string,
  content: readonly RecordedContent[],
): { path: string; movingTo: string }[] {
  return content
    .map((entry) => ({
      path: `${entry.relPath.slice(relPath.length + 1)}${entry.folder ? '/' : ''}`,
      movingTo: destinationOf(entry),
    }))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

function ownedBy(holderAt: string, entry: RecordedContent): boolean {
  return (
    entry.ownerAt !== null &&
    pathCovers(holderAt, entry.ownerAt) &&
    !pathCovers(holderAt, entry.relPath)
  );
}

interface FolderRecord extends FolderMapping {
  readonly live_at: string | null;
}

export class LocalFolderProjector {
  private readonly bindingId: string;
  private readonly root: string;
  private readonly assertRoot: () => void;
  private readonly transact: ProjectStorageBundle['transactCanonical'];
  private readonly skip: (relPath: string) => boolean;
  private readonly onClash: (relPath: string, clashesWith: string) => void;
  private readonly failures: FolderFailures;

  constructor(
    bindingId: string,
    root: string,
    assertRoot: () => void,
    transact: ProjectStorageBundle['transactCanonical'],
    skip: (relPath: string) => boolean,
    onClash: (relPath: string, clashesWith: string) => void,
    failures: FolderFailures,
  ) {
    this.bindingId = bindingId;
    this.root = root;
    this.assertRoot = assertRoot;
    this.transact = transact;
    this.skip = skip;
    this.onClash = onClash;
    this.failures = failures;
  }

  private target(path: string): string {
    this.assertRoot();
    return resolveFolderTarget(this.root, path);
  }

  private targetBesideLinks(path: string): string | undefined {
    try {
      return this.target(path);
    } catch (error) {
      if (error instanceof FolderAliasError) return undefined;
      throw error;
    }
  }

  private identity(path: string): FolderIdentity | undefined {
    return folderIdentityAt(this.root, path);
  }

  private same(left: FolderIdentity | undefined, right: FolderIdentity): boolean {
    return holdsRecordedFolder(left, right);
  }

  private claimedByLiveFolder(brainId: string, relPaths: readonly string[]): Promise<boolean> {
    const keys = new Set(relPaths.map(portablePathKey));
    return this.transact((tx) =>
      tx
        .query<{ path: string }>(`${LIVE_FOLDER_PATHS} SELECT path FROM paths`, [brainId])
        .rows.some(({ path }) => keys.has(portablePathKey(path))),
    );
  }

  private leftBehind(
    state: ProjectedFolders,
    oldPath: string,
  ): { readonly emptied: readonly FolderMapping[]; readonly holding: readonly string[] } {
    const emptied: FolderMapping[] = [];
    const holding: string[] = [];
    const visit = (relPath: string, absolute: string): void => {
      for (const entry of readdirSync(absolute, { withFileTypes: true })) {
        const entryPath = `${relPath}/${entry.name}`;
        const shown = entryPath.slice(oldPath.length + 1);
        if (!entry.isDirectory()) {
          holding.push(shown);
          continue;
        }
        const location = join(absolute, entry.name);
        const recorded = this.recordedFolderAt(state, entryPath, location);
        if (recorded === undefined) {
          holding.push(`${shown}/`);
          continue;
        }
        visit(entryPath, location);
        emptied.push(recorded);
      }
    };
    visit(oldPath, this.target(oldPath));
    return { emptied, holding: holding.sort() };
  }

  private recordedFolderAt(
    state: ProjectedFolders,
    relPath: string,
    location: string,
  ): FolderMapping | undefined {
    let observed: FolderIdentity | undefined;
    try {
      observed = this.identity(location);
    } catch (error) {
      if (error instanceof FolderAliasError) return undefined;
      throw error;
    }
    return state.mappings.find(
      (mapping) => mapping.rel_path === relPath && this.same(observed, mapping),
    );
  }

  private stillHolding(state: ProjectedFolders, oldPath: string): FolderRenameConflict {
    try {
      return new FolderRenameConflict(oldPath, this.leftBehind(state, oldPath).holding);
    } catch (error) {
      if (error instanceof FolderAliasError) return new FolderRenameConflict(oldPath);
      throw error;
    }
  }

  private async removeLeftBehind(
    state: ProjectedFolders,
    verify: VerifyFolder,
    folder: { readonly folder_id: string; readonly path: string },
    mapping: FolderMapping,
  ): Promise<void> {
    try {
      await this.removeEmptiedFolders(state, verify, folder, mapping);
    } catch (error) {
      if (!(error instanceof FolderAliasError)) throw error;
      throw this.stillHolding(state, mapping.rel_path);
    }
  }

  private async removeEmptiedFolders(
    state: ProjectedFolders,
    verify: VerifyFolder,
    folder: { readonly folder_id: string; readonly path: string },
    mapping: FolderMapping,
  ): Promise<void> {
    const oldPath = mapping.rel_path;
    const { emptied, holding } = this.leftBehind(state, oldPath);
    if (
      holding.length > 0 ||
      (await this.claimedByLiveFolder(state.binding.brain_id, [
        oldPath,
        ...emptied.map(({ rel_path }) => rel_path),
      ]))
    )
      throw new FolderRenameConflict(oldPath, holding);
    await verify(folder.folder_id, folder.path);
    for (const recorded of [...emptied, mapping]) {
      const location = this.target(recorded.rel_path);
      if (!this.same(this.identity(location), recorded)) throw this.stillHolding(state, oldPath);
      try {
        tracedRmdirSync(location);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOTEMPTY' || code === 'EEXIST') throw this.stillHolding(state, oldPath);
        throw error;
      }
    }
  }

  private recordsOf(
    state: ProjectedFolders,
    relPath: string,
  ): Promise<{
    readonly live: readonly { readonly folder_id: string; readonly path: string }[];
    readonly records: readonly FolderRecord[];
    readonly content: readonly RecordedContent[];
  }> {
    return this.transact((tx) => ({
      live: tx.query<{ folder_id: string; path: string }>(
        `${LIVE_FOLDER_PATHS} SELECT folder_id, path FROM paths`,
        [state.binding.brain_id],
      ).rows,
      records: tx.query<FolderRecord>(
        `${LIVE_FOLDER_PATHS} SELECT f.folder_id, f.rel_path, f.device, f.inode, f.birth, paths.path AS live_at
        FROM local_projected_folders f LEFT JOIN paths ON paths.folder_id = f.folder_id
        WHERE f.binding_id = ? AND f.generation = ? AND f.binding_epoch = ?`,
        [
          state.binding.brain_id,
          this.bindingId,
          state.binding.generation,
          state.binding.binding_epoch,
        ],
      ).rows,
      content: recordedContentUnder(tx, state.binding.brain_id, this.bindingId, relPath),
    }));
  }

  private async lettingGoOfLivedInFolder(
    state: ProjectedFolders,
    folder: { readonly folder_id: string; readonly path: string },
    mapping: FolderMapping,
    targetIdentity: FolderIdentity | undefined,
  ): Promise<boolean> {
    const oldPath = mapping.rel_path;
    const { live, records, content } = await this.recordsOf(state, oldPath);
    if (!belongsToAnotherFolder(oldPath, folder.folder_id, live, records)) return false;
    const others = records.filter(
      (record): record is FolderRecord & { readonly live_at: string } =>
        record.folder_id !== folder.folder_id && record.live_at !== null,
    );
    const own = content.filter((entry) => ownedBy(folder.path, entry));
    if (own.length > 0)
      throw new FolderContentStillMoving(oldPath, namesUnder(oldPath, own), destinationsOf(own));
    if (targetIdentity !== undefined) {
      const taken = this.identity(this.target(folder.path));
      const leaving = others.find((record) => this.same(taken, record));
      if (leaving !== undefined)
        throw new FolderRenameTargetTaken(leaving.folder_id, leaving.live_at);
    }
    return true;
  }

  private async refuseTakingOthersContent(
    state: ProjectedFolders,
    folder: { readonly folder_id: string; readonly path: string },
    mapping: FolderMapping,
  ): Promise<void> {
    const oldPath = mapping.rel_path;
    const { records, content } = await this.recordsOf(state, oldPath);
    const observed = this.identity(this.target(oldPath));
    const others = records.flatMap((record) =>
      record.folder_id !== folder.folder_id &&
      record.live_at !== null &&
      !pathCovers(folder.path, record.live_at) &&
      this.same(observed, record)
        ? [record.live_at]
        : [],
    );
    const waiting = content.filter(
      (entry) =>
        entry.ownerAt !== null &&
        !pathCovers(folder.path, entry.ownerAt) &&
        others.some((holderAt) => ownedBy(holderAt, entry)),
    );
    if (waiting.length > 0)
      throw new FolderContentStillMoving(
        oldPath,
        namesUnder(oldPath, waiting),
        destinationsOf(waiting),
      );
  }

  private holdFailed(
    holds: FolderHolds,
    state: ProjectedFolders,
    folder: { readonly folder_id: string; readonly path: string },
    failure: PublicationFailure,
    report: boolean,
  ): void {
    const mapped =
      state.mappings.find((entry) => entry.folder_id === folder.folder_id)?.rel_path ?? folder.path;
    const livedIn = state.folders.some(
      (other) =>
        other.folder_id !== folder.folder_id &&
        portablePathKey(other.path) === portablePathKey(mapped),
    );
    for (const relPath of new Set(livedIn ? [folder.path] : [mapped, folder.path]))
      holds.fail(folder.folder_id, relPath, failure, report);
  }

  private async projectFolder(
    holds: FolderHolds,
    state: ProjectedFolders,
    verify: VerifyFolder,
    folder: { readonly folder_id: string; readonly path: string },
  ): Promise<void> {
    let mapping = state.mappings.find((entry) => entry.folder_id === folder.folder_id);
    const mapped = mapping?.rel_path;
    if (
      [folder.path, mapped].some(
        (path) =>
          path !== undefined &&
          (holds.covers(path) ||
            holds.withholdFailed(
              path,
              mapped === undefined ? undefined : { recordedAt: mapped, liveAt: folder.path },
            )),
      )
    )
      return;
    const target = this.targetBesideLinks(folder.path);
    if (target === undefined) {
      holds.hold(folder.folder_id, folder.path);
      return;
    }
    if (mapping && mapping.rel_path !== folder.path) {
      const previous = this.targetBesideLinks(mapping.rel_path);
      if (previous === undefined) {
        holds.hold(folder.folder_id, mapping.rel_path);
        holds.hold(folder.folder_id, folder.path);
        return;
      }
      let previousIdentity = this.identity(previous);
      const targetIdentity = this.identity(target);
      if (
        previousIdentity &&
        (await this.lettingGoOfLivedInFolder(state, folder, mapping, targetIdentity))
      )
        previousIdentity = undefined;
      else if (
        previousIdentity &&
        targetIdentity &&
        this.same(previousIdentity, mapping) &&
        !this.same(targetIdentity, previousIdentity)
      ) {
        await this.refuseTakingOthersContent(state, folder, mapping);
        await this.removeLeftBehind(state, verify, folder, mapping);
        previousIdentity = undefined;
      }
      if (previousIdentity === undefined && !this.same(targetIdentity, mapping)) {
        const forgotten = mapping;
        await this.transact((tx) =>
          tx.query(
            'DELETE FROM local_projected_folders WHERE binding_id = ? AND generation = ? AND binding_epoch = ? AND folder_id = ? AND rel_path = ?',
            [
              this.bindingId,
              state.binding.generation,
              state.binding.binding_epoch,
              forgotten.folder_id,
              forgotten.rel_path,
            ],
          ),
        );
        state.mappings.splice(state.mappings.indexOf(forgotten), 1);
        mapping = undefined;
      } else {
        if (previousIdentity) {
          const respelled = this.same(targetIdentity, mapping);
          if (!this.same(previousIdentity, mapping) || (targetIdentity && !respelled))
            throw new FolderRenameConflict(mapping.rel_path);
          await this.refuseTakingOthersContent(state, folder, mapping);
          await verify(folder.folder_id, folder.path);
          await tracedMkdir(dirname(target), { recursive: true });
          this.target(folder.path);
          if (
            !this.same(this.identity(this.target(mapping.rel_path)), mapping) ||
            (!respelled && this.identity(target))
          )
            throw new Error('Folder rename changed during publication');
          await tracedRename(previous, target);
        }
        const move = { folderId: folder.folder_id, from: mapping.rel_path, to: folder.path };
        const carried = await this.transact((tx) =>
          carryFolderRecords(
            tx,
            this.bindingId,
            `${this.bindingId}:${state.binding.generation}:${state.binding.binding_epoch}`,
            state.mappings,
            move,
          ),
        );
        for (const descendant of carried)
          descendant.rel_path = movedFolderPath(move, descendant.rel_path);
      }
    }
    let identity = this.identity(target);
    if (mapping && !this.same(identity, mapping)) {
      if (identity === undefined)
        throw new Error('Projected folder was removed or replaced externally');
      holds.hold(folder.folder_id, folder.path);
      return;
    }
    if (!identity) {
      await verify(folder.folder_id, folder.path);
      this.target(folder.path);
      await tracedMkdir(target, { recursive: true });
      identity = this.identity(this.target(folder.path));
    }
    if (!identity) throw new Error('Projected folder is missing');
    const { birth } = identity;
    if (mapping && mapping.birth === null && birth !== null)
      await this.transact((tx) =>
        tx.query(
          'UPDATE local_projected_folders SET birth = ? WHERE binding_id = ? AND folder_id = ? AND birth IS NULL',
          [birth, this.bindingId, folder.folder_id],
        ),
      );
    if (!mapping) {
      const recorded = identity;
      await this.transact((tx) =>
        insertProjectedFolder(tx, {
          bindingId: this.bindingId,
          generation: state.binding.generation,
          bindingEpoch: state.binding.binding_epoch,
          folderId: folder.folder_id,
          relPath: folder.path,
          identity: recorded,
        }),
      );
    }
  }

  async project(holds: FolderHolds): Promise<() => Promise<void>> {
    this.assertRoot();
    const state = await this.transact((tx) => {
      const binding = tx.query<{ generation: string; binding_epoch: number; brain_id: string }>(
        "SELECT generation, binding_epoch, brain_id FROM local_projection_bindings WHERE binding_id = ? AND state = 'active'",
        [this.bindingId],
      ).rows[0];
      if (!binding) throw new Error('Folder projection binding is not active');
      const folders = tx.query<{ folder_id: string; path: string }>(
        `${LIVE_FOLDER_PATHS} SELECT folder_id, path FROM paths ORDER BY length(path), path`,
        [binding.brain_id],
      ).rows;
      const mappings = tx.query<FolderMapping>(
        'SELECT folder_id, rel_path, device, inode, birth FROM local_projected_folders WHERE binding_id = ? AND generation = ? AND binding_epoch = ?',
        [this.bindingId, binding.generation, binding.binding_epoch],
      ).rows;
      return { binding, folders, mappings };
    });
    const verify = (folderId: string, expectedPath: string | null) =>
      this.transact((tx) => {
        const binding = tx.query<{ generation: string; binding_epoch: number }>(
          "SELECT generation, binding_epoch FROM local_projection_bindings WHERE binding_id = ? AND state = 'active'",
          [this.bindingId],
        ).rows[0];
        if (
          binding?.generation !== state.binding.generation ||
          binding.binding_epoch !== state.binding.binding_epoch
        )
          throw new Error('Folder projection binding changed');
        const current =
          tx.query<{ path: string }>(
            `WITH RECURSIVE ancestry(folder_id, parent_folder_id, path) AS (
          SELECT folder_id, parent_folder_id, name FROM folders WHERE folder_id = ? AND deleted_at IS NULL
          UNION ALL
          SELECT f.folder_id, f.parent_folder_id, f.name || '/' || ancestry.path FROM folders f
          JOIN ancestry ON ancestry.parent_folder_id = f.folder_id WHERE f.deleted_at IS NULL
        ) SELECT path FROM ancestry WHERE parent_folder_id IS NULL`,
            [folderId],
          ).rows[0]?.path ?? null;
        if (current !== expectedPath)
          throw new Error('Canonical folder changed during publication');
      });
    const mappedAt = new Set(state.mappings.map((entry) => `${entry.folder_id}/${entry.rel_path}`));
    const onDisk = (folder: { folder_id: string; path: string }): number =>
      mappedAt.has(`${folder.folder_id}/${folder.path}`) ? 0 : 1;
    const names = new Map<string, string>();
    const clashing = new Set<string>();
    for (const folder of [...state.folders].sort((a, b) => onDisk(a) - onDisk(b))) {
      const key = portablePathKey(folder.path);
      const existing = names.get(key);
      if (existing === undefined) {
        names.set(key, folder.path);
        continue;
      }
      clashing.add(folder.path);
      this.onClash(folder.path, existing);
    }
    this.failures.forgetUnless(
      (folderId) =>
        state.folders.some((folder) => folder.folder_id === folderId) ||
        state.mappings.some((mapping) => mapping.folder_id === folderId),
    );
    for (const folder of state.folders) {
      if (this.skip(folder.path) || [...clashing].some((held) => pathCovers(held, folder.path))) {
        const mapped = state.mappings.find((entry) => entry.folder_id === folder.folder_id);
        const waiting =
          this.failures.recall(folder.folder_id) ??
          (mapped !== undefined && mapped.rel_path !== folder.path
            ? this.failures.pageFailureUnder([mapped.rel_path, folder.path])
            : undefined);
        if (waiting !== undefined) this.holdFailed(holds, state, folder, waiting, false);
        continue;
      }
      try {
        await this.projectFolder(holds, state, verify, folder);
        this.failures.forget(folder.folder_id);
      } catch (error) {
        const failed = await this.failures.record(folder.folder_id, folder.path, error);
        this.holdFailed(holds, state, folder, failed, true);
      }
    }
    return async () => {
      const activeIds = new Set(state.folders.map((folder) => folder.folder_id));
      const removed = state.mappings.filter(
        (mapping) => !activeIds.has(mapping.folder_id) && !this.skip(mapping.rel_path),
      );
      removed.sort((a, b) => b.rel_path.length - a.rel_path.length);
      for (const mapping of removed) {
        const target = this.targetBesideLinks(mapping.rel_path);
        const identity = target === undefined ? undefined : this.identity(target);
        if (target !== undefined && identity) {
          const reclaimed = await this.claimedByLiveFolder(state.binding.brain_id, [
            mapping.rel_path,
          ]);
          if (!reclaimed && !this.same(identity, mapping))
            throw new Error('Deleted folder was replaced externally');
          await verify(mapping.folder_id, null);
          if (!reclaimed && !this.same(this.identity(this.target(mapping.rel_path)), mapping))
            throw new Error('Deleted folder changed during publication');
          if (!reclaimed) {
            try {
              tracedRmdirSync(target);
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code === 'ENOTEMPTY') continue;
              const failed = await this.failures.record(mapping.folder_id, mapping.rel_path, error);
              holds.fail(mapping.folder_id, mapping.rel_path, failed, true);
              continue;
            }
          }
        }
        await this.transact((tx) =>
          tx.query('DELETE FROM local_projected_folders WHERE binding_id = ? AND folder_id = ?', [
            this.bindingId,
            mapping.folder_id,
          ]),
        );
      }
    };
  }
}
