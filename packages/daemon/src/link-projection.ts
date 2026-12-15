import { readdirSync, readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { tracedRmdirSync, tracedUnlinkSync } from '@inkeep/openknowledge-server/fs-traced';
import { pathFold } from './asset-model.ts';
import { isSafetyRefusal } from './binding-safety/safety-model.ts';
import {
  classifyDiskEntry,
  type DiskEntry,
  type DiskLinkFs,
  linkEscapes,
  NODE_DISK_LINK_FS,
  removeDiskLink,
  resolvedTarget,
  writeDiskLink,
} from './disk-links.ts';
import { fileIdOf } from './file-id.ts';
import { WriteEscapeError } from './folder-escape.ts';
import { countDiskLink } from './folder-sync-telemetry.ts';
import {
  contentFingerprint,
  type ManagedCopyPaths,
  mirrorContent,
  removeContent,
} from './managed-copies.ts';
import type { SymlinkCustody, SymlinkCustodyRecord } from './symlink-custody.ts';

export interface LinkRow {
  readonly path: string;
  readonly target: string;
}

export type LinkCustody = Pick<SymlinkCustody, 'read' | 'list' | 'record' | 'forget'>;

export interface LinkProjectionDeps {
  readonly root: string;
  readonly workspaceId: string;
  readonly custody: LinkCustody;
  readonly land: <T>(relPath: string, effect: () => T) => T | undefined;
  readonly removed: (relPath: string) => void;
  readonly failed: (relPath: string, error: unknown) => void;
  readonly backedUp: (relPath: string, bytes: Uint8Array) => boolean;
  readonly trash: (relPath: string) => Promise<void>;
  readonly held: (relPath: string, unbacked: readonly string[]) => void;
  readonly fs?: DiskLinkFs;
}

const DISPOSABLE_NAMES = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini']);

interface FolderClearing {
  readonly disposable: readonly string[];
  readonly backedUp: readonly string[];
  readonly ownLinks: readonly string[];
  readonly folders: readonly string[];
  readonly unbacked: readonly string[];
}

export function ownsDiskLink(
  root: string,
  workspaceId: string,
  custody: Pick<SymlinkCustody, 'read'>,
  relPath: string,
  fs: DiskLinkFs = NODE_DISK_LINK_FS,
): boolean {
  const held = custody.read(workspaceId, relPath);
  return held !== null && unchangedSince(held, classifyDiskEntry(root, relPath, fs));
}

export interface BufferedLinkCustody {
  readonly custody: LinkCustody;
  flushTo(target: LinkCustody, workspaceId: string): void;
}

export function bufferedLinkCustody(records: readonly SymlinkCustodyRecord[]): BufferedLinkCustody {
  const held = new Map(records.map((record) => [pathFold(record.relPath), record]));
  const changed = new Map<string, { relPath: string; link: SymlinkCustodyRecord | null }>();
  return {
    custody: {
      read: (_workspaceId, relPath) => held.get(pathFold(relPath)) ?? null,
      list: () => [...held.values()],
      record: (_workspaceId, link) => {
        held.set(pathFold(link.relPath), link);
        changed.set(pathFold(link.relPath), { relPath: link.relPath, link });
      },
      forget: (_workspaceId, relPath) => {
        held.delete(pathFold(relPath));
        changed.set(pathFold(relPath), { relPath, link: null });
      },
    },
    flushTo(target, workspaceId) {
      for (const { relPath, link } of changed.values())
        if (link === null) target.forget(workspaceId, relPath);
        else target.record(workspaceId, link);
    },
  };
}

export function standsInForLink(held: SymlinkCustodyRecord | null, entry: DiskEntry): boolean {
  return held?.diskForm === 'managed-copy' && entry.kind === 'not-link';
}

export function trackManagedCopies(custody: LinkCustody, paths: ManagedCopyPaths): LinkCustody {
  return {
    read: (workspaceId, relPath) => custody.read(workspaceId, relPath),
    list: (workspaceId) => custody.list(workspaceId),
    record: (workspaceId, link) => {
      custody.record(workspaceId, link);
      paths.note(link);
    },
    forget: (workspaceId, relPath) => {
      custody.forget(workspaceId, relPath);
      paths.forget(relPath);
    },
  };
}

export function recordDiskLink(
  custody: LinkCustody,
  workspaceId: string,
  relPath: string,
  entry: Extract<DiskEntry, { kind: 'link' }>,
): void {
  const read = custody.read(workspaceId, relPath);
  const held = read?.diskForm === 'managed-copy' ? null : read;
  custody.record(workspaceId, {
    relPath,
    target: entry.target,
    diskTarget: entry.diskTarget,
    diskForm: held?.diskForm ?? 'symlink',
    diskType: held?.diskType ?? null,
    fileId: entry.fileId,
    seq: (read?.seq ?? 0) + 1,
  });
}

function attempting(deps: LinkProjectionDeps) {
  return async (relPath: string, effect: () => void | Promise<void>): Promise<void> => {
    try {
      await deps.land(relPath, effect);
    } catch (error) {
      if (isSafetyRefusal(error)) throw error;
      deps.failed(relPath, error);
    }
  };
}

export async function projectLinkRows(
  deps: LinkProjectionDeps,
  rows: readonly LinkRow[],
  rowsComplete: boolean,
): Promise<void> {
  const { root, workspaceId, custody } = deps;
  const fs = deps.fs ?? NODE_DISK_LINK_FS;
  const attempt = attempting(deps);
  const retire = (held: SymlinkCustodyRecord): void => {
    removeDiskLink(root, held.relPath, fs);
    deps.removed(held.relPath);
    custody.forget(workspaceId, held.relPath);
    countDiskLink('removed', held.diskForm);
  };
  const write = (row: LinkRow, held: SymlinkCustodyRecord | null, replacing = false): void => {
    if (linkEscapes(root, row.path, row.target, fs))
      throw new WriteEscapeError(row.path, 'symlink-escape');
    if (replacing) removeDiskLink(root, row.path, fs);
    for (const other of custody.list(workspaceId))
      if (
        other.diskForm !== 'managed-copy' &&
        pathFold(other.relPath) !== pathFold(row.path) &&
        linkEscapes(root, other.relPath, other.target, fs, row)
      )
        retire(other);
    const written = writeDiskLink(root, row.path, row.target, fs);
    custody.record(workspaceId, {
      relPath: row.path,
      target: row.target,
      ...written,
      seq: (held?.seq ?? 0) + 1,
    });
    countDiskLink('written', written.diskForm);
  };
  const syncManagedCopy = async (row: LinkRow, held: SymlinkCustodyRecord): Promise<void> => {
    const source = resolvedTarget(root, row.path, row.target, fs);
    if (source === null) return;
    const copy = contentFingerprint(root, row.path);
    const target = contentFingerprint(root, source.relPath);
    const recordCopy = (): void =>
      custody.record(workspaceId, {
        ...held,
        target: row.target,
        diskTarget: contentFingerprint(root, row.path) ?? '',
        diskType: source.kind === 'folder' ? 'dir' : 'file',
        fileId: fileIdOf(fs.lstat(join(root, row.path))),
        seq: held.seq + 1,
      });
    if (copy === target) {
      if (held.diskTarget !== copy || held.target !== row.target) recordCopy();
    } else if (copy === held.diskTarget)
      await attempt(row.path, () => {
        mirrorContent(root, source.relPath, row.path);
        recordCopy();
      });
    else if (target === held.diskTarget && held.target === row.target)
      await attempt(row.path, () => {
        mirrorContent(root, row.path, source.relPath);
        recordCopy();
      });
    else deps.held(row.path, [row.path]);
  };

  for (const row of [...rows].sort((a, b) => (a.path < b.path ? -1 : 1))) {
    const entry = classifyDiskEntry(root, row.path, fs);
    if (entry.kind === 'unreadable') {
      deps.failed(row.path, entry.error);
      continue;
    }
    const held = custody.read(workspaceId, row.path);
    if (held !== null && standsInForLink(held, entry)) {
      await syncManagedCopy(row, held);
      continue;
    }
    if (entry.kind === 'link' && sameLinkTarget(row.path, entry.target, row.target)) {
      if (held?.diskType === 'file' && entry.targetKind === 'folder' && unchangedSince(held, entry))
        await attempt(row.path, () => write(row, held, true));
      else if (held?.target !== row.target || held.diskTarget !== entry.diskTarget)
        recordDiskLink(custody, workspaceId, row.path, { ...entry, target: row.target });
      continue;
    }
    if (entry.kind === 'absent') {
      if (held === null) await attempt(row.path, () => write(row, null));
    } else if (entry.kind === 'not-link') {
      const clearing = folderClearing(deps, row.path);
      if (clearing === null) continue;
      if (clearing.unbacked.length > 0) {
        deps.held(row.path, clearing.unbacked);
        continue;
      }
      await attempt(row.path, async () => {
        for (const path of clearing.disposable) tracedUnlinkSync(join(root, path));
        for (const path of clearing.ownLinks) {
          removeDiskLink(root, path, fs);
          deps.removed(path);
          custody.forget(workspaceId, path);
        }
        for (const path of clearing.backedUp) await deps.trash(path);
        for (const path of clearing.folders) tracedRmdirSync(join(root, path));
        write(row, held);
      });
    } else if (held !== null && entry.kind !== 'outside' && unchangedSince(held, entry))
      await attempt(row.path, () => write(row, held, true));
  }

  if (rowsComplete) await retireUnlistedLinks(deps, rows);
  for (const held of custody.list(workspaceId)) {
    const entry = classifyDiskEntry(root, held.relPath, fs);
    if (entry.kind !== 'outside' || !unchangedSince(held, entry)) continue;
    await attempt(held.relPath, () => retire(held));
  }
}

export async function retireUnlistedLinks(
  deps: LinkProjectionDeps,
  rows: readonly LinkRow[],
): Promise<void> {
  const { root, workspaceId, custody } = deps;
  const fs = deps.fs ?? NODE_DISK_LINK_FS;
  const attempt = attempting(deps);
  const listed = new Set(rows.map((row) => pathFold(row.path)));
  for (const held of custody.list(workspaceId)) {
    if (listed.has(pathFold(held.relPath))) continue;
    const entry = classifyDiskEntry(root, held.relPath, fs);
    if (entry.kind === 'unreadable') deps.failed(held.relPath, entry.error);
    else if (entry.kind === 'absent') custody.forget(workspaceId, held.relPath);
    else if (standsInForLink(held, entry)) {
      if (contentFingerprint(root, held.relPath) !== held.diskTarget)
        custody.forget(workspaceId, held.relPath);
      else
        await attempt(held.relPath, () => {
          removeContent(root, held.relPath);
          deps.removed(held.relPath);
          custody.forget(workspaceId, held.relPath);
          countDiskLink('removed', held.diskForm);
        });
    } else if (unchangedSince(held, entry))
      await attempt(held.relPath, () => {
        removeDiskLink(root, held.relPath, fs);
        deps.removed(held.relPath);
        custody.forget(workspaceId, held.relPath);
        countDiskLink('removed', held.diskForm);
      });
  }
}

export interface FolderContentDeps {
  readonly root: string;
  readonly workspaceId: string;
  readonly custody: Pick<SymlinkCustody, 'read'>;
  readonly backedUp: (relPath: string, bytes: Uint8Array) => boolean;
  readonly fs?: DiskLinkFs;
}

export function unbackedInFolder(deps: FolderContentDeps, relPath: string): readonly string[] {
  const entry = classifyDiskEntry(deps.root, relPath, deps.fs);
  if (entry.kind === 'unreadable') throw entry.error;
  if (entry.kind !== 'not-link') return [];
  return folderClearing(deps, relPath)?.unbacked ?? [];
}

function folderClearing(deps: FolderContentDeps, relPath: string): FolderClearing | null {
  const fs = deps.fs ?? NODE_DISK_LINK_FS;
  if (!fs.lstat(join(deps.root, relPath)).isDirectory()) return null;
  const clearing = {
    disposable: [] as string[],
    backedUp: [] as string[],
    ownLinks: [] as string[],
    folders: [] as string[],
    unbacked: [] as string[],
  };
  const visit = (folder: string): void => {
    for (const child of readdirSync(join(deps.root, folder), { withFileTypes: true })) {
      const path = `${folder}/${child.name}`;
      if (child.isDirectory()) visit(path);
      else if (child.isFile() && DISPOSABLE_NAMES.has(child.name)) clearing.disposable.push(path);
      else if (child.isFile() && deps.backedUp(path, readFileSync(join(deps.root, path))))
        clearing.backedUp.push(path);
      else if (
        child.isSymbolicLink() &&
        ownsDiskLink(deps.root, deps.workspaceId, deps.custody, path, fs)
      )
        clearing.ownLinks.push(path);
      else clearing.unbacked.push(path);
    }
    clearing.folders.push(folder);
  };
  visit(relPath);
  return clearing;
}

export function sameLinkTarget(linkRelPath: string, a: string, b: string): boolean {
  const resolve = (target: string) =>
    posix.normalize(posix.join(posix.dirname(linkRelPath), target)).replace(/\/+$/, '');
  return resolve(a) === resolve(b);
}

function unchangedSince(held: SymlinkCustodyRecord, entry: DiskEntry): boolean {
  return (
    (entry.kind === 'link' || entry.kind === 'outside' || entry.kind === 'loop') &&
    entry.diskTarget === held.diskTarget
  );
}
