import { createHash } from 'node:crypto';
import type { BigIntStats } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { statMtimeMs } from '@inkeep/openknowledge-core/server';
import { IgnorePolicyUnavailableError } from '@inkeep/openknowledge-server';
import type { DirtySet } from './activity-settler.ts';
import { pathFold, type StatHints, sameStatHints } from './asset-model.ts';
import { isSafetyRefusal } from './binding-safety/safety-model.ts';
import { type DocTarget, openContainedFile, readContainedChunks } from './doc-target.ts';
import { isErrno, isLocalReadUnavailable, isMissingEntry } from './errno.ts';
import { fileIdOf } from './file-id.ts';
import {
  resolveWriteTargetWithinFolder,
  SymlinkCycleError,
  toPosix,
  WriteEscapeError,
} from './folder-escape.ts';
import type { FolderWalk } from './folder-walk.ts';
import { fileBirthAt } from './fs-identity.ts';
import type { ContentLane } from './outbound-plan.ts';
import type { BaselineEntity, LocalEntry } from './settled-plan.ts';

interface ObservationStats {
  readonly subtrees: number;
  readonly files: number;
  readonly read: number;
  readonly trusted: number;
  readonly unreadable: number;
}

export interface SettledObservation {
  readonly dirty: DirtySet;
  readonly baseline: readonly BaselineEntity[];
  readonly excluded: readonly string[];
  readonly local: readonly LocalEntry[];
  readonly stats: ObservationStats;
  readonly restore?: readonly LocalEntry[];
  readonly unavailable?: readonly string[];
}

export interface ScopedBaseline {
  readonly entities: readonly BaselineEntity[];
  readonly excluded: readonly string[];
}

export interface SettledInventoryDeps {
  readonly boundFolder: string;
  readonly onUnavailable?: (error: unknown) => void;
  readonly assertAdmitted: (relPath: string) => void;
  baseline(inScope: (relPath: string) => boolean): ScopedBaseline;
  lane(relPath: string): ContentLane | null;
  walk(fromAbsDir?: string): Promise<FolderWalk>;
  readDocument(relPath: string): Promise<DocTarget>;
}

export function isObservationUnavailable(error: unknown): boolean {
  return error instanceof IgnorePolicyUnavailableError || isLocalReadUnavailable(error);
}

export class RootUnavailableError extends Error {
  readonly code: string;

  constructor(code: string) {
    super(`the bound folder could not be listed (${code}), so nothing is classified against it`);
    this.name = 'RootUnavailableError';
    this.code = code;
  }
}

function statHints(stats: BigIntStats): StatHints {
  return { ino: fileIdOf(stats), size: Number(stats.size), mtimeMs: statMtimeMs(stats) };
}

function unreadableDigest(stats: BigIntStats | null): string {
  if (stats === null) return 'unreadable';
  const { ino, size, mtimeMs } = statHints(stats);
  return `unreadable:${ino}:${size}:${mtimeMs}`;
}

function within(relPath: string, dir: string): boolean {
  return dir === '' || pathFold(relPath).startsWith(`${pathFold(dir)}/`);
}

type Probe =
  | { readonly kind: 'file'; readonly stats: BigIntStats }
  | { readonly kind: 'directory' }
  | { readonly kind: 'absent' }
  | { readonly kind: 'other' }
  | { readonly kind: 'unreadable'; readonly code: string };

async function probe(boundFolder: string, relPath: string): Promise<Probe> {
  try {
    try {
      resolveWriteTargetWithinFolder(relPath, boundFolder);
    } catch (error) {
      if (!(error instanceof WriteEscapeError && error.refusal === 'not-a-file')) throw error;
    }
    const stats = await lstat(join(boundFolder, relPath), { bigint: true });
    if (stats.isSymbolicLink()) return { kind: 'unreadable', code: 'SYMLINK' };
    if (stats.isFile()) return { kind: 'file', stats };
    if (stats.isDirectory()) return { kind: 'directory' };
    return { kind: 'other' };
  } catch (error) {
    if (error instanceof WriteEscapeError || error instanceof SymlinkCycleError)
      return { kind: 'unreadable', code: 'PATH_REFUSED' };
    if (isMissingEntry(error) || isErrno(error, 'ENOTDIR')) return { kind: 'absent' };
    return { kind: 'unreadable', code: (error as NodeJS.ErrnoException).code ?? 'UNKNOWN' };
  }
}

export async function observeSettled(
  deps: SettledInventoryDeps,
  dirty: DirtySet,
): Promise<SettledObservation> {
  const entries = new Map<string, LocalEntry>();
  const keyOf = (lane: ContentLane, relPath: string) => `${lane}\u0000${pathFold(relPath)}`;
  const record = (entry: LocalEntry | null): void => {
    if (entry !== null) entries.set(keyOf(entry.lane, entry.relPath), entry);
  };
  const unlisted: string[] = [];
  const unavailable = new Set<string>();
  const subtrees: string[] = [];
  const paths = new Set<string>();
  const stats = { subtrees: 0, files: 0, read: 0, trusted: 0, unreadable: 0 };
  if (dirty.kind === 'rescan') subtrees.push('');
  else
    for (const hint of dirty.hints) {
      if (hint.scope === 'subtree') subtrees.push(hint.relPath);
      else paths.add(hint.relPath);
    }
  const hintedFolds = new Set([...paths].map((path) => pathFold(path)));
  const hinted = (relPath: string): boolean => hintedFolds.has(pathFold(relPath));
  const inScope = (relPath: string): boolean =>
    dirty.kind === 'rescan' ||
    hinted(relPath) ||
    subtrees.some((dir) => within(relPath, dir) || pathFold(dir) === pathFold(relPath));
  const scoped = deps.baseline(inScope);
  const baseline = scoped.entities;
  const baselineAt = new Map(
    baseline.map((entity) => [keyOf(entity.lane, entity.relPath), entity]),
  );
  const boundFolds = new Set(
    [...baseline.map((entity) => entity.relPath), ...scoped.excluded].map((path) => pathFold(path)),
  );

  const observePresentEntry = async (
    lane: ContentLane,
    relPath: string,
    seen: BigIntStats,
    trustHints: boolean,
  ): Promise<LocalEntry | null> => {
    const known = baselineAt.get(keyOf(lane, relPath));
    const inode = fileIdOf(seen);
    if (lane === 'asset') {
      const assertAdmitted = () => deps.assertAdmitted(relPath);
      let opened: Awaited<ReturnType<typeof openContainedFile>>;
      try {
        opened = await openContainedFile(deps.boundFolder, relPath, undefined, assertAdmitted);
      } catch (error) {
        if (!isObservationUnavailable(error)) throw error;
        deps.onUnavailable?.(error);
        if (error instanceof IgnorePolicyUnavailableError) unavailable.add(relPath);
        stats.unreadable += 1;
        return { kind: 'present', lane, relPath, digest: unreadableDigest(seen), inode };
      }
      if (opened.kind === 'absent') return { kind: 'absent', lane, relPath };
      if (opened.kind !== 'opened') {
        stats.unreadable += 1;
        return { kind: 'present', lane, relPath, digest: unreadableDigest(seen), inode };
      }
      try {
        const current = await opened.handle.stat({ bigint: true });
        const actualInode = fileIdOf(current);
        if (known !== undefined && sameStatHints(known.hints ?? null, statHints(current))) {
          stats.trusted += 1;
          return { kind: 'present', lane, relPath, digest: known.digest, inode: actualInode };
        }
        stats.read += 1;
        const hash = createHash('sha256');
        for await (const chunk of readContainedChunks(opened.handle, assertAdmitted))
          hash.update(chunk);
        return { kind: 'present', lane, relPath, digest: hash.digest('hex'), inode: actualInode };
      } catch (error) {
        if (isSafetyRefusal(error)) throw error;
        if (isMissingEntry(error)) return { kind: 'absent', lane, relPath };
        if (!isObservationUnavailable(error)) throw error;
        deps.onUnavailable?.(error);
        if (error instanceof IgnorePolicyUnavailableError) unavailable.add(relPath);
        stats.unreadable += 1;
        return { kind: 'present', lane, relPath, digest: unreadableDigest(seen), inode };
      } finally {
        await opened.handle.close();
      }
    }
    if (known !== undefined && trustHints && sameStatHints(known.hints ?? null, statHints(seen))) {
      stats.trusted += 1;
      return { kind: 'present', lane, relPath, digest: known.digest, inode };
    }
    stats.read += 1;
    let target: DocTarget;
    try {
      target = await deps.readDocument(relPath);
    } catch (error) {
      if (!isObservationUnavailable(error)) throw error;
      target = {
        kind: 'undetermined',
        cause: error instanceof Error ? error : new Error(String(error)),
      };
    }
    if (target.kind === 'undetermined' && isObservationUnavailable(target.cause)) {
      deps.onUnavailable?.(target.cause);
      if (target.cause instanceof IgnorePolicyUnavailableError) unavailable.add(relPath);
    }
    switch (target.kind) {
      case 'found':
        if (
          !boundFolds.has(pathFold(relPath)) &&
          pathFold(target.diskRelPath) !== pathFold(relPath)
        ) {
          return { kind: 'absent', lane, relPath };
        }
        return {
          kind: 'present',
          lane,
          relPath,
          digest: createHash('sha256').update(target.bytes).digest('hex'),
          inode,
        };
      case 'absent':
        return { kind: 'absent', lane, relPath };
      case 'refused':
      case 'undetermined':
        stats.unreadable += 1;
        return { kind: 'present', lane, relPath, digest: unreadableDigest(seen), inode };
    }
  };

  const observePresent = async (
    lane: ContentLane,
    relPath: string,
    seen: BigIntStats,
    trustHints: boolean,
  ): Promise<LocalEntry | null> => {
    const entry = await observePresentEntry(lane, relPath, seen, trustHints);
    if (
      entry?.kind !== 'present' ||
      entry.lane !== 'document' ||
      entry.inode === null ||
      baselineAt.has(keyOf(entry.lane, entry.relPath))
    )
      return entry;
    let fileBirth: string | null;
    try {
      fileBirth = fileBirthAt(join(deps.boundFolder, relPath), entry.inode);
    } catch (error) {
      deps.onUnavailable?.(error);
      fileBirth = null;
    }
    return { ...entry, fileBirth };
  };

  const observeWalked = async (fromDir: string): Promise<void> => {
    stats.subtrees += 1;
    const walk = await deps.walk(fromDir === '' ? undefined : join(deps.boundFolder, fromDir));
    for (const entry of walk.entryFailures ?? []) {
      if (isObservationUnavailable(entry.err)) {
        deps.onUnavailable?.(entry.err);
        unavailable.add(entry.relPath);
        stats.unreadable += 1;
      } else throw entry.err;
    }
    for (const { dir, err } of walk.unlisted) {
      const relDir = toPosix(relative(deps.boundFolder, dir));
      if (relDir === '' && fromDir === '')
        throw new RootUnavailableError((err as NodeJS.ErrnoException).code ?? 'UNKNOWN');
      if (!isMissingEntry(err)) unlisted.push(relDir);
    }
    const found: [ContentLane, string][] = [
      ...walk.document.map((relPath): [ContentLane, string] => ['document', relPath]),
      ...walk.asset.map((relPath): [ContentLane, string] => ['asset', relPath]),
    ];
    stats.files += found.length;
    for (const [lane, relPath] of found) {
      const seen = await probe(deps.boundFolder, relPath);
      if (seen.kind === 'file')
        record(await observePresent(lane, relPath, seen.stats, !hinted(relPath)));
      else if (seen.kind === 'unreadable') {
        stats.unreadable += 1;
        record({ kind: 'present', lane, relPath, digest: unreadableDigest(null), inode: null });
      }
    }
  };

  for (const dir of subtrees) {
    if (dir !== '') {
      const seen = await probe(deps.boundFolder, dir);
      if (seen.kind !== 'directory') continue;
    }
    await observeWalked(dir);
  }

  for (const relPath of paths) {
    const seen = await probe(deps.boundFolder, relPath);
    if (seen.kind === 'directory') {
      subtrees.push(relPath);
      await observeWalked(relPath);
      continue;
    }
    const known = [...baselineAt.values()].find(
      (entity) => pathFold(entity.relPath) === pathFold(relPath),
    );
    let lane: ContentLane | null;
    try {
      lane = deps.lane(relPath) ?? known?.lane ?? null;
    } catch (error) {
      if (!isObservationUnavailable(error)) throw error;
      deps.onUnavailable?.(error);
      unavailable.add(relPath);
      stats.unreadable += 1;
      if (known !== undefined)
        record({
          kind: 'present',
          lane: known.lane,
          relPath: known.relPath,
          digest: unreadableDigest(seen.kind === 'file' ? seen.stats : null),
          inode: seen.kind === 'file' ? fileIdOf(seen.stats) : null,
        });
      continue;
    }
    if (lane === null) continue;
    switch (seen.kind) {
      case 'file':
        record(await observePresent(lane, relPath, seen.stats, false));
        break;
      case 'absent':
        record({ kind: 'absent', lane, relPath: known?.relPath ?? relPath });
        break;
      case 'unreadable':
        stats.unreadable += 1;
        record({ kind: 'present', lane, relPath, digest: unreadableDigest(null), inode: null });
        break;
      case 'other':
        break;
    }
  }

  const isUnlisted = (relPath: string): boolean => unlisted.some((dir) => within(relPath, dir));
  for (const entity of baseline) {
    const key = keyOf(entity.lane, entity.relPath);
    if (entries.has(key) || isUnlisted(entity.relPath)) continue;
    if (unavailable.has(entity.relPath)) {
      record({
        kind: 'present',
        lane: entity.lane,
        relPath: entity.relPath,
        digest: unreadableDigest(null),
        inode: null,
      });
      continue;
    }
    const seen = await probe(deps.boundFolder, entity.relPath);
    if (seen.kind === 'absent')
      record({ kind: 'absent', lane: entity.lane, relPath: entity.relPath });
    else if (seen.kind === 'file')
      record(
        await observePresent(entity.lane, entity.relPath, seen.stats, dirty.kind === 'rescan'),
      );
    else if (seen.kind === 'unreadable') {
      stats.unreadable += 1;
      record({
        kind: 'present',
        lane: entity.lane,
        relPath: entity.relPath,
        digest: unreadableDigest(null),
        inode: null,
      });
    }
  }

  return {
    dirty,
    baseline: baseline.filter((entity) => entries.has(keyOf(entity.lane, entity.relPath))),
    excluded: scoped.excluded,
    local: [...entries.values()],
    stats,
    ...(unavailable.size === 0 ? {} : { unavailable: [...unavailable] }),
  };
}
