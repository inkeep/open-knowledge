import { readdirSync, realpathSync, statSync } from 'node:fs';
import * as pathPosix from 'node:path/posix';
import * as pathWin32 from 'node:path/win32';
import { toWikiLinkSlug } from '@inkeep/openknowledge-core';
import {
  type LoneFileLinkKind,
  loneFileLinkPathAsWritten,
  loneFileLinkRelativePath,
} from '@inkeep/openknowledge-core/shell-bridge';
import { type StatKind, windowsTrimsNameEnd } from '../asset-allowlist.ts';

export type LoneFileLinkBlockedReason = 'scheme-or-drive' | 'absolute' | 'unsafe-name' | 'folder';

export type LoneFileLinkTarget =
  | { readonly kind: 'markdown-file'; readonly path: string }
  | { readonly kind: 'other-file'; readonly relativePath: string }
  | { readonly kind: 'blocked'; readonly reason: LoneFileLinkBlockedReason }
  | { readonly kind: 'not-found' }
  | { readonly kind: 'unreadable'; readonly errCode: string };

interface LinkTargetDeps {
  readonly noteFolder: string;
  readonly platform: NodeJS.Platform;
  readonly statKind?: (path: string) => StatKind;
  readonly listFolder?: (folder: string) => readonly string[];
  readonly spellingOnDisk?: (path: string) => string;
}

const MARKDOWN_EXTENSION_RE = /\.mdx?$/i;

function spellingOnDiskOrAsGiven(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
}

const ABSENT_PATH_CODES: ReadonlySet<string> = new Set(['ENOENT', 'ENOTDIR']);

function fileSystemErrorCode(err: unknown): string | null {
  const code = (err as { readonly code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : null;
}

function rethrowUnlessAbsent(err: unknown): void {
  const code = fileSystemErrorCode(err);
  if (code === null || !ABSENT_PATH_CODES.has(code)) throw err;
}

function statKindOnDisk(path: string): StatKind {
  try {
    return statSync(path).isFile() ? 'file' : 'other';
  } catch (err) {
    rethrowUnlessAbsent(err);
    return 'missing';
  }
}

function listFolderNames(folder: string): readonly string[] {
  try {
    return readdirSync(folder);
  } catch (err) {
    rethrowUnlessAbsent(err);
    return [];
  }
}

function blockedReasonOf(relativePath: string): LoneFileLinkBlockedReason | null {
  if (relativePath.includes(':')) return 'scheme-or-drive';
  if (relativePath.startsWith('/') || relativePath.startsWith('\\')) return 'absolute';
  if (relativePath.includes('\0')) return 'unsafe-name';
  const segments = relativePath.split(/[/\\]/);
  const leaf = segments.at(-1) ?? '';
  if (leaf === '' || leaf === '.' || leaf === '..') return 'folder';
  if (segments.some(windowsTrimsNameEnd)) return 'unsafe-name';
  return null;
}

function slugMatch(
  target: string,
  p: typeof pathPosix,
  statKind: (path: string) => StatKind,
  listFolder: (folder: string) => readonly string[],
): string | null {
  const folder = p.dirname(target);
  const slug = toWikiLinkSlug(p.basename(target).replace(MARKDOWN_EXTENSION_RE, ''));
  if (slug === '') return null;
  const matches = listFolder(folder)
    .filter(
      (name) =>
        MARKDOWN_EXTENSION_RE.test(name) &&
        toWikiLinkSlug(name.replace(MARKDOWN_EXTENSION_RE, '')) === slug,
    )
    .map((name) => p.join(folder, name))
    .filter((path) => statKind(path) === 'file');
  const [only, ...others] = matches;
  return only === undefined || others.length > 0 ? null : only;
}

export function resolveLoneFileLinkTarget(
  link: { readonly text: string; readonly kind: LoneFileLinkKind },
  deps: LinkTargetDeps,
): LoneFileLinkTarget {
  const asWritten = loneFileLinkPathAsWritten(link);
  const blocked = blockedReasonOf(asWritten);
  if (blocked !== null) return { kind: 'blocked', reason: blocked };
  try {
    return resolveOnDisk(link, asWritten, deps);
  } catch (err) {
    const errCode = fileSystemErrorCode(err);
    if (errCode === null) throw err;
    return { kind: 'unreadable', errCode };
  }
}

function resolveOnDisk(
  link: { readonly text: string; readonly kind: LoneFileLinkKind },
  asWritten: string,
  deps: LinkTargetDeps,
): LoneFileLinkTarget {
  const relativePath = loneFileLinkRelativePath(link);

  const p = deps.platform === 'win32' ? pathWin32 : pathPosix;
  const statKind = deps.statKind ?? statKindOnDisk;
  const listFolder = deps.listFolder ?? listFolderNames;
  const spellingOnDisk = deps.spellingOnDisk ?? spellingOnDiskOrAsGiven;
  const markdownFile = (path: string): LoneFileLinkTarget => ({
    kind: 'markdown-file',
    path: spellingOnDisk(path),
  });
  const target = p.resolve(deps.noteFolder, relativePath);
  const wiki = link.kind === 'wiki';

  if (MARKDOWN_EXTENSION_RE.test(relativePath)) {
    const kind = statKind(target);
    if (kind === 'file') return markdownFile(target);
    if (kind === 'other') return { kind: 'blocked', reason: 'folder' };
    const slugMatched = wiki ? slugMatch(target, p, statKind, listFolder) : null;
    if (slugMatched !== null) return markdownFile(slugMatched);
    const appendedMarkdownExtension = relativePath !== asWritten;
    if (
      appendedMarkdownExtension &&
      statKind(p.resolve(deps.noteFolder, asWritten)) !== 'missing'
    ) {
      return { kind: 'other-file', relativePath: asWritten };
    }
    return { kind: 'not-found' };
  }

  if (statKind(target) !== 'missing') return { kind: 'other-file', relativePath };
  const slugMatched = wiki ? slugMatch(target, p, statKind, listFolder) : null;
  return slugMatched === null ? { kind: 'not-found' } : markdownFile(slugMatched);
}
