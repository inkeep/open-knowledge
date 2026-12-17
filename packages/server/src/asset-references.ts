import { realpathSync, type Stats, statSync } from 'node:fs';
import { extname, normalize, resolve, sep } from 'node:path';
import {
  type InlineAssetMediaKind,
  mediaKindForSidebarAssetExtension,
} from '@inkeep/openknowledge-core';
import {
  extractLocalAssetReferences,
  isLocalAssetReference,
  linkableAssetBrainPath,
} from './asset-reference-paths.ts';
import { isWithinContentDir } from './content-path.ts';
import type { FileIndexEntry } from './file-watcher.ts';
import { getLogger } from './logger.ts';
import { statChangeKey } from './stat-signature.ts';

const log = getLogger('asset-references');

interface ReferencedAssetEntry {
  kind: 'asset';
  path: string;
  assetExt: string;
  mediaKind: InlineAssetMediaKind | null;
  size: number;
  modified: string;
  changeKey: string;
  referencedBy: string[];
}

export function assetReferenceSignature(markdown: string | null): string {
  if (!markdown) return '';
  return extractLocalAssetReferences(markdown)
    .filter(isLocalAssetReference)
    .map((ref) => `${ref.literal ? 'w' : 'm'}\0${ref.href}`)
    .sort()
    .join('\u0001');
}

export function assetReferencesChanged(
  previousMarkdown: string | null,
  persistedMarkdown: string,
): boolean {
  return assetReferenceSignature(previousMarkdown) !== assetReferenceSignature(persistedMarkdown);
}

function mediaKindForAssetPath(path: string): InlineAssetMediaKind | null {
  const ext = extname(path).slice(1).toLowerCase();
  return mediaKindForSidebarAssetExtension(ext);
}

function errnoCode(err: unknown): string | null {
  return err instanceof Error && 'code' in err && typeof err.code === 'string' ? err.code : null;
}

interface ResolvedReferencedAsset {
  absolutePath: string;
  relativePath: string;
  stat: Stats;
  changeKey: string;
}

function resolveReferencedAssetWithinContentDir(args: {
  contentDir: string;
  fromDocumentPath: string;
  href: string;
  literal: boolean;
}): ResolvedReferencedAsset | null {
  const relativeAssetPath = linkableAssetBrainPath(args.fromDocumentPath, args.href, args.literal);
  if (!relativeAssetPath) return null;
  const requestedPath = resolve(args.contentDir, relativeAssetPath);
  let canonicalPath: string;
  let stat: Stats;
  let changeKey: string;
  try {
    canonicalPath = normalize(realpathSync(requestedPath));
    if (!isWithinContentDir(canonicalPath, args.contentDir)) return null;
    stat = statSync(canonicalPath);
    changeKey = statChangeKey(statSync(canonicalPath, { bigint: true }));
  } catch (err) {
    const code = errnoCode(err);
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      log.warn({ href: args.href, err }, 'unexpected error resolving asset');
    }
    return null;
  }
  if (!stat.isFile()) return null;
  return {
    absolutePath: canonicalPath,
    relativePath: toContentRelativePath(args.contentDir, canonicalPath),
    stat,
    changeKey,
  };
}

export function resolveReferencedAssetPath(args: {
  contentDir: string;
  fromDocumentPath: string;
  href: string;
  literal: boolean;
}): string | null {
  let contentDir: string;
  try {
    contentDir = normalize(realpathSync(args.contentDir));
  } catch (err) {
    log.warn({ err }, 'could not resolve content directory');
    return null;
  }
  return resolveReferencedAssetWithinContentDir({ ...args, contentDir })?.absolutePath ?? null;
}

export function toContentRelativePath(contentDir: string, absolutePath: string): string {
  const normalizedRoot = normalize(realpathSync(contentDir));
  const normalizedPath = normalize(absolutePath);
  return normalizedPath
    .slice(normalizedRoot.length + (normalizedRoot.endsWith(sep) ? 0 : 1))
    .split(sep)
    .join('/');
}

export function collectReferencedAssets(args: {
  contentDir: string;
  fileIndex: ReadonlyMap<string, FileIndexEntry>;
  readMarkdown: (path: string) => string | null;
  isExcluded?: (relativePath: string) => boolean;
}): ReferencedAssetEntry[] {
  let contentDir: string;
  try {
    contentDir = normalize(realpathSync(args.contentDir));
  } catch (err) {
    log.warn({ err }, 'could not resolve content directory');
    return [];
  }
  const byPath = new Map<string, ReferencedAssetEntry>();
  for (const [documentPath, entry] of args.fileIndex) {
    const markdown = args.readMarkdown(entry.canonicalPath);
    if (markdown === null) continue;
    for (const ref of extractLocalAssetReferences(markdown)) {
      const asset = resolveReferencedAssetWithinContentDir({
        contentDir,
        fromDocumentPath: documentPath,
        href: ref.href,
        literal: ref.literal,
      });
      if (!asset) continue;
      if (args.isExcluded?.(asset.relativePath)) continue;
      const mediaKind = mediaKindForAssetPath(asset.absolutePath);
      const existing = byPath.get(asset.relativePath);
      if (existing) {
        if (!existing.referencedBy.includes(documentPath)) existing.referencedBy.push(documentPath);
        continue;
      }
      byPath.set(asset.relativePath, {
        kind: 'asset',
        path: asset.relativePath,
        assetExt: extname(asset.relativePath).toLowerCase(),
        mediaKind,
        size: asset.stat.size,
        modified: asset.stat.mtime.toISOString(),
        changeKey: asset.changeKey,
        referencedBy: [documentPath],
      });
    }
  }
  return [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path));
}
