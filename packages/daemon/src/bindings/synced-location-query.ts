import type {
  CloudFolderCommandFailureReason,
  CloudFolderPauseReason,
} from '@inkeep/openknowledge-core/desktop-bridge';
import {
  isFolderRelPath,
  type SyncedEntry,
  type SyncedItem,
  type SyncedLocationResult,
} from '../synced-location.ts';
import type { FolderCommand } from './folder-host.ts';

export type { SyncedEntry, SyncedItem } from '../synced-location.ts';

export type SyncedLocation =
  | {
      readonly kind: 'synced';
      readonly folder: string;
      readonly relPath: string;
      readonly entry: SyncedEntry;
    }
  | { readonly kind: 'not-bound' }
  | { readonly kind: 'not-in-folder' }
  | { readonly kind: 'folder-missing' }
  | { readonly kind: 'disk-error' }
  | { readonly kind: 'invalid-item' }
  | { readonly kind: 'unanswered'; readonly reason: 'busy' | 'error' };

export interface SyncedLocationHost {
  readonly folder: string;
  readonly pauseReason: CloudFolderPauseReason | null;
  readonly answering: boolean;
  readonly starting: boolean;
  whenAnswering(): Promise<boolean>;
  ask(
    command: FolderCommand,
  ): Promise<
    | { readonly ok: true; readonly result: unknown }
    | { readonly ok: false; readonly reason: CloudFolderCommandFailureReason }
  >;
}

export interface SyncedLocationQueryDeps {
  bindingFor(brainUrl: string): { readonly folder: string } | null;
  hostFor(brainUrl: string): SyncedLocationHost | null;
}

const NOT_BOUND = { kind: 'not-bound' } as const satisfies SyncedLocation;
const NOT_IN_FOLDER = { kind: 'not-in-folder' } as const satisfies SyncedLocation;

type AnswerDecoders = {
  readonly [Kind in SyncedLocationResult['kind']]: (
    folder: string,
    answer: object,
  ) => SyncedLocation;
};

const DECODE_ANSWER: AnswerDecoders = {
  located: (folder, answer) => {
    const relPath: unknown = Reflect.get(answer, 'relPath');
    const entry: unknown = Reflect.get(answer, 'entry');
    if (typeof relPath !== 'string') return NOT_IN_FOLDER;
    const named =
      (relPath === '' && entry === 'folder') ||
      (isFolderRelPath(relPath) && (entry === 'file' || entry === 'folder'));
    return named ? { kind: 'synced', folder, relPath, entry } : NOT_IN_FOLDER;
  },
  'not-in-folder': () => NOT_IN_FOLDER,
  'folder-missing': () => ({ kind: 'folder-missing' }),
  'disk-error': () => ({ kind: 'disk-error' }),
  refused: (_folder, answer) =>
    Reflect.get(answer, 'reason') === 'invalid-item' ? { kind: 'invalid-item' } : NOT_BOUND,
};

function isAnswerKind(kind: unknown): kind is SyncedLocationResult['kind'] {
  return typeof kind === 'string' && Object.hasOwn(DECODE_ANSWER, kind);
}

function answeredSyncedLocation(folder: string, value: unknown): SyncedLocation {
  if (typeof value !== 'object' || value === null) return NOT_IN_FOLDER;
  const kind: unknown = Reflect.get(value, 'kind');
  return isAnswerKind(kind) ? DECODE_ANSWER[kind](folder, value) : NOT_IN_FOLDER;
}

export function createSyncedLocationQuery(
  deps: SyncedLocationQueryDeps,
): (brainUrl: string, item: SyncedItem) => Promise<SyncedLocation> {
  return async (brainUrl, item) => {
    const binding = deps.bindingFor(brainUrl);
    const host = deps.hostFor(brainUrl);
    if (binding === null || host === null || host.folder !== binding.folder) return NOT_BOUND;
    if (host.pauseReason === 'folder-missing') return { kind: 'folder-missing' };
    if (!host.answering && !(host.starting && (await host.whenAnswering()))) return NOT_BOUND;
    const outcome = await host.ask({ kind: 'synced-location', item });
    if (outcome.ok) return answeredSyncedLocation(host.folder, outcome.result);
    if (outcome.reason === 'not-bound') return NOT_BOUND;
    return { kind: 'unanswered', reason: outcome.reason === 'busy' ? 'busy' : 'error' };
  };
}
