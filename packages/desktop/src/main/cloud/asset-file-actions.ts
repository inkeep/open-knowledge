import { lstat } from 'node:fs/promises';
import { posix, relative, win32 } from 'node:path';
import type {
  CloudAssetRemoveRefusal,
  CloudAssetRemoveResult,
  CloudAssetRevealRefusal,
  CloudAssetRevealResult,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { NAME_ONLY_SCOPE, routeAndAdmit } from '@inkeep/openknowledge-core/route-admit';
import type { AssetRoot, AssetRootKind } from '@inkeep/openknowledge-daemon/bindings';
import { toPosix } from '@inkeep/openknowledge-daemon/containment';
import { folderFileAt, tracedUnlinkSync } from '@inkeep/openknowledge-server';
import { revealAssetSafely } from '../asset-allowlist.ts';
import { errnoCode } from '../errno-code.ts';
import type { AssetRemoveGate } from './asset-drops.ts';
import { checkBoundFolder, logDiskRefusal, sha256OfFile } from './asset-publish.ts';
import { isRecordWithKeys } from './strict-record.ts';

export interface AssetFileActionsDeps {
  readonly roots: (brainUrl: string) => readonly AssetRoot[];
  readonly showItemInFolder: (absolutePath: string) => void;
  readonly removeGate: (brainUrl: string, relPath: string) => AssetRemoveGate;
  readonly unlink?: (absolutePath: string) => void;
  readonly onRemoved?: (
    brainUrl: string,
    relPath: string,
    sha256: string,
    root: AssetRootKind,
  ) => void;
}

export interface AssetFileActions {
  remove(brainUrl: string | null, request: unknown): Promise<CloudAssetRemoveResult>;
  reveal(brainUrl: string | null, request: unknown): Promise<CloudAssetRevealResult>;
}

type AssetFileKind = 'asset-remove' | 'asset-reveal';

interface LocatedFile {
  readonly kind: 'located';
  readonly root: AssetRootKind;
  readonly folder: string;
  readonly relPath: string;
  readonly absolutePath: string;
}

interface Refused {
  readonly kind: 'refused';
  readonly reason: CloudAssetRevealRefusal;
}

type Located = LocatedFile | Refused;

type Request =
  | { readonly kind: 'request'; readonly projectUrl: string; readonly relPath: string }
  | Refused;

const REQUEST_KEYS: ReadonlySet<string> = new Set(['kind', 'relPath']);

export function createAssetFileActions(deps: AssetFileActionsDeps): AssetFileActions {
  const unlink = deps.unlink ?? tracedUnlinkSync;

  function admit(kind: AssetFileKind, brainUrl: string | null, raw: unknown): Request {
    if (brainUrl === null) return refused('not-cloud-window');
    const relPath = parseRelPath(kind, raw);
    if (relPath === null) return refused('invalid-request');
    if (posix.isAbsolute(relPath) || win32.isAbsolute(relPath)) return refused('path-escape');
    return {
      kind: 'request',
      projectUrl: brainUrl,
      relPath: relPath
        .split('/')
        .filter((segment) => segment !== '.')
        .join('/'),
    };
  }

  async function locateIn(root: AssetRoot, relPath: string): Promise<Located> {
    const check = checkBoundFolder(root.folder);
    if (check.kind === 'unreadable') logDiskRefusal('check-folder', check.error);
    if (check.kind !== 'as-bound') return refused('folder-missing');

    const { resolveWriteTargetWithinFolder, SymlinkCycleError, WriteEscapeError } = await import(
      '@inkeep/openknowledge-daemon'
    );
    let absolutePath: string;
    try {
      absolutePath = resolveWriteTargetWithinFolder(relPath, root.folder);
    } catch (err) {
      if (err instanceof WriteEscapeError) {
        return refused(err.refusal === 'not-a-file' ? 'not-a-file' : 'path-escape');
      }
      if (err instanceof SymlinkCycleError) return refused('path-escape');
      logDiskRefusal('locate', err);
      return refused('disk');
    }

    try {
      if (!(await lstat(absolutePath)).isFile()) return refused('not-a-file');
    } catch (err) {
      if (errnoCode(err) === 'ENOENT') return refused('not-found');
      logDiskRefusal('stat', err);
      return refused('disk');
    }
    return { kind: 'located', root: root.kind, folder: root.folder, relPath, absolutePath };
  }

  async function locateAll(
    roots: readonly AssetRoot[],
    relPath: string,
  ): Promise<readonly LocatedFile[] | CloudAssetRevealRefusal> {
    const located: LocatedFile[] = [];
    let firstRefusal: CloudAssetRevealRefusal | null = null;
    for (const root of roots) {
      const found = await locateIn(root, relPath);
      if (found.kind === 'located') located.push(found);
      else firstRefusal ??= found.reason;
    }
    return located.length > 0 ? located : (firstRefusal ?? 'not-bound');
  }

  async function removeLocated(
    brainUrl: string,
    candidates: readonly LocatedFile[],
  ): Promise<CloudAssetRemoveResult> {
    let refusal: CloudAssetRemoveRefusal = 'not-a-drop';
    for (const located of candidates) {
      const relPath = toPosix(relative(located.folder, located.absolutePath));
      if (routeAndAdmit(folderFileAt(located.folder, relPath), NAME_ONLY_SCOPE).route !== 'file')
        return removeRefused('not-an-asset');
      const gate = deps.removeGate(brainUrl, relPath);
      if (gate.kind === 'refused') return removeRefused(gate.reason);
      const mismatch = await dropMismatch(located.absolutePath, gate);
      if (mismatch !== null) {
        refusal = mismatch;
        continue;
      }
      try {
        unlink(located.absolutePath);
      } catch (err) {
        if (errnoCode(err) === 'ENOENT') return removeRefused('not-found');
        logDiskRefusal('unlink', err);
        return removeRefused('disk');
      }
      deps.onRemoved?.(brainUrl, relPath, gate.sha256, located.root);
      return { ok: true };
    }
    return removeRefused(refusal);
  }

  return {
    async remove(brainUrl, raw) {
      const request = admit('asset-remove', brainUrl, raw);
      if (request.kind === 'refused') return { ok: false, reason: request.reason };
      const located = await locateAll(deps.roots(request.projectUrl), request.relPath);
      if (typeof located === 'string') return removeRefused(located);
      return removeLocated(request.projectUrl, located);
    },

    async reveal(brainUrl, raw) {
      const request = admit('asset-reveal', brainUrl, raw);
      if (request.kind === 'refused') return { ok: false, reason: request.reason };
      const folders = deps.roots(request.projectUrl).filter((root) => root.kind === 'folder');
      const located = await locateAll(folders, request.relPath);
      if (typeof located === 'string') return { ok: false, reason: located };
      const [file] = located;
      const revealed = await revealAssetSafely(
        {
          projectPath: file.folder,
          platform: process.platform,
          showItemInFolder: deps.showItemInFolder,
        },
        file.relPath,
      );
      if (revealed.ok) return revealed;
      return { ok: false, reason: revealed.reason === 'resolve-error' ? 'disk' : revealed.reason };
    },
  };
}

async function dropMismatch(
  absolutePath: string,
  drop: Extract<AssetRemoveGate, { readonly kind: 'drop' }>,
): Promise<CloudAssetRemoveRefusal | null> {
  try {
    return (await sha256OfFile(absolutePath)) === drop.sha256 ? null : 'not-a-drop';
  } catch (err) {
    if (errnoCode(err) === 'ENOENT') return 'not-found';
    logDiskRefusal('hash', err);
    return 'disk';
  }
}

function refused(reason: CloudAssetRevealRefusal): Refused {
  return { kind: 'refused', reason };
}

function removeRefused(reason: CloudAssetRemoveRefusal): CloudAssetRemoveResult {
  return { ok: false, reason };
}

function parseRelPath(kind: AssetFileKind, raw: unknown): string | null {
  if (!isRecordWithKeys(raw, REQUEST_KEYS)) return null;
  const { kind: rawKind, relPath } = raw;
  if (rawKind !== kind || typeof relPath !== 'string') return null;
  if (relPath === '' || relPath.includes('\0')) return null;
  return relPath;
}
