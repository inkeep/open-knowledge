import { getSystemErrorName } from 'node:util';
import { NO_REPLACE_PUBLICATION_UNSUPPORTED } from '@inkeep/openknowledge-daemon';

export interface EntriesLeft {
  readonly names: readonly string[];
  readonly count: number;
}

export type DiskChange =
  | { readonly kind: 'folder-at-path' }
  | { readonly kind: 'file-in-path' }
  | { readonly kind: 'link-loop' }
  | {
      readonly kind: 'old-folder-on-disk';
      readonly relPath: string;
      readonly holding?: EntriesLeft;
    };

export type FolderWait =
  | {
      readonly kind: 'content-moving';
      readonly relPath: string;
      readonly holding: EntriesLeft;
      readonly movingTo: readonly string[];
    }
  | { readonly kind: 'folder-moving-away'; readonly movingTo: string };

interface FailureCause {
  readonly code?: string;
  readonly message: string;
}

export type PublicationFailure = FailureCause &
  (
    | { readonly needs?: DiskChange; readonly waitsOn?: never }
    | { readonly needs?: never; readonly waitsOn: FolderWait }
  );

export type FileFailureClass =
  | { readonly stops: 'pass' }
  | { readonly stops: 'page'; readonly failure: PublicationFailure };

const ENTRIES_NAMED = 3;

export class FolderRenameConflict extends Error {
  readonly oldPath: string;
  readonly holding: readonly string[];

  constructor(oldPath: string, holding: readonly string[] = []) {
    super('Folder rename conflicts with local files');
    this.oldPath = oldPath;
    this.holding = holding;
  }
}

export class FolderContentStillMoving extends Error {
  readonly code = 'FOLDER_CONTENT_MOVING';
  readonly oldPath: string;
  readonly holding: readonly string[];
  readonly movingTo: readonly string[];

  constructor(oldPath: string, holding: readonly string[], movingTo: readonly string[]) {
    super('Folder rename waits for items still moving out of its old folder');
    this.oldPath = oldPath;
    this.holding = holding;
    this.movingTo = movingTo;
  }
}

export class FolderRenameTargetTaken extends Error {
  readonly code = 'FOLDER_TARGET_TAKEN';
  readonly folderId: string;
  readonly livePath: string;

  constructor(folderId: string, livePath: string) {
    super('Folder rename waits for another folder to move away from its new name');
    this.folderId = folderId;
    this.livePath = livePath;
  }
}

function entriesLeft(holding: readonly string[]): EntriesLeft {
  return { names: holding.slice(0, ENTRIES_NAMED), count: holding.length };
}

const OS_ERROR_CODE = /^E[A-Z0-9]+$/;
const NATIVE_OS_ERROR = /\(os error (\d+)\)$/;
const NATIVE_FAILURE_CODES = new Set(['GenericFailure', NO_REPLACE_PUBLICATION_UNSUPPORTED]);
const WINDOWS_DISK_FULL = new Set([39, 112]);
const WHOLE_PASS = new Set(['ENOSPC', 'EDQUOT', 'EROFS', 'EMFILE', 'ENFILE']);
const NEEDS_DISK_CHANGE: Readonly<Record<string, DiskChange>> = {
  EISDIR: { kind: 'folder-at-path' },
  ENOTDIR: { kind: 'file-in-path' },
  ELOOP: { kind: 'link-loop' },
};

function systemErrorCode(error: Error, code: string, platform: NodeJS.Platform) {
  if (OS_ERROR_CODE.test(code)) return code;
  if (!NATIVE_FAILURE_CODES.has(code)) return undefined;
  const raw = NATIVE_OS_ERROR.exec(error.message)?.[1];
  if (raw === undefined) return undefined;
  const errno = Number(raw);
  if (platform === 'win32') return WINDOWS_DISK_FULL.has(errno) ? 'ENOSPC' : code;
  return getSystemErrorName(-errno);
}

export function classifyFileFailure(
  error: unknown,
  platform: NodeJS.Platform = process.platform,
): FileFailureClass | undefined {
  if (error instanceof FolderRenameConflict)
    return {
      stops: 'page',
      failure: {
        message: error.message,
        needs: {
          kind: 'old-folder-on-disk',
          relPath: error.oldPath,
          ...(error.holding.length === 0 ? {} : { holding: entriesLeft(error.holding) }),
        },
      },
    };
  if (error instanceof FolderContentStillMoving)
    return {
      stops: 'page',
      failure: {
        code: error.code,
        message: error.message,
        waitsOn: {
          kind: 'content-moving',
          relPath: error.oldPath,
          holding: entriesLeft(error.holding),
          movingTo: error.movingTo,
        },
      },
    };
  if (error instanceof FolderRenameTargetTaken)
    return {
      stops: 'page',
      failure: {
        code: error.code,
        message: error.message,
        waitsOn: { kind: 'folder-moving-away', movingTo: error.livePath },
      },
    };
  if (!(error instanceof Error) || !('code' in error) || typeof error.code !== 'string')
    return undefined;
  const code = error.code;
  const system = systemErrorCode(error, code, platform);
  if (system === undefined) return undefined;
  if (WHOLE_PASS.has(system)) return { stops: 'pass' };
  const needs = NEEDS_DISK_CHANGE[system];
  return {
    stops: 'page',
    failure: { code, message: error.message, ...(needs === undefined ? {} : { needs }) },
  };
}

export interface RememberedFailure {
  readonly relPath: string;
  readonly failure: PublicationFailure;
}

export class FailureMemory {
  readonly #entries = new Map<string, RememberedFailure>();
  readonly #warn: (key: string, remembered: RememberedFailure, error: unknown) => void;

  constructor(warn: (key: string, remembered: RememberedFailure, error: unknown) => void) {
    this.#warn = warn;
  }

  recall(key: string): RememberedFailure | undefined {
    return this.#entries.get(key);
  }

  record(key: string, remembered: RememberedFailure, error: unknown): void {
    const previous = this.#entries.get(key)?.failure;
    const { failure } = remembered;
    if ((previous?.code ?? previous?.message) !== (failure.code ?? failure.message))
      this.#warn(key, remembered, error);
    this.#entries.set(key, remembered);
  }

  forget(key: string): void {
    this.#entries.delete(key);
  }

  forgetUnless(keep: (key: string, remembered: RememberedFailure) => boolean): void {
    for (const [key, remembered] of this.#entries)
      if (!keep(key, remembered)) this.#entries.delete(key);
  }
}

export function describePublicationFailure({ code, message }: PublicationFailure): string {
  if (code === undefined || !message.startsWith(`${code}: `)) return message;
  const detail = message.indexOf(', ');
  return detail === -1 ? message : message.slice(0, detail);
}
