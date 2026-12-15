import { createHash, randomUUID } from 'node:crypto';
import { type BigIntStats, lstatSync, realpathSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import {
  type BrainOpenCheckFailure,
  CC1_MAX_OPEN_CHECK_FAILURES,
  createWikiEmbedResolver,
  isBrainOpenRefusedError,
  type LocalImportProgress,
} from '@inkeep/openknowledge-core';
import { localDiskNameHold } from '@inkeep/openknowledge-core/asset-naming';
import { LOCAL_BRAIN_OPEN_ERROR_CODES } from '@inkeep/openknowledge-core/brain-discovery';
import { generateResourceId } from '@inkeep/openknowledge-core/resource-ids';
import {
  LOCATOR_VERSION_CEILING,
  type LocatorVersionCeiling,
} from '@inkeep/openknowledge-core/server';
import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import {
  CustodyStore,
  FolderLock,
  FolderLockedError,
  probeContentFolderPublication,
} from '@inkeep/openknowledge-daemon';
import {
  getLogger,
  type MarkdownParseEmbedResolver,
  type PrecomputedParse,
  precomputeParse,
  stageFileContentInto,
} from '@inkeep/openknowledge-server';
import {
  extractPageIcon,
  extractPageTitle,
  foldCatalogName,
  parseDocId,
  type WriterActor,
} from '@inkeep/openknowledge-server/storage-runtime';
import { stageTextOnlyContentInto } from '@inkeep/openknowledge-server/text-only-write';
import type { BrainTransaction as ProjectTransaction } from '@inkeep/openknowledge-sqlite-storage/db/contract';
import type { NodeBrainDb as NodeProjectDb } from '@inkeep/openknowledge-sqlite-storage/db/open';
import { appendLogUpdate } from '@inkeep/openknowledge-sqlite-storage/doclog/append';
import { EMPTY_LOG_HEAD, readLogHead } from '@inkeep/openknowledge-sqlite-storage/doclog/log-state';
import { openImportWindow } from '@inkeep/openknowledge-sqlite-storage/link-tables/mirror-wait';
import {
  readBinaryPayload,
  StoredPayloadIntegrityError,
} from '@inkeep/openknowledge-sqlite-storage/persistence/payloads';
import { replayDocStateInTransaction } from '@inkeep/openknowledge-sqlite-storage/persistence/replay';
import { toDocName } from '@inkeep/openknowledge-sqlite-storage/registry/catalog/names';
import { PORTABLE_NAME_VERSION } from '@inkeep/openknowledge-sqlite-storage/registry/catalog/portable-name';
import {
  insertFolderRows,
  sqlCreateDoc,
  sqlDeleteDoc,
  sqlRenameFolder,
  sqlRestoreDoc,
} from '@inkeep/openknowledge-sqlite-storage/registry/catalog/statements';
import { HeadMirrorProjection } from '@inkeep/openknowledge-sqlite-storage/search-projection';
import * as Y from 'yjs';
import { type AssetLaneFilter, scanStorableDiskAssets } from './asset-lane.ts';
import { readBrainDirectoryIdentity } from './brain-directory-identity.ts';
import { importedSuffixForFile, inImportScope } from './document-class.ts';
import { brainFolderIdentity, type FolderIdentity } from './folder-identity.ts';
import {
  assertRootIdentity,
  countImportedDocs,
  type ImportedFile,
  InventoryChangedError,
  type InventoryFilter,
  identifyRoot,
  inventoryImportedDocs,
  LOCAL_DISK_NAME_RULES,
  NO_BYTES,
  type RootIdentity,
  settledRead,
  type UnchangedLocalFile,
} from './inventory.ts';
import {
  type BrainLocator,
  brainLocatorPath,
  isMissingPathError,
  probeBrainLocatorPublication,
  publishBrainLocator,
  readBrainLocator,
  readBrainLocatorSync,
} from './locator.ts';
import { refreshBrainSummary } from './write-brain-summary.ts';

export type { LocalImportProgress };
export type LocalImportPhase = LocalImportProgress['phase'];

export type LocalImportProgressListener = (progress: LocalImportProgress) => void;

export interface LocalImportOptions {
  readonly initialName?: string;
  readonly db: NodeProjectDb;
  readonly folder: string;
  readonly stateDir: string;
  readonly projectId: string;
  readonly bindingId: string;
  readonly generation: string;
  readonly filter: InventoryFilter;
  readonly assetFilter?: AssetLaneFilter;
  readonly ownership?: FolderLock;
  readonly projectOwnership?: FolderLock;
  readonly versionCeiling: LocatorVersionCeiling;
  readonly locatorFormatVersion: 1 | 3;
  readonly metadataRoot?: string;
  readonly writer?: WriterActor;
}

const IMPORT_COMMIT_BATCH = 32;
const IMPORT_COMMIT_BYTES = 8 * 1024 * 1024;

function decodeUtf8(bytes: Uint8Array): string {
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
}

export class BrainFolderCopyError extends Error {
  readonly code = LOCAL_BRAIN_OPEN_ERROR_CODES.folderCopy;
  readonly folder: string;
  readonly original: string;
  readonly projectId: string;
  readonly locatorPath: string;

  constructor(folder: string, original: string, brainId: string) {
    super(
      `The folder ${folder} holds the same OpenKnowledge brain as ${original}, which still exists. ` +
        `Open ${original} instead. To use ${folder} as a separate brain, delete ` +
        `${brainLocatorPath(folder)} and open it again.`,
    );
    this.name = 'BrainFolderCopyError';
    this.folder = folder;
    this.original = original;
    this.projectId = brainId;
    this.locatorPath = brainLocatorPath(folder);
  }
}

export class BrainOpenElsewhereError extends Error {
  readonly code = LOCAL_BRAIN_OPEN_ERROR_CODES.openElsewhere;
  readonly folder: string;
  readonly holderFolder: string | null;
  readonly holderPid: number;
  readonly projectId: string;

  constructor(
    folder: string,
    holderFolder: string | null,
    holderPid: number,
    brainId: string,
    options?: ErrorOptions,
  ) {
    const pid = holderPid > 0 ? ` (pid ${holderPid})` : '';
    super(
      holderFolder === null
        ? `The OpenKnowledge brain in ${folder} is already open in another OpenKnowledge process${pid}, from a folder that could not be determined. Close it there, then open ${folder} again.`
        : `The OpenKnowledge brain in ${folder} is already open from ${holderFolder}${pid}. Close it there, then open ${folder} again.`,
      options,
    );
    this.name = 'BrainOpenElsewhereError';
    this.folder = folder;
    this.holderFolder = holderFolder;
    this.holderPid = holderPid;
    this.projectId = brainId;
  }
}

export type ImportCheckFailure = Readonly<Pick<BrainOpenCheckFailure, 'file' | 'mismatch'>>;

const IMPORT_CHECK_FAILURES_NAMED = 10;

const MISMATCH_LABELS: Record<BrainOpenCheckFailure['mismatch'], string> = {
  'stored-copy': 'stored copy',
  history: 'edit history',
};

function importCheckMessage(failures: readonly ImportCheckFailure[], failureCount: number): string {
  const named = failures
    .slice(0, IMPORT_CHECK_FAILURES_NAMED)
    .map(({ file, mismatch }) => `${escapeNameForDisplay(file)} (${MISMATCH_LABELS[mismatch]})`);
  const unnamed = failureCount - named.length;
  const list = unnamed > 0 ? `${named.join(', ')} and ${unnamed} more` : named.join(', ');
  return failureCount === 1
    ? `OpenKnowledge's copy of a file doesn't match the file, so the brain did not open: ${list}. Your files on disk are unchanged.`
    : `OpenKnowledge's copies of ${failureCount} files don't match the files, so the brain did not open: ${list}. Your files on disk are unchanged.`;
}

export class ImportCheckError extends Error {
  readonly code = LOCAL_BRAIN_OPEN_ERROR_CODES.importCheckFailed;
  readonly failures: readonly [ImportCheckFailure, ...ImportCheckFailure[]];
  readonly failureCount: number;

  constructor(
    failures: readonly [ImportCheckFailure, ...ImportCheckFailure[]],
    failureCount: number,
  ) {
    super(importCheckMessage(failures, failureCount));
    this.name = 'ImportCheckError';
    this.failures = failures;
    this.failureCount = failureCount;
  }
}

type BrainIdentity = Pick<BrainLocator, 'projectId' | 'generation'>;

type RecordedFolder =
  | { readonly kind: 'holds-project'; readonly path: string }
  | {
      readonly kind:
        | 'missing'
        | 'same-path'
        | 'same-directory'
        | 'not-a-directory'
        | 'no-locator'
        | 'other-locator';
    };

function probeRecordedFolder(
  recordedPath: string,
  root: RootIdentity,
  locator: BrainIdentity,
): RecordedFolder {
  try {
    let path: string;
    let stat: BigIntStats;
    try {
      path = realpathSync(recordedPath);
      stat = lstatSync(path, { bigint: true });
    } catch (error) {
      if (isMissingPathError(error)) return { kind: 'missing' };
      throw error;
    }
    if (path === root.path) return { kind: 'same-path' };
    if (!stat.isDirectory()) return { kind: 'not-a-directory' };
    if (String(stat.dev) === root.device && String(stat.ino) === root.inode)
      return { kind: 'same-directory' };
    const claimed = readBrainLocatorSync(path, LOCATOR_VERSION_CEILING);
    if (!claimed) return { kind: 'no-locator' };
    return claimed.projectId === locator.projectId && claimed.generation === locator.generation
      ? { kind: 'holds-project', path }
      : { kind: 'other-locator' };
  } catch (error) {
    if (isBrainOpenRefusedError(error)) throw error;
    throw new Error(
      `Could not open ${root.path}: checking whether ${recordedPath}, where this brain was ` +
        `last opened, still holds it failed: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}

export function acquireBrainOwnership(
  root: RootIdentity,
  stateDir: string,
  locator: BrainIdentity,
): FolderLock {
  try {
    return FolderLock.acquireBrain({
      folder: root.path,
      stateDir,
      projectId: locator.projectId,
    });
  } catch (error) {
    if (!(error instanceof FolderLockedError)) throw error;
    let holder: RecordedFolder | undefined;
    try {
      holder =
        error.holderFolder === null
          ? undefined
          : probeRecordedFolder(error.holderFolder, root, locator);
    } catch (probeError) {
      holder = undefined;
      getLogger('local-brain').warn(
        {
          err: probeError,
          projectId: locator.projectId,
          folder: root.path,
          holderFolder: error.holderFolder,
        },
        'Could not check whether the folder holding the project is a copy; refusing the open as open elsewhere',
      );
    }
    if (holder?.kind === 'holds-project')
      throw new BrainFolderCopyError(root.path, holder.path, locator.projectId);
    throw new BrainOpenElsewhereError(
      root.path,
      error.holderFolder,
      error.holderPid,
      locator.projectId,
      { cause: error },
    );
  }
}

function folderIdentityUnder(root: string, relPath: string): FolderIdentity | null {
  let path = root;
  let stat: BigIntStats | undefined;
  for (const part of relPath.split('/')) {
    path = join(path, part);
    try {
      stat = lstatSync(path, { bigint: true });
    } catch (error) {
      if (isMissingPathError(error)) return null;
      throw error;
    }
    if (!stat.isDirectory()) return null;
  }
  return stat ? brainFolderIdentity(stat, root) : null;
}

function refreshProjectedFolders(tx: ProjectTransaction, bindingId: string, root: string): void {
  const folders = tx.query<{ folder_id: string; rel_path: string }>(
    'SELECT folder_id, rel_path FROM local_projected_folders WHERE binding_id = ?',
    [bindingId],
  ).rows;
  for (const folder of folders) {
    const identity = folderIdentityUnder(root, folder.rel_path);
    if (identity)
      tx.query(
        'UPDATE local_projected_folders SET device = ?, inode = ?, birth = ? WHERE binding_id = ? AND folder_id = ?',
        [identity.device, identity.inode, identity.birth, bindingId, folder.folder_id],
      );
  }
}

function importCustodyKey(
  bindingId: string,
  generation: string,
  docId: string,
): { workspaceId: string; docId: string } {
  return { workspaceId: `${bindingId}:${generation}:1`, docId };
}

const PROJECTED_DOC_PATH = `WITH RECURSIVE up(folder_id, path) AS (
  SELECT parent_folder_id, name FROM docs WHERE doc_id = ?
  UNION ALL
  SELECT f.parent_folder_id, f.name || '/' || up.path FROM folders f JOIN up ON f.folder_id = up.folder_id
) SELECT path FROM up WHERE folder_id IS NULL`;

interface ImportObligation {
  readonly operationId: number;
  readonly relPath: string;
}

function latestImportObligation(
  tx: ProjectTransaction,
  bindingId: string,
  docId: string,
): (ImportObligation & { readonly deleted: number; readonly pathRevision: number }) | undefined {
  const row = tx.query<{
    operation_id: number;
    rel_path: string;
    deleted: number;
    path_revision: number;
  }>(
    `SELECT operation_id, rel_path, deleted, path_revision FROM local_projection_obligations
     WHERE binding_id = ? AND doc_id = ? ORDER BY operation_id DESC LIMIT 1`,
    [bindingId, docId],
  ).rows[0];
  return row === undefined
    ? undefined
    : {
        operationId: row.operation_id,
        relPath: row.rel_path,
        deleted: row.deleted,
        pathRevision: row.path_revision,
      };
}

function mintImportObligation(
  tx: ProjectTransaction,
  binding: { readonly bindingId: string; readonly generation: string; readonly epoch: number },
  head: { readonly docId: string; readonly epoch: string; readonly seq: number },
): ImportObligation {
  const relPath = tx.query<{ path: string }>(PROJECTED_DOC_PATH, [head.docId]).rows[0]?.path;
  if (relPath === undefined) throw new Error('Imported document has no projected path');
  const previous = latestImportObligation(tx, binding.bindingId, head.docId);
  const pathRevision =
    previous === undefined
      ? 1
      : previous.relPath === relPath && previous.deleted === 0
        ? previous.pathRevision
        : previous.pathRevision + 1;
  const operationId = tx.query<{ operation_id: number }>(
    `INSERT INTO local_projection_obligations
      (binding_id, generation, binding_epoch, doc_id, epoch, seq, path_revision, rel_path, deleted)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0) RETURNING operation_id`,
    [
      binding.bindingId,
      binding.generation,
      binding.epoch,
      head.docId,
      head.epoch,
      head.seq,
      pathRevision,
      relPath,
    ],
  ).rows[0]?.operation_id;
  if (operationId === undefined) throw new Error('Import obligation was not recorded');
  return { operationId, relPath };
}

export interface ImportedPageIdentity {
  readonly title: string;
  readonly icon?: string;
  readonly size: number;
}

interface ImportRow {
  rel_path: string;
  doc_id: string;
  epoch: string;
  seq: number;
  content_hash: string;
  seen_round: string;
  deleted_at: number | null;
}

export class LocalBrainImport {
  readonly #options: LocalImportOptions;
  readonly #root: RootIdentity;
  readonly #lock: FolderLock;
  readonly #projectLock: FolderLock;
  #closed = false;
  #running = false;
  #verifiedRound: string | undefined;
  #verifiedFiles = new Map<string, { readonly docId: string; readonly file: ImportedFile }>();
  #activatedSeqs = new Map<string, number>();
  #importedPages = new Map<string, ImportedPageIdentity>();

  private constructor(
    options: LocalImportOptions,
    root: RootIdentity,
    lock: FolderLock,
    brainLock: FolderLock,
  ) {
    this.#options = options;
    this.#root = root;
    this.#lock = lock;
    this.#projectLock = brainLock;
  }

  static async open(options: LocalImportOptions): Promise<LocalBrainImport> {
    if (options.locatorFormatVersion === 3 && options.versionCeiling !== 3)
      throw new Error('A format 3 project locator needs the version ceiling raised to 3');
    const root = await identifyRoot(options.folder, options.metadataRoot);
    const lock =
      options.ownership ?? FolderLock.acquire({ folder: root.path, stateDir: options.stateDir });
    let brainLock = options.projectOwnership;
    try {
      lock.assertHeldFor(root.path);
      brainLock ??= acquireBrainOwnership(root, options.stateDir, options);
      brainLock.assertHeldFor(root.path);
      await assertRootIdentity(root);
      const locator = await readBrainLocator(root, options.versionCeiling);
      if (
        locator &&
        (locator.projectId !== options.projectId || locator.generation !== options.generation)
      ) {
        throw new Error('Project locator identity does not match');
      }
      const { birth, volumeUuid } = readBrainDirectoryIdentity(root);
      let rebound:
        | {
            readonly from: string;
            readonly reason: Exclude<RecordedFolder['kind'], 'holds-project'>;
          }
        | undefined;
      await options.db.transaction((tx) => {
        rebound = undefined;
        const existing = tx.query<{
          brain_id: string;
          generation: string;
          state: string;
          root_path: string;
        }>(
          'SELECT brain_id, generation, state, root_path FROM local_projection_bindings WHERE binding_id = ?',
          [options.bindingId],
        ).rows[0];
        if (existing) {
          if (
            existing.brain_id !== options.projectId ||
            existing.generation !== options.generation ||
            (existing.state !== 'preparing' && existing.state !== 'active')
          )
            throw new Error('Import binding identity does not match');
          if (existing.state === 'active' && !locator)
            throw new Error('Activated project locator is missing');
          const manifest = tx.query<{
            root_device: string;
            root_inode: string;
            root_volume_uuid: string | null;
            root_birth_ns: string | null;
            namespace_version: number;
          }>(
            'SELECT root_device, root_inode, root_volume_uuid, root_birth_ns, namespace_version FROM local_import_manifests WHERE binding_id = ?',
            [options.bindingId],
          ).rows[0];
          if (!manifest || manifest.namespace_version !== PORTABLE_NAME_VERSION)
            throw new Error('Import root identity does not match');
          if (
            existing.root_path === root.path &&
            manifest.root_device === root.device &&
            manifest.root_inode === root.inode
          ) {
            if (
              (manifest.root_volume_uuid === null && volumeUuid !== null) ||
              (manifest.root_birth_ns === null && birth !== null)
            ) {
              tx.query(
                'UPDATE local_import_manifests SET root_volume_uuid = COALESCE(root_volume_uuid, ?), root_birth_ns = COALESCE(root_birth_ns, ?) WHERE binding_id = ?',
                [volumeUuid, birth, options.bindingId],
              );
            }
            return;
          }
          if (!locator) throw new Error('Import root identity does not match');
          const recorded = probeRecordedFolder(existing.root_path, root, locator);
          if (recorded.kind === 'holds-project')
            throw new BrainFolderCopyError(root.path, recorded.path, options.projectId);
          tx.query('UPDATE local_projection_bindings SET root_path = ? WHERE binding_id = ?', [
            root.path,
            options.bindingId,
          ]);
          const held =
            manifest.root_inode === root.inode
              ? manifest
              : { root_volume_uuid: null, root_birth_ns: null };
          tx.query(
            `UPDATE local_import_manifests SET root_device = ?, root_inode = ?,
              root_volume_uuid = ?, root_birth_ns = ?
              WHERE binding_id = ?`,
            [
              root.device,
              root.inode,
              volumeUuid ?? held.root_volume_uuid,
              birth ?? held.root_birth_ns,
              options.bindingId,
            ],
          );
          refreshProjectedFolders(tx, options.bindingId, root.path);
          rebound = { from: existing.root_path, reason: recorded.kind };
          return;
        }
        if (locator) throw new Error('Project locator references a missing database binding');
        tx.query('INSERT INTO brains (brain_id, name) VALUES (?, ?)', [
          options.projectId,
          options.initialName ?? (basename(root.path) || root.path),
        ]);
        tx.query(
          `INSERT INTO local_projection_bindings (binding_id, brain_id, generation, binding_epoch, state, root_path)
          VALUES (?, ?, ?, 1, 'preparing', ?)`,
          [options.bindingId, options.projectId, options.generation, root.path],
        );
        tx.query(
          `INSERT INTO local_import_manifests (binding_id, root_device, root_inode, root_volume_uuid, root_birth_ns, namespace_version, inventory_round)
          VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [
            options.bindingId,
            root.device,
            root.inode,
            volumeUuid,
            birth,
            PORTABLE_NAME_VERSION,
            randomUUID(),
          ],
        );
      });
      await refreshBrainSummary(options.db, options.bindingId);
      if (rebound !== undefined)
        getLogger('local-brain').info(
          {
            projectId: options.projectId,
            previousRoot: rebound.from,
            root: root.path,
            recordedFolder: rebound.reason,
          },
          'Rebound the local project to the folder it was opened from',
        );
      const importer = new LocalBrainImport(options, root, lock, brainLock);
      if (locator) await importer.#finishActivation();
      return importer;
    } catch (error) {
      brainLock?.release();
      lock.release();
      throw error;
    }
  }

  async stage(onProgress?: LocalImportProgressListener): Promise<number> {
    return this.#exclusive(async () => {
      onProgress?.({ phase: 'scanning', done: 0, total: 0 });
      let total = 0;
      if (await readBrainLocator(this.#root, this.#options.versionCeiling)) {
        await this.#finishActivation();
        throw new Error('Activated projects require file intake, not re-import');
      }
      await probeBrainLocatorPublication(this.#root);
      await assertRootIdentity(this.#root);
      await probeContentFolderPublication(this.#root.path);
      const { db, bindingId } = this.#options;
      const manifest = (
        await db.query<{ inventory_round: string; verified_round: string | null }>(
          'SELECT inventory_round, verified_round FROM local_import_manifests WHERE binding_id = ?',
          [bindingId],
        )
      ).rows[0];
      if (!manifest) throw new Error('Import manifest is missing');
      const round = manifest.verified_round === null ? manifest.inventory_round : randomUUID();
      this.#verifiedRound = undefined;
      await db.transaction((tx) => {
        this.#assertPreparing(tx);
        tx.query(
          'UPDATE local_import_manifests SET inventory_round = ?, verified_round = NULL WHERE binding_id = ?',
          [round, bindingId],
        );
      });
      let count = 0;
      const embedsFor = await this.#diskEmbedResolver();
      const window: {
        file: ImportedFile;
        embeds: MarkdownParseEmbedResolver | undefined;
        parse: Promise<PrecomputedParse | undefined>;
      }[] = [];
      let windowBytes = 0;
      const commitNext = async (): Promise<void> => {
        const batch = window.splice(0, window.length);
        windowBytes = 0;
        if (batch.length === 0) return;
        const precomputed = await Promise.all(batch.map((next) => next.parse));
        await db.transaction((tx) => {
          for (const [index, next] of batch.entries())
            this.#capture(tx, next.file, round, precomputed[index], next.embeds);
        });
        for (let index = 0; index < batch.length; index++) {
          count++;
          onProgress?.({ phase: 'importing', done: count, total: Math.max(total, count) });
        }
        await setImmediate();
      };
      const liveRows = async () =>
        (
          await db.query<{ rel_path: string; content_hash: string; seen_round: string }>(
            `SELECT f.rel_path, f.content_hash, f.seen_round FROM local_import_files f
             JOIN docs d ON d.doc_id = f.doc_id
             WHERE f.binding_id = ? AND d.deleted_at IS NULL`,
            [bindingId],
          )
        ).rows;
      let live = await liveRows();
      if (await this.#adoptRespelledFoldersOnDisk(live.map((row) => row.rel_path)))
        live = await liveRows();
      const owned = new Set(live.map((row) => row.rel_path));
      if (onProgress) total = await countImportedDocs(this.#root, this.#options.filter, owned);
      const captured = new Set(
        live
          .filter((row) => row.seen_round === round)
          .map((row) => `${row.content_hash}${row.rel_path}`),
      );
      const walked = new Set<string>();
      this.#importedPages = new Map();
      for await (const file of inventoryImportedDocs(this.#root, this.#options.filter, {
        isStored: storedIn(owned),
      })) {
        if (file.shadowed || !inImportScope(file, owned.has(file.relPath))) continue;
        walked.add(file.relPath);
        const docName = toDocName(file.relPath);
        const content = decodeUtf8(file.bytes);
        const icon = extractPageIcon(content);
        this.#importedPages.set(docName, {
          title: extractPageTitle(content, docName),
          size: file.bytes.byteLength,
          ...(icon === undefined ? {} : { icon }),
        });
        if (captured.has(`${file.contentHash}${file.relPath}`)) continue;
        const embeds = embedsFor?.(docName);
        window.push({
          file,
          embeds,
          parse:
            file.docClass === 'markdown'
              ? precomputeParse(content, embeds, 0).catch(() => undefined)
              : Promise.resolve(undefined),
        });
        windowBytes += file.bytes.byteLength;
        if (window.length >= IMPORT_COMMIT_BATCH || windowBytes >= IMPORT_COMMIT_BYTES)
          await commitNext();
      }
      await commitNext();
      await db.transaction((tx) => {
        this.#assertPreparing(tx);
        const deletedAt = Date.now();
        const removed = tx.query<{ doc_id: string; rel_path: string }>(
          `SELECT d.doc_id, f.rel_path FROM docs d
           JOIN local_import_files f ON f.doc_id = d.doc_id
           WHERE f.binding_id = ? AND d.deleted_at IS NULL`,
          [bindingId],
        ).rows;
        for (const removedDoc of removed)
          if (!walked.has(removedDoc.rel_path))
            sqlDeleteDoc(
              { brainId: this.#options.projectId, now: () => deletedAt },
              tx,
              parseDocId(removedDoc.doc_id),
              undefined,
              undefined,
              null,
            );
      });
      return count;
    });
  }

  async verify(onProgress?: LocalImportProgressListener, signal?: AbortSignal): Promise<void> {
    await this.#exclusive(() => this.#verify(onProgress, signal));
  }

  async activate(
    beforePublish?: () => Promise<void>,
    onProgress?: LocalImportProgressListener,
  ): Promise<void> {
    await this.#exclusive(async () => {
      if (await readBrainLocator(this.#root, this.#options.versionCeiling)) {
        await this.#finishActivation();
        return;
      }
      const round = (
        await this.#options.db.query<{ inventory_round: string }>(
          'SELECT inventory_round FROM local_import_manifests WHERE binding_id = ?',
          [this.#options.bindingId],
        )
      ).rows[0]?.inventory_round;
      if (beforePublish !== undefined || round === undefined || this.#verifiedRound !== round)
        await this.#verify(onProgress);
      if (beforePublish) {
        await beforePublish();
        await this.#verify(onProgress);
      }
      onProgress?.({ phase: 'activating', done: 0, total: 0 });
      const { projectId: brainId, generation } = this.#options;
      await publishBrainLocator(
        this.#root,
        { formatVersion: this.#options.locatorFormatVersion, projectId: brainId, generation },
        this.#options.versionCeiling,
      );
      await this.#finishActivation();
    });
  }

  async #finishActivation(): Promise<void> {
    const locator = await readBrainLocator(this.#root, this.#options.versionCeiling);
    if (
      !locator ||
      locator.projectId !== this.#options.projectId ||
      locator.generation !== this.#options.generation
    ) {
      throw new Error('Verified project locator is required for activation');
    }
    const { db, bindingId, generation } = this.#options;
    const activated = await db.transaction((tx) => {
      if (
        tx.query(
          "SELECT binding_id FROM local_projection_bindings WHERE binding_id = ? AND state = 'active' AND generation = ?",
          [bindingId, generation],
        ).rows.length === 1
      )
        return false;
      this.#assertPreparing(tx);
      const verified = tx.query(
        'SELECT binding_id FROM local_import_manifests WHERE binding_id = ? AND inventory_round = verified_round',
        [bindingId],
      );
      if (verified.rows.length !== 1) throw new Error('Import is not verified');
      tx.query("UPDATE local_projection_bindings SET state = 'active' WHERE binding_id = ?", [
        bindingId,
      ]);
      const tickets = tx.query<{
        operation_id: number;
        doc_id: string;
        rel_path: string;
        deleted: number;
      }>(
        'SELECT operation_id, doc_id, rel_path, deleted FROM local_projection_obligations WHERE binding_id = ? AND settled_at IS NULL ORDER BY operation_id',
        [bindingId],
      ).rows;
      const custody = CustodyStore.fromTransaction(tx);
      const activated = new Map<string, number>();
      for (const ticket of tickets) {
        if (ticket.deleted) activated.delete(ticket.doc_id);
        else {
          const key = importCustodyKey(bindingId, generation, ticket.doc_id);
          const base = custody.readBase(key);
          if (!base) throw new Error('Verified import has no durable custody');
          if ((custody.readReplicaSeq(key) ?? 0) < ticket.operation_id) {
            const replica = custody.readReplica(key);
            if (!replica) throw new Error('Verified import has no durable custody');
            custody.commit({
              key,
              seq: ticket.operation_id,
              replicaUpdate: replica.updateBytes,
              baseBytes: base.baseBytes,
              mapping: { ...custody.readMapping(key), relPath: ticket.rel_path },
            });
            activated.set(ticket.doc_id, ticket.operation_id);
          } else activated.set(ticket.doc_id, base.seq);
        }
        tx.query('UPDATE local_projection_obligations SET settled_at = ? WHERE operation_id = ?', [
          Date.now(),
          ticket.operation_id,
        ]);
      }
      openImportWindow(tx);
      this.#activatedSeqs = activated;
      return true;
    });
    if (activated) await refreshBrainSummary(db, bindingId);
  }

  takeVerifiedFiles(): readonly UnchangedLocalFile[] {
    const files = [...this.#verifiedFiles.values()].flatMap(({ docId, file }) => {
      const baseSeq = this.#activatedSeqs.get(docId);
      return baseSeq === undefined ? [] : [{ docId, baseSeq, file }];
    });
    this.#verifiedFiles = new Map();
    this.#activatedSeqs = new Map();
    return files;
  }

  takeImportedPages(): ReadonlyMap<string, ImportedPageIdentity> {
    const pages = this.#importedPages;
    this.#importedPages = new Map();
    return pages;
  }

  close(): void {
    if (this.#running) throw new Error('Cannot close an import during an operation');
    if (this.#closed) return;
    this.#closed = true;
    this.#projectLock.release();
    this.#lock.release();
  }

  async #exclusive<T>(body: () => Promise<T>): Promise<T> {
    if (this.#closed || this.#running) throw new Error('Import is closed or already running');
    this.#running = true;
    try {
      return await body();
    } finally {
      this.#running = false;
    }
  }

  #assertPreparing(tx: ProjectTransaction): number {
    const binding = tx.query<{ binding_epoch: number }>(
      "SELECT binding_epoch FROM local_projection_bindings WHERE binding_id = ? AND state = 'preparing' AND generation = ?",
      [this.#options.bindingId, this.#options.generation],
    ).rows[0];
    if (binding === undefined) throw new Error('Import is no longer preparing');
    return binding.binding_epoch;
  }

  async #diskEmbedResolver(): Promise<
    ((sourcePath: string) => MarkdownParseEmbedResolver) | undefined
  > {
    const filter = this.#options.assetFilter;
    if (!filter) return undefined;
    const found = await scanStorableDiskAssets(this.#root.path, filter);
    const resolveEmbed = createWikiEmbedResolver(found.keys());
    const resolveSize = (target: string, sourcePath: string): number | null => {
      const path = resolveEmbed(target, sourcePath);
      return path === null ? null : (found.get(path)?.size ?? null);
    };
    return (sourcePath) => ({ resolveEmbed, resolveSize, sourcePath });
  }

  #walkSkips(diskPath: string): boolean {
    if (localDiskNameHold(diskPath, LOCAL_DISK_NAME_RULES) !== null) return true;
    const parts = diskPath.split('/');
    return parts.some((_, index) =>
      this.#options.filter.isDirExcluded(parts.slice(0, index + 1).join('/')),
    );
  }

  async #adoptRespelledFoldersOnDisk(relPaths: readonly string[]): Promise<boolean> {
    const folders = [
      ...new Set(
        relPaths.flatMap((relPath) =>
          relPath
            .split('/')
            .slice(0, -1)
            .map((_, index, parts) => parts.slice(0, index + 1).join('/')),
        ),
      ),
    ].sort((a, b) => a.split('/').length - b.split('/').length);
    const listings = new Map<string, readonly string[] | undefined>();
    const listed = async (diskPath: string): Promise<readonly string[] | undefined> => {
      if (!listings.has(diskPath))
        listings.set(
          diskPath,
          await readdir(join(this.#root.path, diskPath), { withFileTypes: true })
            .then((entries) =>
              entries.filter((entry) => entry.isDirectory()).map(({ name }) => name),
            )
            .catch((error: unknown) => {
              if (isMissingPathError(error) || this.#walkSkips(diskPath)) return undefined;
              throw error;
            }),
        );
      return listings.get(diskPath);
    };
    const onDisk = new Map<string, string>([['', '']]);
    for (const folder of folders) {
      const cut = folder.lastIndexOf('/');
      const parent = onDisk.get(cut < 0 ? '' : folder.slice(0, cut));
      if (parent === undefined) continue;
      const name = folder.slice(cut + 1);
      const names = await listed(parent);
      const spelled = names?.includes(name)
        ? name
        : names?.find((entry) => foldCatalogName(entry) === foldCatalogName(name));
      if (spelled !== undefined)
        onDisk.set(folder, parent === '' ? spelled : `${parent}/${spelled}`);
    }
    const respelled = [...onDisk].filter(([stored, disk]) => stored !== disk);
    if (respelled.length === 0) return false;
    await this.#options.db.transaction((tx) => {
      this.#assertPreparing(tx);
      for (const [, disk] of respelled) this.#adoptRespelledFolders(tx, `${disk}/_`);
    });
    return true;
  }

  #adoptRespelledFolders(tx: ProjectTransaction, relPath: string): void {
    const { bindingId, projectId: brainId } = this.#options;
    const parts = toDocName(relPath).split('/');
    parts.pop();
    let parent: string | null = null;
    const traversed: string[] = [];
    for (const part of parts) {
      const found: { folder_id: string; name: string } | undefined = tx.query<{
        folder_id: string;
        name: string;
      }>(
        'SELECT folder_id, name FROM folders WHERE brain_id = ? AND parent_folder_id IS ? AND (name = ? OR name_fold = ?) AND deleted_at IS NULL ORDER BY name = ? DESC LIMIT 1',
        [brainId, parent, part, foldCatalogName(part), part],
      ).rows[0];
      if (found === undefined) return;
      if (found.name !== part) {
        const previous = [...traversed, found.name].join('/');
        const timestamp = Date.now();
        sqlRenameFolder({ brainId, now: () => timestamp }, tx, {
          folderId: found.folder_id,
          name: part,
          parentFolderId: parent,
          timestamp,
        });
        tx.query(
          'UPDATE local_import_files SET rel_path = ? || substr(rel_path, ?) WHERE binding_id = ? AND substr(rel_path, 1, ?) = ?',
          [
            [...traversed, part].join('/'),
            [...previous].length + 1,
            bindingId,
            [...previous].length + 1,
            `${previous}/`,
          ],
        );
      }
      traversed.push(part);
      parent = found.folder_id;
    }
  }

  #capture(
    tx: ProjectTransaction,
    file: ImportedFile,
    round: string,
    precomputed?: PrecomputedParse,
    embeds?: MarkdownParseEmbedResolver,
  ): void {
    const bindingEpoch = this.#assertPreparing(tx);
    const { bindingId, projectId: brainId, generation } = this.#options;
    this.#adoptRespelledFolders(tx, file.relPath);
    const existing = tx.query<ImportRow>(
      `SELECT f.*, d.deleted_at FROM local_import_files f
       JOIN docs d ON d.doc_id = f.doc_id
       WHERE f.binding_id = ? AND f.rel_path = ?`,
      [bindingId, file.relPath],
    ).rows[0];
    const docId = parseDocId(existing?.doc_id ?? generateResourceId('document'));
    const epoch = existing?.epoch ?? randomUUID();
    const key = importCustodyKey(bindingId, generation, docId);
    const custody = CustodyStore.fromTransaction(tx);
    custody.captureFile(
      { workspaceId: `import:${bindingId}`, docId },
      file.relPath,
      file.bytes,
      'initial-import',
    );
    if (!existing) {
      const parts = toDocName(file.relPath).split('/');
      const name = parts.pop();
      if (!name) throw new Error('Missing imported document name');
      let parent: string | null = null;
      for (const part of parts) {
        const found: { folder_id: string; name: string } | undefined = tx.query<{
          folder_id: string;
          name: string;
        }>(
          'SELECT folder_id, name FROM folders WHERE brain_id = ? AND parent_folder_id IS ? AND (name = ? OR name_fold = ?) AND deleted_at IS NULL ORDER BY name = ? DESC LIMIT 1',
          [brainId, parent, part, foldCatalogName(part), part],
        ).rows[0];
        const id: string = found?.folder_id ?? generateResourceId('folder');
        if (!found) {
          const timestamp = Date.now();
          insertFolderRows({ brainId, now: () => timestamp }, tx, [
            { folderId: id, parentFolderId: parent, name: part, createdAt: timestamp },
          ]);
        }
        parent = id;
      }
      const timestamp = Date.now();
      const suffix = importedSuffixForFile(file.relPath);
      sqlCreateDoc({ brainId, now: () => timestamp }, tx, {
        id: docId,
        currentEpoch: epoch,
        parentFolderId: parent,
        leaf: name,
        suffix,
        name: toDocName(file.relPath),
        createdAt: timestamp,
      });
    }
    if (existing !== undefined && existing.deleted_at !== null) {
      const timestamp = Date.now();
      sqlRestoreDoc({ brainId, now: () => timestamp }, tx, docId);
    }
    const changed = !existing || existing.content_hash !== file.contentHash;
    let seq = existing?.seq ?? EMPTY_LOG_HEAD;
    let obligation: ImportObligation | undefined = changed
      ? undefined
      : latestImportObligation(tx, bindingId, docId);
    if (changed) {
      const staged = new Y.Doc({ guid: docId });
      try {
        if (existing)
          replayDocStateInTransaction(tx, staged, docId, epoch, readLogHead(tx, docId, epoch));
        const content = decodeUtf8(file.bytes);
        seq = appendLogUpdate(tx, {
          docId,
          epoch,
          bytes:
            file.docClass === 'markdown'
              ? stageFileContentInto(staged, content, precomputed, embeds)
              : stageTextOnlyContentInto(staged, content),
          principal: 'file-system',
          session: `import:${bindingId}`,
          ...(this.#options.writer === undefined ? {} : { writer: this.#options.writer }),
          brainId,
          actorTimestamp: Date.now(),
        });
        HeadMirrorProjection.enqueue(tx, docId, epoch, seq, this.#options.db.now());
        const minted = mintImportObligation(
          tx,
          { bindingId, generation, epoch: bindingEpoch },
          { docId, epoch, seq },
        );
        obligation = minted;
        const stagedBefore = custody.readReplicaSeq(key) ?? 0;
        custody.commit({
          key,
          seq: stagedBefore > minted.operationId ? seq : minted.operationId,
          replicaUpdate: Y.encodeStateAsUpdate(staged),
          baseBytes: file.bytes,
          mapping: {
            relPath: minted.relPath,
            fileIdentity: `${file.device}:${file.inode}`,
            fileBirth: file.birthNs,
            contentHash: file.contentHash,
          },
        });
      } finally {
        staged.destroy();
      }
    }
    custody.commitMapping(key, custody.readReplicaSeq(key) ?? seq, {
      relPath: obligation?.relPath ?? file.relPath,
      fileIdentity: `${file.device}:${file.inode}`,
      fileBirth: file.birthNs,
      contentHash: file.contentHash,
    });
    tx.query(
      `INSERT INTO local_import_files (binding_id, rel_path, namespace_key, doc_id, epoch, seq, content_hash, seen_round)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(binding_id, rel_path) DO UPDATE SET
      doc_id = excluded.doc_id, epoch = excluded.epoch, seq = excluded.seq,
      content_hash = excluded.content_hash, seen_round = excluded.seen_round`,
      [bindingId, file.relPath, file.namespaceKey, docId, epoch, seq, file.contentHash, round],
    );
  }

  async #verify(onProgress?: LocalImportProgressListener, signal?: AbortSignal): Promise<void> {
    const { db, bindingId } = this.#options;
    const manifest = (
      await db.query<{ inventory_round: string }>(
        'SELECT inventory_round FROM local_import_manifests WHERE binding_id = ?',
        [bindingId],
      )
    ).rows[0];
    if (!manifest) throw new Error('Import manifest is missing');
    this.#verifiedRound = undefined;
    this.#verifiedFiles = new Map();
    await db.transaction((tx) => {
      this.#assertPreparing(tx);
      tx.query('UPDATE local_import_manifests SET verified_round = NULL WHERE binding_id = ?', [
        bindingId,
      ]);
    });
    const round = manifest.inventory_round;
    const total = onProgress
      ? ((
          await db.query<{ count: number }>(
            `SELECT count(*) AS count FROM local_import_files f
             JOIN docs d ON d.doc_id = f.doc_id
             WHERE f.binding_id = ? AND f.seen_round = ? AND d.deleted_at IS NULL`,
            [bindingId, round],
          )
        ).rows[0]?.count ?? 0)
      : 0;
    onProgress?.({ phase: 'verifying', done: 0, total });
    let count = 0;
    const owned = new Set(
      (
        await db.query<{ rel_path: string }>(
          `SELECT f.rel_path FROM local_import_files f JOIN docs d ON d.doc_id = f.doc_id
           WHERE f.binding_id = ? AND d.deleted_at IS NULL`,
          [bindingId],
        )
      ).rows.map((row) => row.rel_path),
    );
    const verifiedFiles = new Map<
      string,
      { readonly docId: string; readonly file: ImportedFile }
    >();
    const checked = new Set<string>();
    const failures: ImportCheckFailure[] = [];
    let failureCount = 0;
    const checkCapturedCopy = (tx: ProjectTransaction, row: ImportRow): void => {
      this.#assertPreparing(tx);
      const mismatch = capturedCopyMismatch(
        tx,
        importCustodyKey(bindingId, this.#options.generation, row.doc_id),
        row,
      );
      checked.add(row.doc_id);
      if (mismatch === undefined) return;
      failureCount++;
      if (failures.length < CC1_MAX_OPEN_CHECK_FAILURES)
        failures.push({ file: row.rel_path, mismatch });
    };
    const noteChecked = () => {
      count++;
      onProgress?.({ phase: 'verifying', done: count, total: Math.max(total, count) });
    };
    let walkCut: InventoryChangedError | undefined;
    try {
      for await (const file of inventoryImportedDocs(this.#root, this.#options.filter, {
        isStored: storedIn(owned),
      })) {
        signal?.throwIfAborted();
        if (file.shadowed) continue;
        const readSettled = settledRead(file);
        const row = await db.transaction((tx) => {
          const captured = tx.query<ImportRow>(
            `SELECT f.* FROM local_import_files f JOIN docs d ON d.doc_id = f.doc_id
             WHERE f.binding_id = ? AND f.rel_path = ? AND f.seen_round = ? AND d.deleted_at IS NULL`,
            [bindingId, file.relPath, round],
          ).rows[0];
          if (captured !== undefined) checkCapturedCopy(tx, captured);
          return captured;
        });
        if (row === undefined) continue;
        if (readSettled && row.content_hash === file.contentHash)
          verifiedFiles.set(file.relPath, {
            docId: row.doc_id,
            file: { ...file, bytes: NO_BYTES },
          });
        noteChecked();
      }
    } catch (error) {
      if (!(error instanceof InventoryChangedError)) throw error;
      walkCut = error;
    }
    const capturedRows = (
      await db.query<ImportRow>(
        `SELECT f.* FROM local_import_files f JOIN docs d ON d.doc_id = f.doc_id
         WHERE f.binding_id = ? AND f.seen_round = ? AND d.deleted_at IS NULL`,
        [bindingId, round],
      )
    ).rows;
    let checkedFromStore = 0;
    for (const row of capturedRows) {
      signal?.throwIfAborted();
      if (checked.has(row.doc_id)) continue;
      await db.transaction((tx) => checkCapturedCopy(tx, row));
      checkedFromStore++;
      noteChecked();
    }
    signal?.throwIfAborted();
    const [firstFailure, ...otherFailures] = failures;
    if (firstFailure !== undefined)
      throw new ImportCheckError([firstFailure, ...otherFailures], failureCount);
    if (walkCut !== undefined)
      getLogger('local-brain').info(
        {
          err: walkCut,
          projectId: this.#options.projectId,
          handedOver: verifiedFiles.size,
          checkedFromStore,
          captured: capturedRows.length,
        },
        'A file changed while the import was checked, so the check stopped walking the folder; the first sync reads every page it did not hand over again',
      );
    await db.transaction((tx) => {
      this.#assertPreparing(tx);
      tx.query(
        'UPDATE local_import_manifests SET verified_round = ? WHERE binding_id = ? AND inventory_round = ?',
        [manifest.inventory_round, bindingId, manifest.inventory_round],
      );
    });
    this.#verifiedRound = manifest.inventory_round;
    this.#verifiedFiles = verifiedFiles;
  }
}

function capturedCopyMismatch(
  tx: ProjectTransaction,
  key: ReturnType<typeof importCustodyKey>,
  row: ImportRow,
): ImportCheckFailure['mismatch'] | undefined {
  const base = CustodyStore.fromTransaction(tx).readBase(key);
  if (!base || createHash('sha256').update(base.baseBytes).digest('hex') !== row.content_hash)
    return 'stored-copy';
  const replay = new Y.Doc({ guid: row.doc_id });
  try {
    for (let seq = 1; seq <= row.seq; seq++) {
      let update: Buffer;
      try {
        update = readBinaryPayload(tx, 'update', { docId: row.doc_id, epoch: row.epoch, seq });
      } catch (error) {
        if (error instanceof StoredPayloadIntegrityError) return 'history';
        throw error;
      }
      try {
        Y.applyUpdate(replay, update);
      } catch {
        return 'history';
      }
    }
    return Buffer.from(replay.getText('source').toString()).equals(base.baseBytes)
      ? undefined
      : 'history';
  } finally {
    replay.destroy();
  }
}

function storedIn(
  owned: ReadonlySet<string>,
): (relPath: string, kind: 'document' | 'folder') => boolean {
  const folders = new Set(
    [...owned].flatMap((relPath) =>
      relPath
        .split('/')
        .slice(0, -1)
        .map((_, index, parts) => parts.slice(0, index + 1).join('/')),
    ),
  );
  return (relPath, kind) => (kind === 'folder' ? folders : owned).has(relPath);
}
