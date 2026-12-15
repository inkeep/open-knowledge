import { createHash } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  type Base16Scheme,
  base16ToYaml,
  deriveSavedThemeId,
  deriveSavedThemeName,
  parseSavedThemeId,
  type SavedThemeIdError,
} from '@inkeep/openknowledge-core';
import { cloudStateDirectoryMode } from '@inkeep/openknowledge-core/constants/openknowledge-user-home';
import {
  atomicWriteFile,
  FileLockTimeoutError,
  openKnowledgeUserHomeDir,
  withFileLock,
} from '@inkeep/openknowledge-core/server';
import { tracedAtomicFs, tracedMkdir, tracedUnlinkSync } from './fs-traced.ts';
import {
  findClaimingFilenames,
  readSavedThemeFile,
  SCHEME_EXTENSIONS,
  savedThemesDir,
  schemeStem,
} from './saved-themes-store.ts';
import { recordSavedThemeDelete, recordSavedThemeSave } from './saved-themes-telemetry.ts';

const SAVE_EXTENSION = '.yaml';

interface SavedThemeWriteOptions {
  root?: string;
  homedirOverride?: string;
  lockTimeoutMs?: number;
}

interface SavedThemeConditionalWriteOptions extends SavedThemeWriteOptions {
  precondition?: () => boolean;
}

type WithPrecondition = SavedThemeWriteOptions & { precondition: () => boolean };
type WithoutPrecondition = SavedThemeWriteOptions & { precondition?: undefined };

type SavedThemeLockTimeoutResult = { ok: false; code: 'lock-timeout' };
type SavedThemePreconditionResult = { ok: false; code: 'precondition-failed' };

async function withSavedThemeWriteLock<T>(
  root: string,
  home: string,
  fn: () => Promise<T>,
  timeoutMs?: number,
): Promise<T | SavedThemeLockTimeoutResult> {
  const lockDir = resolve(openKnowledgeUserHomeDir(home));
  await tracedMkdir(lockDir, {
    recursive: true,
    mode: cloudStateDirectoryMode(lockDir, { home: home }),
  });
  const rootKey = createHash('sha256').update(resolve(root)).digest('hex').slice(0, 24);
  try {
    return await withFileLock(join(lockDir, `saved-themes-${rootKey}.lock`), fn, {
      timeoutMs,
    });
  } catch (error) {
    if (error instanceof FileLockTimeoutError) return { ok: false, code: 'lock-timeout' };
    throw error;
  }
}

function targetState(path: string): 'missing' | 'regular' | 'unsafe' {
  try {
    return lstatSync(path).isFile() ? 'regular' : 'unsafe';
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
    throw err;
  }
}

export type SavedThemeSaveResult =
  | { ok: true; id: string; filename: string }
  | { ok: false; code: 'name-taken'; heldWithoutId?: readonly string[] }
  | { ok: false; code: SavedThemeIdError }
  | SavedThemeLockTimeoutResult;

export async function saveSavedTheme(
  params: {
    name: string;
    stem?: string;
    scheme: Base16Scheme;
    extension?: (typeof SCHEME_EXTENSIONS)[number];
  } & SavedThemeWriteOptions,
): Promise<SavedThemeSaveResult> {
  const identity =
    params.stem !== undefined
      ? (() => {
          const derived = deriveSavedThemeId(params.stem);
          return derived.ok ? { ...derived, stem: params.stem } : derived;
        })()
      : deriveSavedThemeName(params.name);
  const derived = identity;
  if (!derived.ok) return { ok: false, code: derived.code };

  const home = params.homedirOverride ?? homedir();
  const root = params.root ?? savedThemesDir(home);
  return withSavedThemeWriteLock(
    root,
    home,
    async () => {
      const claims = findClaimingFilenames(root, derived.stem, { foldCase: true });
      if (!claims.complete) return { ok: false, code: 'name-taken' };
      if (claims.filenames.length > 0) {
        const heldWithoutId = claims.filenames.filter((name) => schemeStem(name) !== derived.stem);
        return heldWithoutId.length > 0
          ? { ok: false, code: 'name-taken', heldWithoutId }
          : { ok: false, code: 'name-taken' };
      }

      const filename = `${derived.stem}${params.extension ?? SAVE_EXTENSION}`;
      if (targetState(join(root, filename)) !== 'missing') {
        return { ok: false, code: 'name-taken' };
      }
      await tracedMkdir(root, {
        recursive: true,
        mode: cloudStateDirectoryMode(root, { home: home }),
      });
      await atomicWriteFile(join(root, filename), base16ToYaml(params.scheme), {
        fs: tracedAtomicFs,
        sweepStaleTmps: false,
      });
      recordSavedThemeSave();
      return { ok: true, id: derived.id, filename };
    },
    params.lockTimeoutMs,
  );
}

export type SavedThemeUpdateResult =
  | { ok: true; id: string; filename: string }
  | { ok: false; code: 'ambiguous-id' | 'invalid-id' | 'not-found' | 'unsafe-target' }
  | SavedThemeLockTimeoutResult;

export type SavedThemeConditionalUpdateResult =
  | SavedThemeUpdateResult
  | SavedThemePreconditionResult;

export function updateSavedTheme(
  params: { id: string; scheme: Base16Scheme } & WithPrecondition,
): Promise<SavedThemeConditionalUpdateResult>;
export function updateSavedTheme(
  params: { id: string; scheme: Base16Scheme } & WithoutPrecondition,
): Promise<SavedThemeUpdateResult>;
export async function updateSavedTheme(
  params: { id: string; scheme: Base16Scheme } & SavedThemeConditionalWriteOptions,
): Promise<SavedThemeConditionalUpdateResult> {
  const parsed = parseSavedThemeId(params.id);
  if (!parsed.ok) return { ok: false, code: 'invalid-id' };

  const home = params.homedirOverride ?? homedir();
  const root = params.root ?? savedThemesDir(home);
  return withSavedThemeWriteLock(
    root,
    home,
    async () => {
      if (params.precondition?.() === false) return { ok: false, code: 'precondition-failed' };
      const claims = findClaimingFilenames(root, parsed.stem);
      if (!claims.complete) return { ok: false, code: 'ambiguous-id' };
      const { filenames } = claims;
      if (filenames.length === 0) return { ok: false, code: 'not-found' };
      if (filenames.length > 1) return { ok: false, code: 'ambiguous-id' };

      const filename = filenames[0];
      if (!filename) return { ok: false, code: 'not-found' };
      if (!SCHEME_EXTENSIONS.some((ext) => filename.endsWith(ext))) {
        return { ok: false, code: 'unsafe-target' };
      }
      if (targetState(join(root, filename)) !== 'regular') {
        return { ok: false, code: 'unsafe-target' };
      }
      await atomicWriteFile(join(root, filename), base16ToYaml(params.scheme), {
        fs: tracedAtomicFs,
        sweepStaleTmps: false,
      });
      return { ok: true, id: params.id, filename };
    },
    params.lockTimeoutMs,
  );
}

export type SavedThemeDeleteResult =
  | { ok: true; existed: false }
  | { ok: true; existed: true; filename: string; scheme: Base16Scheme }
  | { ok: false; code: 'ambiguous-id' | 'invalid-id' | 'unusable-theme' }
  | SavedThemeLockTimeoutResult;

export type SavedThemeConditionalDeleteResult =
  | SavedThemeDeleteResult
  | SavedThemePreconditionResult;

export function deleteSavedTheme(
  params: { id: string } & WithPrecondition,
): Promise<SavedThemeConditionalDeleteResult>;
export function deleteSavedTheme(
  params: { id: string } & WithoutPrecondition,
): Promise<SavedThemeDeleteResult>;
export async function deleteSavedTheme(
  params: { id: string } & SavedThemeConditionalWriteOptions,
): Promise<SavedThemeConditionalDeleteResult> {
  const parsed = parseSavedThemeId(params.id);
  if (!parsed.ok) return { ok: false, code: 'invalid-id' };

  const home = params.homedirOverride ?? homedir();
  const root = params.root ?? savedThemesDir(home);
  return withSavedThemeWriteLock(
    root,
    home,
    async () => {
      if (params.precondition?.() === false) return { ok: false, code: 'precondition-failed' };
      const claims = findClaimingFilenames(root, parsed.stem);
      if (!claims.complete) return { ok: false, code: 'ambiguous-id' };
      const { filenames } = claims;
      if (filenames.length === 0) return { ok: true, existed: false };
      if (filenames.length > 1) return { ok: false, code: 'ambiguous-id' };

      const filename = filenames[0];
      if (!filename) return { ok: true, existed: false };
      const entry = readSavedThemeFile(root, filename);
      if (entry === null) return { ok: true, existed: false };
      if (!entry.ok) return { ok: false, code: 'unusable-theme' };

      tracedUnlinkSync(join(root, filename));
      recordSavedThemeDelete();
      return { ok: true, existed: true, filename, scheme: entry.scheme };
    },
    params.lockTimeoutMs,
  );
}
