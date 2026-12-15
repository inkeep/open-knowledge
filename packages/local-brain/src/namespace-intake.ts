import { createHash } from 'node:crypto';
import { pathHasSecretBearingDirSegment } from '@inkeep/openknowledge-core/secret-paths';
import { CustodyStore, type DocMapping, resolveDeleteVsEdit } from '@inkeep/openknowledge-daemon';
import { stageFileContent } from '@inkeep/openknowledge-server';
import {
  type DocId,
  type DocLifetime,
  type ExecCatalogPlan,
  type ExecCatalogRequest,
  parseDocId,
  type WriterActor,
} from '@inkeep/openknowledge-server/storage-runtime';
import { stageTextOnlyContent } from '@inkeep/openknowledge-server/text-only-write';
import type { BrainStorageBundle as ProjectStorageBundle } from '@inkeep/openknowledge-sqlite-storage/brain-storage';
import type { BrainTransaction as ProjectTransaction } from '@inkeep/openknowledge-sqlite-storage/db/contract';
import { appendLogUpdate } from '@inkeep/openknowledge-sqlite-storage/doclog/append';
import { readLogHead } from '@inkeep/openknowledge-sqlite-storage/doclog/log-state';
import { replayDocStateInTransaction } from '@inkeep/openknowledge-sqlite-storage/persistence/replay';
import * as Y from 'yjs';
import {
  importedDocClassForFile,
  importedDocNameForFile,
  importedSuffixForFile,
} from './document-class.ts';
import {
  type BaselinePredicate,
  embedResolverFor,
  type LocalEmbeds,
  type LocalFileDecision,
  reconcileLocalFile,
} from './file-intake.ts';
import type { FolderIdentity } from './folder-identity.ts';
import {
  carryFolderRecords,
  type FolderMove,
  folderIdentityToRecord,
  insertProjectedFolder,
  LIVE_FOLDER_PATHS,
  movedFolderPath,
  pathCovers,
} from './folder-projector.ts';
import { type ImportedFile, recordedBirth } from './inventory.ts';

export interface LocalNamespaceBinding {
  readonly bindingId: string;
  readonly generation: string;
  readonly bindingEpoch: number;
  readonly projectId: string;
  readonly writer?: WriterActor;
}

function workspace(binding: LocalNamespaceBinding): string {
  return `${binding.bindingId}:${binding.generation}:${binding.bindingEpoch}`;
}

function renamedBirth(file: ImportedFile, original: DocMapping): string | null {
  return recordedBirth(
    { fileIdentity: `${file.device}:${file.inode}`, fileBirth: file.birthNs },
    original,
  );
}

function activeNamespaceBinding(
  tx: ProjectTransaction,
  bindingId: string,
): LocalNamespaceBinding | undefined {
  const binding = tx.query<{ generation: string; binding_epoch: number; brain_id: string }>(
    "SELECT generation, binding_epoch, brain_id FROM local_projection_bindings WHERE binding_id = ? AND state = 'active'",
    [bindingId],
  ).rows[0];
  if (binding === undefined) return undefined;
  return {
    bindingId,
    generation: binding.generation,
    bindingEpoch: binding.binding_epoch,
    projectId: binding.brain_id,
  };
}

function assertBinding(tx: ProjectTransaction, binding: LocalNamespaceBinding): void {
  if (
    !tx.query(
      `SELECT 1 FROM local_projection_bindings WHERE binding_id = ? AND generation = ?
    AND binding_epoch = ? AND brain_id = ? AND state = 'active'`,
      [binding.bindingId, binding.generation, binding.bindingEpoch, binding.projectId],
    ).rows[0]
  ) {
    throw new Error('Local namespace binding is not active');
  }
}

function liveLogHead(
  tx: ProjectTransaction,
  docId: DocId,
): { readonly epoch: string; readonly seq: number } | undefined {
  const doc = tx.query<{ current_epoch: string }>(
    'SELECT current_epoch FROM docs WHERE doc_id = ? AND deleted_at IS NULL',
    [docId],
  ).rows[0];
  return doc === undefined
    ? undefined
    : { epoch: doc.current_epoch, seq: readLogHead(tx, docId, doc.current_epoch) };
}

function request(binding: LocalNamespaceBinding): ExecCatalogRequest {
  return {
    deletedDocs: [],
    deletedFolders: [],
    renamedDocs: [],
    createdFolders: [],
    createdDocs: [],
    createdAssets: [],
    attribution: {
      actor: 'file-system',
      session: `filesync:${binding.bindingId}`,
      summary: undefined,
      ...(binding.writer === undefined ? {} : { writer: binding.writer }),
    },
  };
}

function retargetLatestProjection(
  tx: ProjectTransaction,
  bindingId: string,
  docId: string,
  relPath: string,
): number {
  const operationId = tx.query<{ operation_id: number | null }>(
    'SELECT MAX(operation_id) AS operation_id FROM local_projection_obligations WHERE binding_id = ? AND doc_id = ?',
    [bindingId, docId],
  ).rows[0]?.operation_id;
  if (operationId === undefined || operationId === null)
    throw new Error('Local file intake has no publication obligation');
  tx.query('UPDATE local_projection_obligations SET rel_path = ? WHERE operation_id = ?', [
    relPath,
    operationId,
  ]);
  return operationId;
}

type FolderChainStart = { readonly docId: string } | { readonly folderPath: string };

const CHAIN_FROM_DOC = `SELECT f.folder_id, f.parent_folder_id FROM folders f
      JOIN docs d ON d.parent_folder_id = f.folder_id
      WHERE d.doc_id = ? AND f.deleted_at IS NULL`;

const CHAIN_FROM_FOLDER = `SELECT f.folder_id, f.parent_folder_id FROM folders f
      JOIN paths ON paths.folder_id = f.folder_id WHERE paths.path = ?`;

function recordFoldersFoundOnDisk(
  tx: ProjectTransaction,
  binding: LocalNamespaceBinding,
  root: string,
  start: FolderChainStart,
): void {
  const unrecorded = tx.query<{ folder_id: string; path: string }>(
    `${LIVE_FOLDER_PATHS},
    chain(folder_id, parent_folder_id) AS (
      ${'docId' in start ? CHAIN_FROM_DOC : CHAIN_FROM_FOLDER}
      UNION ALL
      SELECT f.folder_id, f.parent_folder_id FROM folders f
      JOIN chain ON f.folder_id = chain.parent_folder_id WHERE f.deleted_at IS NULL
    )
    SELECT paths.folder_id, paths.path FROM chain JOIN paths ON paths.folder_id = chain.folder_id
    WHERE NOT EXISTS (SELECT 1 FROM local_projected_folders m WHERE m.binding_id = ?
      AND (m.folder_id = paths.folder_id
        OR (m.generation = ? AND m.binding_epoch = ? AND m.rel_path = paths.path)))
    ORDER BY length(paths.path)`,
    [
      binding.projectId,
      'docId' in start ? start.docId : start.folderPath,
      binding.bindingId,
      binding.generation,
      binding.bindingEpoch,
    ],
  ).rows;
  for (const folder of unrecorded) {
    const identity = folderIdentityToRecord(root, folder.path);
    if (identity === undefined) return;
    insertProjectedFolder(tx, {
      bindingId: binding.bindingId,
      generation: binding.generation,
      bindingEpoch: binding.bindingEpoch,
      folderId: folder.folder_id,
      relPath: folder.path,
      identity,
    });
  }
}

export function recordFoldersHolding(
  tx: ProjectTransaction,
  bindingId: string,
  workspaceId: string,
  root: string,
  relPaths: readonly string[],
): void {
  const binding = activeNamespaceBinding(tx, bindingId);
  if (binding === undefined || workspace(binding) !== workspaceId) return;
  const parents = new Set(
    relPaths.flatMap((relPath) => {
      const slash = relPath.lastIndexOf('/');
      return slash > 0 ? [relPath.slice(0, slash)] : [];
    }),
  );
  for (const folderPath of parents) recordFoldersFoundOnDisk(tx, binding, root, { folderPath });
}

export type LocalFolderCreate =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: Extract<ExecCatalogPlan, { readonly ok: false }>['reason'] | 'secret-path';
    };

export async function createLocalFolder(
  storage: Pick<ProjectStorageBundle, 'transactCanonical' | 'docRegistry'>,
  binding: LocalNamespaceBinding,
  root: string,
  path: string,
): Promise<LocalFolderCreate> {
  if (pathHasSecretBearingDirSegment(path)) return { ok: false, reason: 'secret-path' };
  return storage.docRegistry.runExecCommit(
    async (plan): Promise<LocalFolderCreate> => {
      if (!plan.ok) return { ok: false, reason: plan.reason };
      await storage.transactCanonical((tx) => {
        assertBinding(tx, binding);
        plan.sql(tx as never);
        recordFoldersFoundOnDisk(tx, binding, root, { folderPath: path });
      });
      plan.settle();
      return { ok: true };
    },
    { ...request(binding), createdFolders: [path] },
  );
}

export type LocalFileCreateClaim = 'path-changed' | 'deleted-page-file' | 'moved-page-file';

function claimedSince(
  tx: ProjectTransaction,
  binding: LocalNamespaceBinding,
  file: ImportedFile,
  obligationsSeen: number,
): LocalFileCreateClaim | undefined {
  const pathChanged = tx.query(
    'SELECT 1 FROM local_projection_obligations WHERE binding_id = ? AND operation_id > ? AND rel_path = ? LIMIT 1',
    [binding.bindingId, obligationsSeen, file.relPath],
  ).rows[0];
  if (pathChanged !== undefined) return 'path-changed';
  const identity = `${file.device}:${file.inode}`;
  const deletedPageFile = tx.query(
    'SELECT 1 FROM doc_mapping m JOIN docs d ON d.doc_id = m.doc_id WHERE m.workspace_id = ? AND m.file_identity = ? AND d.deleted_at IS NOT NULL LIMIT 1',
    [workspace(binding), identity],
  ).rows[0];
  if (deletedPageFile !== undefined) return 'deleted-page-file';
  const movedPageFile = tx.query(
    `SELECT 1 FROM doc_mapping m WHERE m.workspace_id = ? AND m.file_identity = ?
      AND (SELECT MAX(o.path_revision) FROM local_projection_obligations o
        WHERE o.binding_id = ? AND o.doc_id = m.doc_id AND o.operation_id > ?)
      > COALESCE((SELECT MAX(o.path_revision) FROM local_projection_obligations o
        WHERE o.binding_id = ? AND o.doc_id = m.doc_id AND o.operation_id <= ?), 0)
    LIMIT 1`,
    [
      workspace(binding),
      identity,
      binding.bindingId,
      obligationsSeen,
      binding.bindingId,
      obligationsSeen,
    ],
  ).rows[0];
  return movedPageFile === undefined ? undefined : 'moved-page-file';
}

export async function createLocalFile(
  storage: Pick<ProjectStorageBundle, 'transactCanonical' | 'docRegistry'>,
  binding: LocalNamespaceBinding,
  root: string,
  file: ImportedFile,
  embeds: LocalEmbeds | undefined,
  obligationsSeen: number,
): Promise<boolean | LocalFileCreateClaim> {
  const name = importedDocNameForFile(file.relPath);
  const docClass = importedDocClassForFile(file.relPath, file.bytes.length);
  if (docClass === undefined) throw new Error('Local file creation refuses a non-document file');
  return storage.docRegistry.runExecCommit(
    async (plan) => {
      if (!plan.ok) return false;
      const lineage = plan.docIds.get(name);
      if (!lineage) throw new Error('Local file creation has no catalog identity');
      const content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(file.bytes);
      const update =
        docClass === 'markdown'
          ? stageFileContent(undefined, content, undefined, embedResolverFor(embeds, file.relPath))
          : stageTextOnlyContent(undefined, content);
      const claim = await storage.transactCanonical((tx): LocalFileCreateClaim | undefined => {
        assertBinding(tx, binding);
        const since = claimedSince(tx, binding, file, obligationsSeen);
        if (since !== undefined) return since;
        plan.sql(tx as never);
        recordFoldersFoundOnDisk(tx, binding, root, { docId: lineage.id });
        appendLogUpdate(tx, {
          docId: lineage.id,
          epoch: lineage.epoch,
          bytes: update,
          principal: 'file-system',
          session: `filesync:${binding.bindingId}`,
          ...(binding.writer === undefined ? {} : { writer: binding.writer }),
          brainId: binding.projectId,
          actorTimestamp: Date.now(),
        });
        const operationId = retargetLatestProjection(
          tx,
          binding.bindingId,
          lineage.id,
          file.relPath,
        );
        const custody = CustodyStore.fromTransaction(tx);
        const key = { workspaceId: workspace(binding), docId: lineage.id };
        custody.captureFile(key, file.relPath, file.bytes, 'file-create');
        custody.commit({
          key,
          seq: operationId,
          replicaUpdate: update,
          baseBytes: file.bytes,
          mapping: {
            relPath: file.relPath,
            fileIdentity: `${file.device}:${file.inode}`,
            fileBirth: file.birthNs,
            contentHash: file.contentHash,
          },
        });
        tx.query(
          `UPDATE local_projection_obligations SET superseded_by = ? WHERE binding_id = ? AND doc_id = ?
        AND operation_id < ? AND settled_at IS NULL AND superseded_by IS NULL`,
          [operationId, binding.bindingId, lineage.id, operationId],
        );
        return undefined;
      });
      if (claim !== undefined) return claim;
      plan.settle();
      return true;
    },
    {
      ...request(binding),
      createdDocs: [{ name, suffix: importedSuffixForFile(file.relPath) }],
    },
  );
}

export async function adoptRecreatedFolder(
  storage: Pick<ProjectStorageBundle, 'transactCanonical'>,
  binding: LocalNamespaceBinding,
  folder: FolderIdentity & { readonly folder_id: string; readonly rel_path: string },
  current: FolderIdentity,
): Promise<void> {
  await storage.transactCanonical((tx) => {
    assertBinding(tx, binding);
    tx.query(
      `UPDATE local_projected_folders SET device = ?, inode = ?, birth = ?
      WHERE binding_id = ? AND generation = ? AND binding_epoch = ? AND folder_id = ? AND rel_path = ?
        AND device = ? AND inode = ? AND birth IS ?`,
      [
        current.device,
        current.inode,
        current.birth,
        binding.bindingId,
        binding.generation,
        binding.bindingEpoch,
        folder.folder_id,
        folder.rel_path,
        folder.device,
        folder.inode,
        folder.birth,
      ],
    );
  });
}

const LIVE_SUBTREE = `subtree(folder_id) AS (
  SELECT folder_id FROM folders WHERE folder_id = ? AND deleted_at IS NULL
  UNION ALL
  SELECT f.folder_id FROM folders f JOIN subtree ON f.parent_folder_id = subtree.folder_id
  WHERE f.deleted_at IS NULL
)`;

function releaseDiskCustodyUnder(
  tx: ProjectTransaction,
  binding: LocalNamespaceBinding,
  folderId: string,
): void {
  tx.query(
    `WITH RECURSIVE ${LIVE_SUBTREE}
    DELETE FROM asset_custody WHERE workspace_id = ? AND asset_id IN (
      SELECT a.asset_id FROM assets a JOIN subtree ON a.parent_folder_id = subtree.folder_id
      WHERE a.deleted_at IS NULL)`,
    [folderId, workspace(binding)],
  );
  tx.query(
    `${LIVE_FOLDER_PATHS}, ${LIVE_SUBTREE}
    DELETE FROM symlink_custody WHERE workspace_id = ? AND rel_path IN (
      SELECT paths.path || '/' || s.name FROM symlinks s
      JOIN subtree ON s.parent_folder_id = subtree.folder_id
      JOIN paths ON paths.folder_id = s.parent_folder_id
      WHERE s.deleted_at IS NULL)`,
    [binding.projectId, folderId, workspace(binding)],
  );
  tx.query(
    `WITH RECURSIVE ${LIVE_SUBTREE}
    DELETE FROM local_projected_folders
    WHERE binding_id = ? AND generation = ? AND binding_epoch = ?
      AND folder_id IN (SELECT folder_id FROM subtree)`,
    [folderId, binding.bindingId, binding.generation, binding.bindingEpoch],
  );
}

function liveFolderPath(tx: ProjectTransaction, folderId: string): string | undefined {
  return tx.query<{ path: string }>(
    `WITH RECURSIVE ancestry(folder_id, parent_folder_id, path) AS (
      SELECT folder_id, parent_folder_id, name FROM folders WHERE folder_id = ? AND deleted_at IS NULL
      UNION ALL
      SELECT f.folder_id, f.parent_folder_id, f.name || '/' || ancestry.path FROM folders f
      JOIN ancestry ON ancestry.parent_folder_id = f.folder_id WHERE f.deleted_at IS NULL
    ) SELECT path FROM ancestry WHERE parent_folder_id IS NULL`,
    [folderId],
  ).rows[0]?.path;
}

function folderStillRemovable(
  tx: ProjectTransaction,
  folder: { readonly folder_id: string; readonly path: string },
): boolean {
  if (liveFolderPath(tx, folder.folder_id) !== folder.path) return false;
  return (
    tx.query(
      `WITH RECURSIVE ${LIVE_SUBTREE} SELECT 1 FROM docs d JOIN subtree ON d.parent_folder_id = subtree.folder_id
      WHERE d.deleted_at IS NULL LIMIT 1`,
      [folder.folder_id],
    ).rows.length === 0
  );
}

async function dropRemovedLocalAssetsUnder(
  storage: Pick<ProjectStorageBundle, 'transactCanonical' | 'docRegistry'>,
  binding: LocalNamespaceBinding,
  folder: { readonly folder_id: string; readonly path: string },
): Promise<boolean> {
  const folderPath = folder.path;
  const assets = storage.docRegistry
    .folderGraph()
    .filter((entry) => entry.path === folderPath || entry.path.startsWith(`${folderPath}/`))
    .flatMap((entry) =>
      (entry.assets ?? []).flatMap(({ path, assetId }) =>
        assetId === undefined ? [] : [{ path, assetId }],
      ),
    );
  if (assets.length === 0) return true;
  return storage.docRegistry.runExecCommit(
    async (plan) => {
      if (!plan.ok) return false;
      const accepted = await storage.transactCanonical((tx) => {
        assertBinding(tx, binding);
        if (!folderStillRemovable(tx, folder)) return false;
        for (const asset of assets)
          tx.query('DELETE FROM asset_custody WHERE workspace_id = ? AND asset_id = ?', [
            workspace(binding),
            asset.assetId,
          ]);
        plan.sql(tx as never);
        return true;
      });
      if (accepted) plan.settle();
      return accepted;
    },
    { ...request(binding), deletes: 'none', deletedAssets: assets.map((asset) => asset.path) },
  );
}

export async function deleteEmptyLocalFolder(
  storage: Pick<ProjectStorageBundle, 'transactCanonical' | 'docRegistry'>,
  binding: LocalNamespaceBinding,
  folder: { readonly folder_id: string; readonly path: string },
  joined: NonNullable<ExecCatalogRequest['joinedRemovals']>,
): Promise<boolean> {
  if (!(await dropRemovedLocalAssetsUnder(storage, binding, folder))) return false;
  return storage.docRegistry.runExecCommit(
    async (plan) => {
      if (!plan.ok) return false;
      const accepted = await storage.transactCanonical((tx) => {
        assertBinding(tx, binding);
        if (!folderStillRemovable(tx, folder)) return false;
        releaseDiskCustodyUnder(tx, binding, folder.folder_id);
        plan.sql(tx as never);
        return true;
      });
      if (accepted) plan.settle();
      return accepted;
    },
    {
      ...request(binding),
      deletes: 'trash',
      deletedFolders: [folder.path],
      joinedRemovals: joined,
    },
  );
}

export interface LocalFolderRename {
  readonly docs: readonly {
    readonly from: string;
    readonly to: string;
    readonly moved: DocLifetime;
  }[];
  readonly assets: readonly { readonly fromPath: string; readonly toPath: string }[];
}

export async function renameLocalFolder(
  storage: Pick<ProjectStorageBundle, 'transactCanonical' | 'docRegistry'>,
  binding: LocalNamespaceBinding,
  move: FolderMove,
): Promise<LocalFolderRename | undefined> {
  const assets = storage.docRegistry
    .folderGraph()
    .filter((entry) => pathCovers(move.from, entry.path))
    .flatMap((entry) => entry.assets ?? [])
    .map(({ path }) => ({ fromPath: path, toPath: movedFolderPath(move, path) }));
  return storage.docRegistry.runExecCommit(
    async (plan): Promise<LocalFolderRename | undefined> => {
      if (!plan.ok) return undefined;
      const accepted = await storage.transactCanonical((tx) => {
        assertBinding(tx, binding);
        if (liveFolderPath(tx, move.folderId) !== move.from) return false;
        const before =
          tx.query<{ operation_id: number | null }>(
            'SELECT MAX(operation_id) AS operation_id FROM local_projection_obligations WHERE binding_id = ?',
            [binding.bindingId],
          ).rows[0]?.operation_id ?? 0;
        plan.sql(tx as never);
        for (const { doc_id } of tx.query<{ doc_id: string }>(
          'SELECT DISTINCT doc_id FROM local_projection_obligations WHERE binding_id = ? AND operation_id > ?',
          [binding.bindingId, before],
        ).rows)
          supersedeOlderObligations(tx, binding.bindingId, doc_id);
        const records = tx.query<{ folder_id: string; rel_path: string }>(
          'SELECT folder_id, rel_path FROM local_projected_folders WHERE binding_id = ? AND generation = ? AND binding_epoch = ?',
          [binding.bindingId, binding.generation, binding.bindingEpoch],
        ).rows;
        carryFolderRecords(tx, binding.bindingId, workspace(binding), records, move);
        return true;
      });
      if (!accepted) return undefined;
      const { movedDocs } = plan.settle();
      return {
        docs: movedDocs.flatMap(({ from, to }) => {
          const lineage = plan.docIds.get(to);
          return lineage === undefined
            ? []
            : [{ from, to, moved: { docId: lineage.id, epoch: lineage.epoch } }];
        }),
        assets,
      };
    },
    { ...request(binding), renamedFolders: [{ from: move.from, to: move.to }] },
  );
}

type LocalFileDeletion =
  | { readonly kind: 'deleted'; readonly removed: DocLifetime }
  | 'kept'
  | false;

export interface LocalFileRename {
  readonly decision: LocalFileDecision | { readonly kind: 'held' };
  readonly moved: DocLifetime;
  readonly adopted: boolean;
}

export type RenamedFileContent =
  | { readonly intake: 'take-in'; readonly embeds: LocalEmbeds | undefined }
  | { readonly intake: 'held' };

function renamedContentDecision(
  tx: ProjectTransaction,
  content: RenamedFileContent,
  proposal: Parameters<typeof reconcileLocalFile>[1],
): LocalFileRename['decision'] {
  return content.intake === 'held'
    ? { kind: 'held' }
    : reconcileLocalFile(tx, proposal, content.embeds);
}

async function keepLocalDocument(
  storage: Pick<ProjectStorageBundle, 'transactCanonical'>,
  binding: LocalNamespaceBinding,
  docId: string,
): Promise<'kept'> {
  await storage.transactCanonical((tx) => {
    assertBinding(tx, binding);
    CustodyStore.fromTransaction(tx).clearConflicts({ workspaceId: workspace(binding), docId });
  });
  return 'kept';
}

function supersedeOlderObligations(tx: ProjectTransaction, bindingId: string, docId: string): void {
  tx.query(
    `UPDATE local_projection_obligations SET superseded_by =
  (SELECT MAX(operation_id) FROM local_projection_obligations WHERE binding_id = ? AND doc_id = ?)
  WHERE binding_id = ? AND doc_id = ? AND settled_at IS NULL AND superseded_by IS NULL
  AND operation_id < (SELECT MAX(operation_id) FROM local_projection_obligations WHERE binding_id = ? AND doc_id = ?)`,
    [bindingId, docId, bindingId, docId, bindingId, docId],
  );
}

function commitLocalRemoval(
  tx: ProjectTransaction,
  plan: { sql(tx: never): void },
  binding: LocalNamespaceBinding,
  mapping: { readonly doc_id: string; readonly rel_path: string },
  baseBytes: Uint8Array,
): void {
  const key = { workspaceId: workspace(binding), docId: mapping.doc_id };
  const custody = CustodyStore.fromTransaction(tx);
  plan.sql(tx as never);
  supersedeOlderObligations(tx, binding.bindingId, mapping.doc_id);
  const deletion = tx.query<{ operation_id: number; deleted: number }>(
    `SELECT operation_id, deleted FROM local_projection_obligations WHERE binding_id = ? AND doc_id = ?
  ORDER BY operation_id DESC LIMIT 1`,
    [binding.bindingId, mapping.doc_id],
  ).rows[0];
  if (!deletion?.deleted) throw new Error('Local file deletion has no publication obligation');
  tx.query(
    'UPDATE local_projection_obligations SET settled_at = ? WHERE operation_id = ? AND settled_at IS NULL',
    [Date.now(), deletion.operation_id],
  );
  custody.commitDeletion(
    key,
    {
      relPath: mapping.rel_path,
      contentHash: createHash('sha256').update(baseBytes).digest('hex'),
    },
    deletion.operation_id,
  );
  custody.clearConflicts(key);
}

export async function deleteLocalFile(
  storage: Pick<ProjectStorageBundle, 'transactCanonical' | 'docRegistry'>,
  binding: LocalNamespaceBinding,
  mapping: { readonly doc_id: string; readonly rel_path: string },
  removal: {
    readonly rendersAsBaseline?: BaselinePredicate;
    readonly deletes: NonNullable<ExecCatalogRequest['deletes']>;
  },
): Promise<LocalFileDeletion> {
  const { rendersAsBaseline } = removal;
  const docId = parseDocId(mapping.doc_id);
  const name = storage.docRegistry.nameForId(docId);
  if (name === undefined) return false;
  if (name !== importedDocNameForFile(mapping.rel_path))
    return keepLocalDocument(storage, binding, mapping.doc_id);
  return storage.docRegistry.runExecCommit<LocalFileDeletion>(
    async (plan) => {
      if (!plan.ok) return false;
      const outcome = await storage.transactCanonical((tx): LocalFileDeletion => {
        assertBinding(tx, binding);
        const key = { workspaceId: workspace(binding), docId: mapping.doc_id };
        const custody = CustodyStore.fromTransaction(tx);
        const base = custody.readBase(key);
        const head = liveLogHead(tx, docId);
        if (!base || !head) return false;
        const document = new Y.Doc();
        try {
          replayDocStateInTransaction(tx, document, docId, head.epoch, head.seq);
          const canonical = document.getText('source').toString();
          const original = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
            base.baseBytes,
          );
          if (
            resolveDeleteVsEdit(original, canonical).kind === 'keep' &&
            rendersAsBaseline?.(mapping.rel_path, original, canonical) !== true
          ) {
            custody.clearConflicts(key);
            return 'kept';
          }
          commitLocalRemoval(tx, plan, binding, mapping, base.baseBytes);
          return { kind: 'deleted', removed: { docId, epoch: head.epoch } };
        } finally {
          document.destroy();
        }
      });
      if (outcome !== 'kept' && outcome !== false) plan.settle();
      return outcome;
    },
    { ...request(binding), deletes: removal.deletes, deletedDocs: [name] },
  );
}

export function retireLocalFile(
  storage: Pick<ProjectStorageBundle, 'transactCanonical' | 'docRegistry'>,
  binding: LocalNamespaceBinding,
  mapping: { readonly doc_id: string; readonly rel_path: string },
): Promise<LocalFileDeletion> {
  return deleteLocalFile(storage, binding, mapping, {
    rendersAsBaseline: () => true,
    deletes: 'none',
  });
}

export async function releaseLocalTextDocument(
  storage: Pick<ProjectStorageBundle, 'transactCanonical' | 'docRegistry'>,
  binding: LocalNamespaceBinding,
  mapping: { readonly doc_id: string; readonly rel_path: string },
): Promise<DocLifetime | false> {
  const docId = parseDocId(mapping.doc_id);
  const name = storage.docRegistry.nameForId(docId);
  if (name === undefined || name !== mapping.rel_path) return false;
  return storage.docRegistry.runExecCommit<DocLifetime | false>(
    async (plan) => {
      if (!plan.ok) return false;
      const released = await storage.transactCanonical((tx): DocLifetime | false => {
        assertBinding(tx, binding);
        const base = CustodyStore.fromTransaction(tx).readBase({
          workspaceId: workspace(binding),
          docId: mapping.doc_id,
        });
        const head = liveLogHead(tx, docId);
        if (!base || !head) return false;
        commitLocalRemoval(tx, plan, binding, mapping, base.baseBytes);
        return { docId, epoch: head.epoch };
      });
      if (released) plan.settle();
      return released;
    },
    { ...request(binding), deletes: 'none', deletedDocs: [name] },
  );
}

function adoptLocalRename(
  storage: Pick<ProjectStorageBundle, 'transactCanonical'>,
  binding: LocalNamespaceBinding,
  mapping: { readonly doc_id: string; readonly rel_path: string },
  file: ImportedFile,
  content: RenamedFileContent,
): Promise<LocalFileRename> {
  const docId = parseDocId(mapping.doc_id);
  return storage.transactCanonical((tx) => {
    assertBinding(tx, binding);
    const key = { workspaceId: workspace(binding), docId: mapping.doc_id };
    const custody = CustodyStore.fromTransaction(tx);
    const original = custody.readMapping(key);
    const base = custody.readBase(key);
    if (!original || !base || original.relPath !== mapping.rel_path)
      throw new Error('Rename custody changed');
    const head = liveLogHead(tx, docId);
    if (!head) throw new Error('Rename document changed');
    custody.captureFile(key, file.relPath, file.bytes, 'file-rename');
    custody.commitMapping(key, base.seq, {
      ...original,
      relPath: file.relPath,
      fileIdentity: `${file.device}:${file.inode}`,
      fileBirth: renamedBirth(file, original),
    });
    const decision = renamedContentDecision(tx, content, {
      ...binding,
      docId,
      relPath: file.relPath,
      bytes: file.bytes,
      fileIdentity: `${file.device}:${file.inode}`,
      fileBirth: file.birthNs,
      expectedHead: head,
    });
    return { decision, moved: { docId, epoch: head.epoch }, adopted: true };
  });
}

export function adoptUnwrittenPage(
  storage: Pick<ProjectStorageBundle, 'transactCanonical'>,
  binding: LocalNamespaceBinding,
  docId: DocId,
  file: ImportedFile,
  embeds: LocalEmbeds | undefined,
): Promise<LocalFileDecision | undefined> {
  return storage.transactCanonical((tx) => {
    assertBinding(tx, binding);
    const key = { workspaceId: workspace(binding), docId };
    const custody = CustodyStore.fromTransaction(tx);
    if (
      custody.readMapping(key) !== null ||
      custody.readBase(key) !== null ||
      custody
        .listPublications(key.workspaceId)
        .some(
          ({ key: owner, record }) =>
            owner.docId === docId ||
            record.relPath === file.relPath ||
            record.sourceRemoval?.relPath === file.relPath,
        )
    )
      return undefined;
    const head = liveLogHead(tx, docId);
    if (!head) return undefined;
    const operation = tx.query<{ operation_id: number }>(
      `SELECT operation_id FROM local_projection_obligations
      WHERE binding_id = ? AND generation = ? AND binding_epoch = ? AND doc_id = ? AND epoch = ? AND seq = ?
      ORDER BY operation_id DESC LIMIT 1`,
      [binding.bindingId, binding.generation, binding.bindingEpoch, docId, head.epoch, head.seq],
    ).rows[0];
    if (!operation) return undefined;
    const page = new Y.Doc();
    try {
      replayDocStateInTransaction(tx, page, docId, head.epoch, head.seq);
      const text = page.getText('source').toString();
      const holdsTheFile = Buffer.from(text).equals(file.bytes);
      const deletion = custody.latestTombstoneAt(key, file.relPath);
      const lastWrittenBeforeDeletion = deletion?.contentHash === file.contentHash;
      if (text.length > 0 && !holdsTheFile && !lastWrittenBeforeDeletion) return undefined;
      custody.commit({
        key,
        seq: operation.operation_id,
        replicaUpdate: Y.encodeStateAsUpdate(page),
        baseBytes: holdsTheFile || lastWrittenBeforeDeletion ? file.bytes : new Uint8Array(),
        mapping: {
          relPath: file.relPath,
          fileIdentity: `${file.device}:${file.inode}`,
          fileBirth: file.birthNs,
        },
      });
      if (holdsTheFile) custody.clearConflicts(key);
    } finally {
      page.destroy();
    }
    return reconcileLocalFile(
      tx,
      {
        ...binding,
        docId,
        relPath: file.relPath,
        bytes: file.bytes,
        fileIdentity: `${file.device}:${file.inode}`,
        fileBirth: file.birthNs,
        expectedHead: head,
      },
      embeds,
    );
  });
}

export async function renameLocalFile(
  storage: Pick<ProjectStorageBundle, 'transactCanonical' | 'docRegistry'>,
  binding: LocalNamespaceBinding,
  root: string,
  mapping: { readonly doc_id: string; readonly rel_path: string },
  file: ImportedFile,
  content: RenamedFileContent,
): Promise<LocalFileRename | 'diverged' | false> {
  const docId = parseDocId(mapping.doc_id);
  const from = storage.docRegistry.nameForId(docId);
  if (from === undefined) return false;
  if (from !== importedDocNameForFile(mapping.rel_path))
    return storage.docRegistry.pathForId(docId) === file.relPath
      ? adoptLocalRename(storage, binding, mapping, file, content)
      : 'diverged';
  return storage.docRegistry.runExecCommit(
    async (plan) => {
      if (!plan.ok) return false;
      const outcome = await storage.transactCanonical((tx): LocalFileRename => {
        assertBinding(tx, binding);
        const key = { workspaceId: workspace(binding), docId: mapping.doc_id };
        const custody = CustodyStore.fromTransaction(tx);
        const original = custody.readMapping(key);
        const base = custody.readBase(key);
        if (!original || !base || original.relPath !== mapping.rel_path)
          throw new Error('Rename custody changed');
        const head = liveLogHead(tx, docId);
        if (!head) throw new Error('Rename document changed');
        plan.sql(tx as never);
        recordFoldersFoundOnDisk(tx, binding, root, { docId: mapping.doc_id });
        retargetLatestProjection(tx, binding.bindingId, mapping.doc_id, file.relPath);
        custody.captureFile(key, file.relPath, file.bytes, 'file-rename');
        custody.commitMapping(key, base.seq, {
          ...original,
          relPath: file.relPath,
          fileIdentity: `${file.device}:${file.inode}`,
          fileBirth: renamedBirth(file, original),
        });
        const decision = renamedContentDecision(tx, content, {
          ...binding,
          docId,
          relPath: file.relPath,
          bytes: file.bytes,
          fileIdentity: `${file.device}:${file.inode}`,
          fileBirth: file.birthNs,
          expectedHead: head,
        });
        supersedeOlderObligations(tx, binding.bindingId, mapping.doc_id);
        return { decision, moved: { docId, epoch: head.epoch }, adopted: false };
      });
      plan.settle();
      return outcome;
    },
    {
      ...request(binding),
      renamedDocs: [
        {
          from,
          to: importedDocNameForFile(file.relPath),
          suffix: importedSuffixForFile(file.relPath),
        },
      ],
    },
  );
}
