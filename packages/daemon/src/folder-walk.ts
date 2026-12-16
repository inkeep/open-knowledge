import type { Dirent } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import { SERVED_SKILL_ROOTS } from '@inkeep/openknowledge-core';
import type { CloudFolderNotSyncedReason } from '@inkeep/openknowledge-core/desktop-bridge';
import { isGitOrSecretInboundPath } from '@inkeep/openknowledge-core/route-admit';
import { pathHasSecretBearingDirSegment } from '@inkeep/openknowledge-core/secret-paths';
import type { FolderEntryKind } from '@inkeep/openknowledge-server';
import type { RelPath } from './asset-model.ts';
import { classifyDiskEntry } from './disk-links.ts';
import { resolveWithinFolder, toPosix } from './folder-escape.ts';
import type { FolderScope } from './folder-scope.ts';
import type { LaneRouter } from './lane.ts';

interface UnlistedDir {
  readonly dir: string;
  readonly err: Error;
}

interface UnreadEntry {
  readonly relPath: string;
  readonly err: Error;
}

export type LocalSkipReason = Extract<
  CloudFolderNotSyncedReason,
  'symlink' | 'special-file' | 'secret-floor'
>;

interface LocalSkip {
  readonly relPath: RelPath;
  readonly reason: LocalSkipReason;
}

export interface FolderWalk {
  readonly entryFailures: readonly UnreadEntry[];
  readonly document: readonly string[];
  readonly asset: readonly RelPath[];
  readonly links: readonly RelPath[];
  readonly skipped: readonly LocalSkip[];
  readonly outOfScope: number;
  readonly unlisted: readonly UnlistedDir[];
}

export type ListDir = (absDir: string) => Promise<Dirent[]>;

const TOOL_SKILL_ROOTS: readonly string[] = SERVED_SKILL_ROOTS.map(({ root }) => root);

const listDirEntries: ListDir = (absDir) => readdir(absDir, { withFileTypes: true });

export async function toolRootLinks(
  root: string,
  listDir: ListDir = listDirEntries,
): Promise<string[]> {
  const found: string[] = [];
  for (const toolRoot of TOOL_SKILL_ROOTS) {
    if (classifyDiskEntry(root, toolRoot).kind === 'link') {
      found.push(toolRoot);
      continue;
    }
    let children: Dirent[];
    try {
      children = await listDir(join(root, toolRoot));
    } catch {
      continue;
    }
    for (const child of children) {
      const relPath = `${toolRoot}/${child.name}`;
      if (child.isSymbolicLink() && classifyDiskEntry(root, relPath).kind === 'link')
        found.push(relPath);
    }
  }
  return found;
}

export function syncedDiskLink(
  scope: FolderScope,
  relPath: string,
): 'synced' | 'ignored' | 'secret-floor' {
  if (scope.isIgnoredByRules(relPath, 'file')) return 'ignored';
  if (isGitOrSecretInboundPath(relPath, null)) return 'secret-floor';
  return 'synced';
}

export async function walkFolder(
  root: string,
  router: LaneRouter,
  scope: FolderScope,
  listDir: ListDir = listDirEntries,
  from: string = root,
): Promise<FolderWalk> {
  const document: string[] = [];
  const asset: RelPath[] = [];
  const links: RelPath[] = [];
  const skipped: LocalSkip[] = [];
  const unlisted: UnlistedDir[] = [];
  const entryFailures: UnreadEntry[] = [];
  let outOfScope = 0;
  const skip = (relPath: string, reason: LocalSkipReason, kind: FolderEntryKind): void => {
    if (!scope.isIgnoredByRules(relPath, kind))
      skipped.push({ relPath: relPath as RelPath, reason });
  };

  const visit = async (dir: string): Promise<void> => {
    let entries: Dirent[];
    try {
      entries = await listDir(dir);
    } catch (err) {
      unlisted.push({ dir, err: err instanceof Error ? err : new Error(String(err)) });
      return;
    }
    let sinceYield = 0;
    for (const entry of entries) {
      if (sinceYield++ === 64) {
        await setImmediate();
        sinceYield = 0;
      }
      const abs = join(dir, entry.name);
      const ownRelPath = toPosix(relative(root, abs));
      try {
        if (entry.isDirectory()) {
          if (!scope.isDirExcluded(ownRelPath)) await visit(abs);
          else if (pathHasSecretBearingDirSegment(ownRelPath))
            skip(ownRelPath, 'secret-floor', 'dir');
          continue;
        }
        if (entry.isSymbolicLink()) {
          const link = classifyDiskEntry(root, ownRelPath);
          if (link.kind === 'unreadable') throw link.error;
          if (link.kind !== 'link') {
            skip(ownRelPath, 'symlink', 'file');
            continue;
          }
          const verdict = syncedDiskLink(scope, ownRelPath);
          if (verdict === 'synced') links.push(ownRelPath as RelPath);
          else if (verdict !== 'ignored') skip(ownRelPath, verdict, 'file');
          continue;
        }
        if (!entry.isFile()) {
          skip(ownRelPath, 'special-file', 'file');
          continue;
        }
        const relPath = containedRelPath(root, abs);
        if (relPath === null) continue;
        const routed = router.route(relPath);
        if (!scope.admits(routed)) {
          outOfScope++;
          if (entry.isFile() && routed.reason === 'secret') skip(relPath, 'secret-floor', 'file');
        } else if (routed.lane === 'document') document.push(routed.relPath);
        else if (routed.lane === 'asset') asset.push(routed.relPath);
      } catch (err) {
        entryFailures.push({
          relPath: ownRelPath,
          err: err instanceof Error ? err : new Error(String(err)),
        });
      }
    }
  };

  if (from !== root) {
    try {
      const info = await lstat(from);
      if (!info.isDirectory() || containedRelPath(root, from) === null) {
        return { document, asset, links, skipped, outOfScope, unlisted, entryFailures };
      }
    } catch (err) {
      unlisted.push({ dir: from, err: err instanceof Error ? err : new Error(String(err)) });
      return { document, asset, links, skipped, outOfScope, unlisted, entryFailures };
    }
  }
  await visit(from);
  if (from === root) {
    const listed = new Set<string>(links);
    for (const relPath of await toolRootLinks(root, listDir))
      if (!listed.has(relPath) && !scope.isIgnoredByRules(relPath, 'file')) {
        listed.add(relPath);
        links.push(relPath as RelPath);
      }
  }
  document.sort();
  asset.sort();
  links.sort();
  skipped.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
  return { document, asset, links, skipped, outOfScope, unlisted, entryFailures };
}

function containedRelPath(root: string, absPath: string): string | null {
  let canonical: string;
  try {
    const resolution = resolveWithinFolder(absPath, root);
    if (resolution.escaped) return null;
    canonical = resolution.canonical;
  } catch {
    return null;
  }
  const relPath = toPosix(relative(root, canonical));
  return relPath === '' ? null : relPath;
}
