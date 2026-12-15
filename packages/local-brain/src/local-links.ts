import { createHash } from 'node:crypto';
import { join } from 'node:path';
import {
  bufferedLinkCustody,
  CustodyStore,
  classifyDiskEntry,
  type DiskLinkFs,
  equalPublicationBytes,
  type LinkProjectionDeps,
  type LinkRow,
  type ManagedCopyPaths,
  pathFold,
  projectLinkRows,
  recordDiskLink,
  retireUnlistedLinks,
  standsInForLink,
  type Trash,
  trackManagedCopies,
} from '@inkeep/openknowledge-daemon';
import { getLogger } from '@inkeep/openknowledge-server';
import type { DocMutationAttribution } from '@inkeep/openknowledge-server/storage-runtime';
import type { BrainStorageBundle as ProjectStorageBundle } from '@inkeep/openknowledge-sqlite-storage/brain-storage';
import { LIVE_FOLDER_PATHS } from './folder-projector.ts';
import type { LocalFolderCreate } from './namespace-intake.ts';

export const LIVE_LINK_ROWS = `${LIVE_FOLDER_PATHS}
  SELECT CASE WHEN s.parent_folder_id IS NULL THEN s.name ELSE paths.path || '/' || s.name END AS path,
    s.target AS target
  FROM symlinks s LEFT JOIN paths ON paths.folder_id = s.parent_folder_id
  WHERE s.brain_id = ? AND s.deleted_at IS NULL
    AND (s.parent_folder_id IS NULL OR paths.path IS NOT NULL)`;

const log = getLogger('local-links');

const STORED_UNDER = `SELECT m.rel_path, b.base_bytes AS bytes, NULL AS sha256 FROM doc_mapping m
    JOIN base_content b ON b.workspace_id = m.workspace_id AND b.doc_id = m.doc_id
    WHERE m.workspace_id = ? AND substr(m.rel_path, 1, length(?)) = ?
  UNION ALL
  SELECT rel_path, NULL, sha256 FROM asset_custody
    WHERE workspace_id = ? AND substr(rel_path, 1, length(?)) = ?`;

interface StoredBytes {
  readonly rel_path: string;
  readonly bytes: Uint8Array | null;
  readonly sha256: string | null;
}

export interface LocalLinkProjection {
  readonly transact: ProjectStorageBundle['transactCanonical'];
  readonly bindingId: string;
  readonly folder: string;
  readonly trash: Pick<Trash, 'recover'> | undefined;
  readonly skip: (relPath: string) => boolean;
  readonly assertLanding: () => void;
  readonly failed: (relPath: string, error: unknown) => void;
  readonly held: (relPath: string, unbacked: readonly string[]) => void;
  readonly fs?: DiskLinkFs;
  readonly managedCopies?: ManagedCopyPaths;
}

export function retireLocalLinks(projection: LocalLinkProjection): Promise<void> {
  return withLinks(projection, (deps, rows) => retireUnlistedLinks(deps, rows));
}

export function projectLocalLinks(projection: LocalLinkProjection): Promise<void> {
  return withLinks(projection, (deps, rows) => projectLinkRows(deps, rows, true));
}

export interface LocalLinkImport {
  readonly candidates: Iterable<string>;
  readonly registry: Pick<
    ProjectStorageBundle['docRegistry'],
    'createSymlink' | 'removeSymlink' | 'repointSymlink'
  >;
  readonly createFolder: (path: string) => Promise<LocalFolderCreate>;
  readonly attribution: DocMutationAttribution;
  readonly refused: (relPath: string, reason: string) => void;
}

export function importLocalLinks(
  projection: LocalLinkProjection,
  linkImport: LocalLinkImport,
): Promise<void> {
  const { registry, attribution } = linkImport;
  const create = async (path: string, target: string) => {
    const created = await registry.createSymlink({ path, target, attribution });
    if (created.ok || created.reason !== 'parent-not-found') return created;
    const parent = await linkImport.createFolder(path.slice(0, path.lastIndexOf('/')));
    if (!parent.ok) return parent;
    return registry.createSymlink({ path, target, attribution });
  };
  return withLinks(projection, async (deps, rows) => {
    const { root, workspaceId, custody } = deps;
    const rowAt = new Map(rows.map((row) => [pathFold(row.path), row]));
    const paths = new Map<string, string>();
    for (const relPath of [
      ...linkImport.candidates,
      ...custody.list(workspaceId).map((held) => held.relPath),
    ])
      paths.set(pathFold(relPath), relPath);
    for (const relPath of [...paths.values()].sort()) {
      const entry = classifyDiskEntry(root, relPath);
      if (entry.kind === 'outside' || entry.kind === 'loop' || entry.kind === 'unreadable') {
        linkImport.refused(relPath, entry.kind);
        continue;
      }
      const held = custody.read(workspaceId, relPath);
      if (standsInForLink(held, entry)) continue;
      const row = rowAt.get(pathFold(relPath));
      if (entry.kind !== 'link') {
        if (held === null) continue;
        if (row?.target === held.target)
          await registry.removeSymlink({ path: row.path, attribution });
        custody.forget(workspaceId, relPath);
        continue;
      }
      if (held?.diskTarget === entry.diskTarget) continue;
      if (entry.target === (held === null ? row?.target : held.target)) {
        recordDiskLink(custody, workspaceId, relPath, entry);
        continue;
      }
      if (held === null ? row !== undefined : row?.target !== held.target) {
        try {
          await deps.land(relPath, () => deps.trash(relPath));
        } catch (error) {
          deps.failed(relPath, error);
          continue;
        }
        custody.forget(workspaceId, relPath);
        continue;
      }
      const written =
        row === undefined
          ? await create(relPath, entry.target)
          : await registry.repointSymlink({ path: row.path, target: entry.target, attribution });
      if (written.ok) recordDiskLink(custody, workspaceId, relPath, entry);
      else linkImport.refused(relPath, written.reason);
    }
  });
}

export async function loadManagedCopies(
  projection: Pick<LocalLinkProjection, 'transact' | 'bindingId'>,
  paths: ManagedCopyPaths,
): Promise<void> {
  const snapshot = await linkSnapshot(projection);
  paths.replace(snapshot?.custody ?? []);
}

function linkSnapshot({
  transact,
  bindingId,
}: Pick<LocalLinkProjection, 'transact' | 'bindingId'>) {
  return transact((tx) => {
    const binding = tx.query<{ generation: string; binding_epoch: number; brain_id: string }>(
      "SELECT generation, binding_epoch, brain_id FROM local_projection_bindings WHERE binding_id = ? AND state = 'active'",
      [bindingId],
    ).rows[0];
    if (binding === undefined) return undefined;
    const workspaceId = `${bindingId}:${binding.generation}:${binding.binding_epoch}`;
    return {
      workspaceId,
      rows: tx.query<LinkRow>(LIVE_LINK_ROWS, [binding.brain_id, binding.brain_id]).rows,
      custody: CustodyStore.fromTransaction(tx).symlinks.list(workspaceId),
    };
  });
}

async function withLinks(
  projection: LocalLinkProjection,
  run: (deps: LinkProjectionDeps, rows: readonly LinkRow[]) => Promise<void>,
): Promise<void> {
  const { transact, folder, trash, managedCopies } = projection;
  const snapshot = await linkSnapshot(projection);
  if (snapshot === undefined) return;
  const { workspaceId, rows } = snapshot;
  const covered = rows.filter((row) => classifyDiskEntry(folder, row.path).kind === 'not-link');
  const stored =
    trash === undefined || covered.length === 0
      ? []
      : await transact((tx) =>
          covered.flatMap(({ path }) => {
            const prefix = `${path}/`;
            return tx.query<StoredBytes>(STORED_UNDER, [
              workspaceId,
              prefix,
              prefix,
              workspaceId,
              prefix,
              prefix,
            ]).rows;
          }),
        );
  const buffer = bufferedLinkCustody(snapshot.custody);
  try {
    await run(
      {
        root: folder,
        workspaceId,
        custody:
          managedCopies === undefined
            ? buffer.custody
            : trackManagedCopies(buffer.custody, managedCopies),
        land: (relPath, effect) => {
          if (projection.skip(relPath)) return undefined;
          projection.assertLanding();
          return effect();
        },
        removed: () => undefined,
        failed: projection.failed,
        backedUp: (relPath, bytes) =>
          stored.some(
            (held) =>
              held.rel_path === relPath &&
              (held.bytes === null
                ? held.sha256 === createHash('sha256').update(bytes).digest('hex')
                : equalPublicationBytes(held.bytes, bytes)),
          ),
        trash: async (relPath) => {
          if (trash === undefined) return;
          const trashedTo = await trash.recover(relPath, join(folder, relPath));
          log.info({ relPath, trashedTo }, 'Content a link replaced was moved to the sync trash');
        },
        held: projection.held,
        ...(projection.fs !== undefined && { fs: projection.fs }),
      },
      rows,
    );
  } finally {
    await transact((tx) => buffer.flushTo(CustodyStore.fromTransaction(tx).symlinks, workspaceId));
    managedCopies?.replace(buffer.custody.list(workspaceId));
  }
}
