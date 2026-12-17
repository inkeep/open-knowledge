import { realpathSync, statSync } from 'node:fs';
import * as pathPosix from 'node:path/posix';
import * as pathWin32 from 'node:path/win32';
import { fileURLToPath } from 'node:url';
import { EXECUTABLE_BLOCKLIST_EXTENSIONS, isDocExtension } from '@inkeep/openknowledge-core';
import {
  assetOpenRefusalRevealsInstead,
  type OkAssetOpenAttempt,
  type OkAssetOpenOptions,
  type OkAssetOpenRefusalReason,
  type OkAssetOpenResult,
  type OkAssetRevealRefusalReason,
  type OkAssetRevealResult,
  type OkDesktopWindowKind,
} from '@inkeep/openknowledge-core/desktop-bridge';
import type { LoneFileLinkOutcome } from '@inkeep/openknowledge-core/shell-bridge';
import type * as z from 'zod';
import type { MarkdownFileOpening } from './landing/app-links.ts';
import { isPathWithinBrain } from './path-containment.ts';

export type AssetOpenResult = OkAssetOpenAttempt;

type AssetRevealResult = OkAssetRevealResult;

type RefusalDetails =
  | { readonly errCode: string }
  | { readonly osError: string }
  | { readonly cause: string };

interface GateRefusal<Reason extends OkAssetOpenRefusalReason> {
  readonly ok: false;
  readonly reason: Reason;
  readonly details?: RefusalDetails;
}

export type StatKind = 'file' | 'other' | 'missing';

type FolderContainment = 'enforced' | 'lifted-for-single-file';

type AssetLocation =
  | { readonly kind: 'in-folder'; readonly folder: string; readonly containment: FolderContainment }
  | { readonly kind: 'absolute-path' };

interface OpenAssetOptions {
  readonly folderContainment: FolderContainment;
}

const CONTAINED: OpenAssetOptions = { folderContainment: 'enforced' };

export function extractPathExtension(path: string): string {
  const lastSep = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  const basename = lastSep >= 0 ? path.slice(lastSep + 1) : path;
  const dotIdx = basename.lastIndexOf('.');
  if (dotIdx <= 0) return '';
  return basename.slice(dotIdx + 1).toLowerCase();
}

interface SafeOpenDeps {
  readonly platform: NodeJS.Platform;
  readonly openPath: (canonical: string) => Promise<string>;
  readonly resolveCanonical?: (path: string) => string;
  readonly statKind?: (path: string) => StatKind;
}

interface OpenAssetDeps extends SafeOpenDeps {
  readonly projectPath: string;
}

interface RevealAssetDeps {
  readonly projectPath: string;
  readonly platform: NodeJS.Platform;
  readonly showItemInFolder: (canonical: string) => void;
  readonly resolveCanonical?: (path: string) => string;
  readonly statKind?: (path: string) => StatKind;
}

export function windowsTrimsNameEnd(segment: string): boolean {
  return segment !== '.' && segment !== '..' && (segment.endsWith('.') || segment.endsWith(' '));
}

function windowsReadsAnotherName(absolutePath: string): boolean {
  const pastRoot = absolutePath.slice(pathWin32.parse(absolutePath).root.length);
  return pastRoot.includes(':') || pastRoot.split(/[/\\]/).some(windowsTrimsNameEnd);
}

function resolveAndContain(
  requestedPath: string,
  location: AssetLocation,
  platform: NodeJS.Platform,
  resolveCanonical: (path: string) => string,
  statKind: (path: string) => StatKind,
):
  | { ok: true; canonical: string; kind: 'file' | 'other' }
  | GateRefusal<OkAssetRevealRefusalReason> {
  const p = platform === 'win32' ? pathWin32 : pathPosix;
  if (p.isAbsolute(requestedPath) !== (location.kind === 'absolute-path')) {
    return { ok: false, reason: 'path-escape' };
  }
  if (platform === 'win32' && windowsReadsAnotherName(requestedPath)) {
    return { ok: false, reason: 'path-escape', details: { cause: 'unsafe-name' } };
  }

  const joined =
    location.kind === 'absolute-path'
      ? p.normalize(requestedPath)
      : p.resolve(location.folder, requestedPath);

  let canonical: string;
  try {
    canonical = resolveCanonical(joined);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === 'ENOENT') return { ok: false, reason: 'not-found' };
    return {
      ok: false,
      reason: 'resolve-error',
      ...(code === undefined ? {} : { details: { errCode: code } }),
    };
  }

  if (
    location.kind === 'in-folder' &&
    location.containment === 'enforced' &&
    !isPathWithinBrain(canonical, location.folder, platform)
  ) {
    return { ok: false, reason: 'path-escape' };
  }

  const kind = statKind(canonical);
  if (kind === 'missing') {
    return { ok: false, reason: 'not-found' };
  }

  return { ok: true, canonical, kind };
}

function defaultResolveCanonical(path: string): string {
  return realpathSync(path);
}

function defaultStatKind(path: string): StatKind {
  try {
    return statSync(path).isFile() ? 'file' : 'other';
  } catch {
    return 'missing';
  }
}

function inBrainFolder(brainPath: string, containment: FolderContainment): AssetLocation {
  return { kind: 'in-folder', folder: brainPath, containment };
}

export async function openAssetSafely(
  deps: OpenAssetDeps,
  relPath: string,
  options: OpenAssetOptions = CONTAINED,
): Promise<AssetOpenResult> {
  const attempt = await openAssetAt(
    deps,
    relPath,
    inBrainFolder(deps.projectPath, options.folderContainment),
  );
  return attempt.ok ? attempt : { ok: false, reason: attempt.reason };
}

async function openAssetAt(
  deps: SafeOpenDeps,
  requestedPath: string,
  location: AssetLocation,
): Promise<{ ok: true } | GateRefusal<OkAssetOpenRefusalReason>> {
  const resolveCanonical = deps.resolveCanonical ?? defaultResolveCanonical;
  const statKind = deps.statKind ?? defaultStatKind;

  const contained = resolveAndContain(
    requestedPath,
    location,
    deps.platform,
    resolveCanonical,
    statKind,
  );
  if (!contained.ok) return contained;

  if (contained.kind !== 'file') {
    return { ok: false, reason: 'not-a-file' };
  }

  const ext = extractPathExtension(contained.canonical);
  if (
    ext === '' ||
    ext !== extractPathExtension(requestedPath) ||
    EXECUTABLE_BLOCKLIST_EXTENSIONS.has(ext)
  ) {
    return { ok: false, reason: 'extension-blocked' };
  }

  const osError = await deps.openPath(contained.canonical);
  if (osError !== '') {
    return { ok: false, reason: 'resolve-error', details: { osError } };
  }
  return { ok: true };
}

export async function revealAssetSafely(
  deps: RevealAssetDeps,
  relPath: string,
): Promise<AssetRevealResult> {
  return revealAssetAt(deps, relPath, inBrainFolder(deps.projectPath, 'enforced'));
}

async function revealAssetAt(
  deps: Omit<RevealAssetDeps, 'projectPath'>,
  requestedPath: string,
  location: AssetLocation,
): Promise<AssetRevealResult> {
  const resolveCanonical = deps.resolveCanonical ?? defaultResolveCanonical;
  const statKind = deps.statKind ?? defaultStatKind;

  const contained = resolveAndContain(
    requestedPath,
    location,
    deps.platform,
    resolveCanonical,
    statKind,
  );
  if (!contained.ok) return { ok: false, reason: contained.reason };

  deps.showItemInFolder(contained.canonical);
  return { ok: true };
}

export async function openAssetOrReveal(
  deps: OpenAssetDeps & Pick<RevealAssetDeps, 'showItemInFolder'>,
  relPath: string,
): Promise<AssetOpenResult> {
  const opened = await openAssetSafely(deps, relPath);
  if (opened.ok || !assetOpenRefusalRevealsInstead(opened.reason)) return opened;
  const revealed = await revealAssetSafely(deps, relPath);
  return { ...opened, reveal: revealed.ok ? 'dispatched' : revealed.reason };
}

interface OpenAssetForWindowDeps extends Omit<OpenAssetDeps, 'projectPath'> {
  readonly projectPath: string | undefined;
  readonly shownOrigin: string | null;
  readonly showItemInFolder: RevealAssetDeps['showItemInFolder'];
  readonly logRefusal: (reason: string, details?: { readonly reveal: string }) => void;
}

export async function openAssetForWindow(
  deps: OpenAssetForWindowDeps,
  relPath: string,
  options: Partial<OkAssetOpenOptions> | undefined,
): Promise<OkAssetOpenResult> {
  const { projectPath: brainPath, shownOrigin, logRefusal, ...opening } = deps;
  const withFallback = options?.revealIfRefused === true;
  if (withFallback && (typeof options.server !== 'string' || options.server !== shownOrigin)) {
    logRefusal('not-the-shown-brain');
    return { ok: false, reason: 'not-the-shown-brain' };
  }
  if (!brainPath) {
    logRefusal('path-escape');
    return { ok: false, reason: 'path-escape' };
  }
  const open = withFallback ? openAssetOrReveal : openAssetSafely;
  return logged(await open({ ...opening, projectPath: brainPath }, relPath), logRefusal);
}

function logged(
  outcome: AssetOpenResult,
  logRefusal: OpenAssetForWindowDeps['logRefusal'],
): AssetOpenResult {
  if (outcome.ok || outcome.reveal === 'dispatched') return outcome;
  logRefusal(outcome.reason, outcome.reveal === undefined ? undefined : { reveal: outcome.reveal });
  return outcome;
}

type FileUrlReading =
  | { readonly ok: true; readonly path: string }
  | { readonly ok: false; readonly cause: string };

function absolutePathOfFileUrl(url: string, platform: NodeJS.Platform): FileUrlReading {
  const parsed = URL.parse(url);
  if (parsed?.protocol !== 'file:') return { ok: false, cause: 'not-file-scheme' };
  if (parsed.host !== '') return { ok: false, cause: 'names-a-server' };
  try {
    return { ok: true, path: fileURLToPath(parsed, { windows: platform === 'win32' }) };
  } catch (err) {
    const error = err as NodeJS.ErrnoException;
    return { ok: false, cause: error.code ?? error.name };
  }
}

type FileLinkRefusalReason =
  | 'not-a-local-window'
  | 'not-a-local-file-url'
  | `markdown-${Extract<MarkdownFileOpening, { kind: 'not-opened' }>['reason']}`
  | OkAssetOpenRefusalReason;

interface FileLinkCaller<W> {
  readonly kind: OkDesktopWindowKind;
  readonly window: W;
}

export type DeviceBrainFolder = string & z.$brand<'device-brain-folder'>;

export function deviceBrainFolder(folder: string): DeviceBrainFolder {
  return folder as DeviceBrainFolder;
}

interface OpenFileLinkDeps<W> extends SafeOpenDeps {
  readonly caller: FileLinkCaller<W> | undefined;
  readonly localFolderOf: (window: W) => DeviceBrainFolder | undefined;
  readonly showItemInFolder: (canonical: string) => void;
  readonly openMarkdownFile: (canonical: string) => Promise<MarkdownFileOpening>;
  readonly log: (
    reason: FileLinkRefusalReason,
    details?: RefusalDetails | { readonly reveal: OkAssetRevealRefusalReason },
  ) => void;
}

function namesAPage(path: string): boolean {
  return isDocExtension(`.${extractPathExtension(path)}`);
}

function showsFilesOnThisComputer<W>(
  caller: FileLinkCaller<W>,
  localFolderOf: OpenFileLinkDeps<W>['localFolderOf'],
): boolean {
  return caller.kind === 'lone-file' || localFolderOf(caller.window) !== undefined;
}

export const LINK_OUTCOME_OF_ASSET_REFUSAL = {
  'path-escape': 'blocked',
  'not-a-file': 'blocked',
  'extension-blocked': 'blocked',
  'not-found': 'not-found',
  'resolve-error': 'failed',
} as const satisfies Record<OkAssetOpenRefusalReason, Exclude<LoneFileLinkOutcome, 'opened'>>;

const ABSOLUTE_PATH: AssetLocation = { kind: 'absolute-path' };

export async function openFileLinkSafely<W>(
  deps: OpenFileLinkDeps<W>,
  url: string,
): Promise<LoneFileLinkOutcome> {
  if (deps.caller === undefined) {
    deps.log('not-a-local-window');
    return 'blocked';
  }
  const local = showsFilesOnThisComputer(deps.caller, deps.localFolderOf);
  const reading = absolutePathOfFileUrl(url, deps.platform);
  if (!reading.ok) {
    deps.log('not-a-local-file-url', { cause: reading.cause });
    return 'blocked';
  }
  const { path } = reading;
  if (namesAPage(path)) {
    const page = resolveAndContain(
      path,
      ABSOLUTE_PATH,
      deps.platform,
      deps.resolveCanonical ?? defaultResolveCanonical,
      deps.statKind ?? defaultStatKind,
    );
    if (!page.ok) {
      deps.log(page.reason, page.details);
      return LINK_OUTCOME_OF_ASSET_REFUSAL[page.reason];
    }
    if (page.kind === 'file') {
      if (!namesAPage(page.canonical)) {
        deps.log('extension-blocked');
        return 'blocked';
      }
      const opening = await deps.openMarkdownFile(page.canonical);
      if (opening.kind === 'opened') return 'opened';
      deps.log(`markdown-${opening.reason}`);
      return 'failed';
    }
  }
  if (!local) {
    deps.log('not-a-local-window');
    return 'blocked';
  }
  const opened = await openAssetAt(deps, path, ABSOLUTE_PATH);
  if (opened.ok) return 'opened';
  if (!assetOpenRefusalRevealsInstead(opened.reason)) {
    deps.log(opened.reason, opened.details);
    return LINK_OUTCOME_OF_ASSET_REFUSAL[opened.reason];
  }
  const revealed = await revealAssetAt(deps, path, ABSOLUTE_PATH);
  if (revealed.ok) return 'opened';
  deps.log(opened.reason, { reveal: revealed.reason });
  return LINK_OUTCOME_OF_ASSET_REFUSAL[revealed.reason];
}
