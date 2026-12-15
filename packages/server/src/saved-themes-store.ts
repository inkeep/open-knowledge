import {
  closeSync,
  constants,
  type Dirent,
  fstatSync,
  lstatSync,
  opendirSync,
  openSync,
  readSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join, parse, resolve } from 'node:path';
import {
  type Base16ParseError,
  type Base16Scheme,
  deriveSavedThemeId,
  parseBase16Scheme,
  parseSavedThemeId,
  SAVED_THEMES_DIRNAME,
  type SavedThemeIdError,
} from '@inkeep/openknowledge-core';
import { boundedErrnoCode, openKnowledgeUserHomeDir } from '@inkeep/openknowledge-core/server';
import { errnoCode } from './http/handler-utils.ts';
import { getLogger } from './logger.ts';
import {
  recordSavedThemeParseAttempt,
  recordSavedThemeParseFailure,
  recordSavedThemeScan,
  recordSavedThemeUsableCount,
} from './saved-themes-telemetry.ts';

const log = getLogger('saved-themes');

export const SCHEME_EXTENSIONS = ['.yaml', '.yml'] as const;

export const SAVED_THEME_DIRECTORY_ENTRY_CAP = 2_000;

export const SAVED_THEME_FILE_BYTE_LIMIT = 64 * 1024;

interface SavedThemeOk {
  ok: true;
  id: string;
  filename: string;
  scheme: Base16Scheme;
}

type SavedThemeWarningCode =
  | Base16ParseError['kind']
  | SavedThemeIdError
  | 'unsupported-extension-case'
  | 'duplicate-identity'
  | 'symlink'
  | 'not-regular-file'
  | 'file-too-large'
  | 'read-failed';

interface SavedThemeWarning {
  ok: false;
  filename: string;
  id?: string;
  code: SavedThemeWarningCode;
  errno?: string;
  conflictingFilenames?: string[];
}

export type SavedThemeEntry = SavedThemeOk | SavedThemeWarning;

export type SavedThemeScanResult =
  | {
      readonly state: 'scanned';
      readonly entries: SavedThemeEntry[];
      readonly nextAfter: string | undefined;
    }
  | { readonly state: 'unsearchable' }
  | { readonly state: 'unreadable'; readonly code: string | undefined };

export interface ScanSavedThemesOptions {
  root?: string;
  homedirOverride?: string;
  after?: string;
  limit?: number;
  observationCap?: number;
  compareIds?: (left: string, right: string) => number;
}

const inIdOrder = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0);

export function savedThemesDir(homedirOverride?: string): string {
  return resolve(openKnowledgeUserHomeDir(homedirOverride ?? homedir()), SAVED_THEMES_DIRNAME);
}

export function scanSavedThemes(options: ScanSavedThemesOptions = {}): SavedThemeScanResult {
  recordSavedThemeScan();
  const root = options.root ?? savedThemesDir(options.homedirOverride);
  const limit = options.limit ?? Number.POSITIVE_INFINITY;
  const { after, compareIds = inIdOrder } = options;

  const dirents: Dirent[] = [];
  let observationTruncated = false;
  try {
    const dir = opendirSync(root);
    try {
      const observationCap = options.observationCap ?? SAVED_THEME_DIRECTORY_ENTRY_CAP;
      while (dirents.length < observationCap) {
        const entry = dir.readSync();
        if (entry === null) break;
        dirents.push(entry);
      }
      observationTruncated = dir.readSync() !== null;
    } finally {
      try {
        dir.closeSync();
      } catch {}
    }
  } catch (err) {
    if (errnoCode(err) !== 'ENOENT') {
      log.warn(
        { root, reason: err instanceof Error ? err.message : String(err) },
        `failed to read saved-theme store at ${root} — treating as empty`,
      );
      return { state: 'unreadable', code: boundedErrnoCode(err) };
    }
    recordSavedThemeUsableCount(0);
    return { state: 'scanned', entries: [], nextAfter: undefined };
  }
  if (observationTruncated) {
    log.warn(
      { root, observationCap: dirents.length },
      `saved-theme store at ${root} holds more entries than one scan reads; it cannot be listed.`,
    );
    return { state: 'unsearchable' };
  }

  const groups = new Map<string, { readonly id: string; readonly filenames: string[] }>();
  for (const filename of dirents
    .filter(isSchemeCandidate)
    .map((d) => d.name)
    .sort()) {
    const derived = deriveSavedThemeId(schemeStem(filename));
    if (!derived.ok) continue;
    const group = groups.get(derived.id) ?? { id: derived.id, filenames: [] };
    group.filenames.push(filename);
    groups.set(derived.id, group);
  }

  const following = [...groups.values()]
    .filter(({ id }) => after === undefined || compareIds(id, after) > 0)
    .sort((left, right) => compareIds(left.id, right.id));
  const page = following.slice(0, limit);

  const entries: SavedThemeEntry[] = [];
  for (const { id, filenames } of page) {
    const filename = filenames[0];
    if (!filename) continue;
    if (filenames.length > 1) {
      entries.push({
        ok: false,
        filename,
        id,
        code: 'duplicate-identity',
        conflictingFilenames: filenames,
      });
      continue;
    }
    const entry = readSavedThemeFile(root, filename);
    if (entry) entries.push(entry);
  }
  recordSavedThemeUsableCount(entries.filter((entry) => entry.ok).length);
  return {
    state: 'scanned',
    entries,
    nextAfter: following.length > page.length ? page.at(-1)?.id : undefined,
  };
}

export function findClaimingFilenames(
  root: string,
  stem: string,
  options: { foldCase?: boolean } = {},
): { complete: boolean; filenames: string[] } {
  const claims = options.foldCase
    ? (name: string) => schemeStem(name).toLowerCase() === stem.toLowerCase()
    : (name: string) => schemeStem(name) === stem;
  const filenames: string[] = [];
  let dir: ReturnType<typeof opendirSync>;
  try {
    dir = opendirSync(root);
  } catch (err) {
    if (errnoCode(err) === 'ENOENT') return { complete: true, filenames };
    throw err;
  }

  try {
    for (let observed = 0; observed < SAVED_THEME_DIRECTORY_ENTRY_CAP; observed += 1) {
      const entry = dir.readSync();
      if (entry === null) return { complete: true, filenames: filenames.sort() };
      if (isSchemeCandidate(entry) && claims(entry.name)) filenames.push(entry.name);
    }
    return { complete: dir.readSync() === null, filenames: filenames.sort() };
  } finally {
    try {
      dir.closeSync();
    } catch {}
  }
}

export type SavedThemeLookup =
  | { readonly state: 'found'; readonly entry: SavedThemeEntry }
  | { readonly state: 'missing' }
  | { readonly state: 'unsearchable' }
  | { readonly state: 'unreadable'; readonly code: string | undefined };

export function lookupSavedTheme(
  id: string,
  options: Pick<ScanSavedThemesOptions, 'root' | 'homedirOverride'> = {},
): SavedThemeLookup {
  const parsed = parseSavedThemeId(id);
  if (!parsed.ok) return { state: 'missing' };
  const root = options.root ?? savedThemesDir(options.homedirOverride);
  let claims: ReturnType<typeof findClaimingFilenames>;
  try {
    claims = findClaimingFilenames(root, parsed.stem);
  } catch (err) {
    log.warn(
      { root, reason: err instanceof Error ? err.message : String(err) },
      `failed to read saved-theme store at ${root}; theme ${id} cannot be looked up`,
    );
    return { state: 'unreadable', code: boundedErrnoCode(err) };
  }
  if (!claims.complete) return { state: 'unsearchable' };
  const [filename, ...others] = claims.filenames;
  if (filename === undefined) return { state: 'missing' };
  if (others.length > 0) {
    return {
      state: 'found',
      entry: {
        ok: false,
        filename,
        id,
        code: 'duplicate-identity',
        conflictingFilenames: claims.filenames,
      },
    };
  }
  const entry = readSavedThemeFile(root, filename);
  return entry === null ? { state: 'missing' } : { state: 'found', entry };
}

function isSchemeCandidate(entry: Dirent): boolean {
  if (entry.name.startsWith('.')) return false;
  const lower = entry.name.toLowerCase();
  return SCHEME_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

export function schemeStem(filename: string): string {
  const lower = filename.toLowerCase();
  const extension = SCHEME_EXTENSIONS.find((ext) => lower.endsWith(ext));
  return extension ? filename.slice(0, -extension.length) : parse(filename).name;
}

function unreadableTheme(filename: string, id: string, err: unknown): SavedThemeWarning {
  const errno = boundedErrnoCode(err);
  return {
    ok: false,
    filename,
    id,
    code: 'read-failed',
    ...(errno === undefined ? {} : { errno }),
  };
}

export function readSavedThemeFile(root: string, filename: string): SavedThemeEntry | null {
  const derived = deriveSavedThemeId(parse(filename).name);
  if (!derived.ok) return { ok: false, filename, code: derived.code };
  if (!SCHEME_EXTENSIONS.some((ext) => filename.endsWith(ext))) {
    return { ok: false, filename, id: derived.id, code: 'unsupported-extension-case' };
  }

  const path = join(root, filename);
  try {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) {
      return { ok: false, filename, id: derived.id, code: 'symlink' };
    }
    if (!stat.isFile()) {
      return { ok: false, filename, id: derived.id, code: 'not-regular-file' };
    }
  } catch (err) {
    if (errnoCode(err) === 'ENOENT') return null;
    log.warn(
      { root, filename, reason: err instanceof Error ? err.message : String(err) },
      `failed to inspect saved theme ${filename} — listed as unreadable`,
    );
    return unreadableTheme(filename, derived.id, err);
  }

  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (err) {
    const code = errnoCode(err);
    if (code === 'ENOENT') return null;
    if (code === 'ELOOP') return { ok: false, filename, id: derived.id, code: 'symlink' };
    log.warn(
      { root, filename, reason: err instanceof Error ? err.message : String(err) },
      `failed to open saved theme ${filename} — listed as unreadable`,
    );
    return unreadableTheme(filename, derived.id, err);
  }

  let raw: string;
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      return { ok: false, filename, id: derived.id, code: 'not-regular-file' };
    }
    if (stat.size > SAVED_THEME_FILE_BYTE_LIMIT) {
      return { ok: false, filename, id: derived.id, code: 'file-too-large' };
    }

    const buffer = Buffer.alloc(SAVED_THEME_FILE_BYTE_LIMIT + 1);
    let bytesRead = 0;
    while (bytesRead < buffer.length) {
      const count = readSync(fd, buffer, bytesRead, buffer.length - bytesRead, null);
      if (count === 0) break;
      bytesRead += count;
    }
    if (bytesRead > SAVED_THEME_FILE_BYTE_LIMIT) {
      return { ok: false, filename, id: derived.id, code: 'file-too-large' };
    }
    raw = buffer.subarray(0, bytesRead).toString('utf-8');
  } catch (err) {
    log.warn(
      { root, filename, reason: err instanceof Error ? err.message : String(err) },
      `failed to read saved theme ${filename} — listed as unreadable`,
    );
    return unreadableTheme(filename, derived.id, err);
  } finally {
    try {
      closeSync(fd);
    } catch {}
  }

  recordSavedThemeParseAttempt();
  const parsed = parseBase16Scheme(raw);
  if (!parsed.ok) {
    recordSavedThemeParseFailure();
    return { ok: false, filename, id: derived.id, code: parsed.error.kind };
  }
  return { ok: true, id: derived.id, filename, scheme: parsed.scheme };
}
