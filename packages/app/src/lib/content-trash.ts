import {
  classifyPublicApiError,
  isPublicApiRouteNotFound,
  OPERATION_REFUSAL_REASONS_BY_SLUG,
  type OperationRefusalReason,
  PublicTrashRestoreSchema,
  publicApiNotFoundResource,
  ReadableTrashEntrySchema,
  type StillMovingRefusal,
  StillMovingRefusalSchema,
} from '@inkeep/openknowledge-core/public-api';
import {
  type DeletePathSuccess,
  ProblemDetailsSchema,
  type TrashEntry,
} from '@inkeep/openknowledge-core/schemas/api';
import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import { i18n } from '@lingui/core';
import { msg, plural, t } from '@lingui/core/macro';
import { createElement, Fragment, type ReactNode, useSyncExternalStore } from 'react';
import { renderEntityName } from '@/components/entity-name';
import {
  type BrainRequestScope,
  cutInFlight,
  takeBrainRequestScope,
} from '@/lib/public-api-client';
import { renderLocalizedMessage } from '@/lib/render-localized-message';
import { msUntil } from '@/lib/time';
import { type ToastId, toast } from '@/lib/toast';
import { assetFileName } from './asset-file-name';
import { callBrainApi, connectBrainApi } from './brain-api-support';
import { getBrainScopeGeneration, registerBrainScopeReset } from './brain-scope';
import { emitDocumentsChanged } from './documents-events';
import { resolveErrorMessage } from './error-state';
import { folderSyncPausedMessage } from './folder-sync-refusal';
import { isolatePath } from './path-utils';
import {
  failedOpenWriteGuidance,
  publicApiCall,
  refusedAfterFailedOpen,
} from './public-api-failure';
import { clientOutdatedGuidance, unreadableAnswerGuidance } from './public-api-guidance';
import { brainNameOf } from './shown-brain-listing';
import { formatToolList } from './tool-list-format';

export interface TreeItem {
  readonly kind: TrashEntry['kind'];
  readonly path: string;
}

export interface TreeMove {
  readonly from: string;
  readonly to: string;
}

export interface TrashedItem {
  readonly id: string;
  readonly item: TreeItem;
  readonly label: string;
  readonly expiresAt?: string;
}

type ItemPlace =
  | { readonly in: 'tree'; readonly items: readonly TreeItem[] }
  | { readonly in: 'trash'; readonly entries: readonly TrashedItem[] };

type PlacedStep = Extract<FileOpStep, { readonly place: ItemPlace }>;

export type FileOpStep =
  | { readonly kind: 'delete' | 'create'; readonly label: string; readonly place: ItemPlace }
  | {
      readonly kind: 'rename' | 'move';
      readonly label: string | number;
      readonly moves: readonly TreeMove[];
    };

export type FileOpDirection = 'undo' | 'redo';

export interface FileOpPerformer {
  readonly move: (moves: readonly TreeMove[]) => Promise<{
    readonly moved: readonly TreeMove[];
    readonly failure: string | null;
    readonly unconfirmed?: boolean;
  }>;
  readonly trash: (items: readonly TreeItem[]) => Promise<{
    readonly trashed: readonly TrashedItem[];
    readonly failure: string | null;
    readonly unconfirmed?: boolean;
  }>;
}

type TrashRestoreRefusal =
  | 'not-found'
  | 'stale'
  | 'no-trash'
  | 'name-taken'
  | 'credentials-path'
  | 'unreadable'
  | 'retryable';

type RestoreFailureCause =
  | 'forbidden'
  | 'client-outdated'
  | 'project-open-failed'
  | 'other'
  | { readonly kind: 'folder-sync-paused'; readonly message: string };

export type TrashRestoreOutcome =
  | {
      readonly ok: true;
      readonly deletedPath: string;
      readonly restoredPath: string;
      readonly filesMissing: boolean;
    }
  | {
      readonly ok: false;
      readonly refusal: TrashRestoreRefusal;
      readonly cause: RestoreFailureCause;
      readonly reason?: ExplainedRefusalReason;
    };

const FINAL_REFUSALS: ReadonlyMap<string, TrashRestoreRefusal> = new Map(
  Object.entries({
    trash_entry_stale: 'stale',
    not_supported: 'no-trash',
    already_exists: 'name-taken',
    reserved_name: 'credentials-path',
  } satisfies Partial<Record<OperationRefusalReason, TrashRestoreRefusal>>),
);

const RESTORE_TRASH_ENTRY = publicApiCall((api) => api.brains.trash.restore);

function restoreRefusal(error: unknown): TrashRestoreRefusal {
  const failure = classifyPublicApiError(error);
  if (failure.code === 'NOT_FOUND')
    return isPublicApiRouteNotFound(error) || publicApiNotFoundResource(error) !== undefined
      ? 'retryable'
      : 'not-found';
  const data = failure.defined ? failure.data : undefined;
  const reason =
    typeof data === 'object' && data !== null ? Reflect.get(data, 'reason') : undefined;
  return (typeof reason === 'string' ? FINAL_REFUSALS.get(reason) : undefined) ?? 'retryable';
}

const REFUSAL_SENTENCES = {
  git_operation: () => t`Git is working in this brain's folder. Try again once Git finishes.`,
  in_conflict: () =>
    t`A file in this brain has a conflict waiting to be resolved. Try again once it's resolved.`,
  busy: () => t`This brain is busy with other work. Try again shortly.`,
  reserved_name: () => t`This path is reserved for the brain's own files or for credentials files.`,
} satisfies Partial<Record<OperationRefusalReason, () => string>>;

export type ExplainedRefusalReason = keyof typeof REFUSAL_SENTENCES;

function explainedReason(reason: unknown): ExplainedRefusalReason | undefined {
  return typeof reason === 'string' && Object.hasOwn(REFUSAL_SENTENCES, reason)
    ? (reason as ExplainedRefusalReason)
    : undefined;
}

export function refusalSentence(reason: ExplainedRefusalReason): string {
  return REFUSAL_SENTENCES[reason]();
}

export function restoreRefusalReason(error: unknown): ExplainedRefusalReason | undefined {
  const failure = classifyPublicApiError(error);
  if (!failure.defined || typeof failure.data !== 'object' || failure.data === null)
    return undefined;
  return explainedReason(Reflect.get(failure.data, 'reason'));
}

const PROBLEM_TYPE_PREFIX = 'urn:openknowledge:error:';

function stillMovingSentence({ folder, items, total }: StillMovingRefusal): string {
  const shown = items.map((item) => escapeNameForDisplay(item.path));
  const rest = total - shown.length;
  const names = formatToolList(
    rest > 0 ? [...shown, plural(rest, { one: '# more', other: '# more' })] : shown,
    i18n.locale,
  );
  const place = escapeNameForDisplay(folder);
  return plural(total, {
    one: `Nothing was deleted: ${names} in ${place} is still moving. Try again once it has moved.`,
    other: `Nothing was deleted: ${names} in ${place} are still moving. Try again once they have moved.`,
  });
}

export function deleteRefusalSentence(problem: unknown): string | undefined {
  const parsed = ProblemDetailsSchema.safeParse(problem);
  if (!parsed.success) return undefined;
  const slug = parsed.data.type.slice(PROBLEM_TYPE_PREFIX.length);
  const reason = explainedReason(OPERATION_REFUSAL_REASONS_BY_SLUG[slug]);
  if (reason === undefined) return undefined;
  const moving = StillMovingRefusalSchema.safeParse(parsed.data.stillMoving);
  return reason === 'busy' && moving.success
    ? stillMovingSentence(moving.data)
    : refusalSentence(reason);
}

function failureCause(error: unknown): RestoreFailureCause {
  const paused = folderSyncPausedMessage(error);
  if (paused !== undefined) return { kind: 'folder-sync-paused', message: paused };
  if (refusedAfterFailedOpen(error)) return 'project-open-failed';
  const kind = classifyPublicApiError(error).kind;
  return kind === 'forbidden' || kind === 'client-outdated' ? kind : 'other';
}

const OPPOSITE: Readonly<Record<FileOpDirection, FileOpDirection>> = { undo: 'redo', redo: 'undo' };

let retentionDays: number | undefined;
let deleteUndo = false;
let stacks: Readonly<Record<FileOpDirection, readonly FileOpStep[]>> = { undo: [], redo: [] };
let performer: FileOpPerformer | null = null;
let queue: Promise<unknown> = Promise.resolve();
const saving = new Set<Promise<unknown>>();
const undoToasts = new Set<ToastId>();
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

registerBrainScopeReset(() => {
  retentionDays = undefined;
  deleteUndo = false;
  stacks = { undo: [], redo: [] };
  performer = null;
  queue = Promise.resolve();
  saving.clear();
  for (const id of undoToasts) toast.clear(id);
  undoToasts.clear();
  notify();
});

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function setContentTrashRetentionDays(days: number | undefined): void {
  if (days === retentionDays) return;
  retentionDays = days;
  notify();
}

function getContentTrashRetentionDays(): number | undefined {
  return retentionDays;
}

export function setDeleteUndo(enabled: boolean): void {
  if (enabled === deleteUndo) return;
  deleteUndo = enabled;
  notify();
}

function getDeleteUndo(): boolean {
  return deleteUndo;
}

export function useDeleteUndo(): boolean {
  return useSyncExternalStore(subscribe, getDeleteUndo, getDeleteUndo);
}

export function useContentTrashRetentionDays(): number | undefined {
  return useSyncExternalStore(
    subscribe,
    getContentTrashRetentionDays,
    getContentTrashRetentionDays,
  );
}

function setStacks(next: Readonly<Record<FileOpDirection, readonly FileOpStep[]>>): void {
  stacks = next;
  notify();
}

function stepSize(step: FileOpStep): number {
  if ('moves' in step) return step.moves.length;
  return step.place.in === 'trash' ? step.place.entries.length : step.place.items.length;
}

function itemsLabel(labels: readonly string[]): string {
  const [only] = labels;
  if (labels.length === 1 && only !== undefined) return only;
  return plural(labels.length, { one: '# item', other: '# items' });
}

function trashPlace(entries: readonly TrashedItem[]): Pick<PlacedStep, 'label' | 'place'> {
  return {
    label: itemsLabel(entries.map((entry) => entry.label)),
    place: { in: 'trash', entries },
  };
}

function inTrash(step: PlacedStep, entries: readonly TrashedItem[]): PlacedStep {
  return { ...step, ...trashPlace(entries) };
}

export function trashedItem(
  item: TreeItem,
  label: string,
  answer: DeletePathSuccess,
): TrashedItem | null {
  if (answer.trashEntryId == null) return null;
  return {
    id: answer.trashEntryId,
    item,
    label,
    ...(answer.trashEntryExpiresAt === undefined ? {} : { expiresAt: answer.trashEntryExpiresAt }),
  };
}

export function deleteStep(trashed: readonly TrashedItem[]): PlacedStep | null {
  if (trashed.length === 0) return null;
  return { kind: 'delete', ...trashPlace(trashed) };
}

function recordable(step: FileOpStep): boolean {
  if (retentionDays !== undefined) return true;
  return deleteUndo && !('moves' in step) && step.kind === 'delete' && step.place.in === 'trash';
}

export function recordFileOp(step: FileOpStep): void {
  if (stepSize(step) === 0 || !recordable(step)) return;
  setStacks({ undo: [...stacks.undo, step], redo: [] });
}

export function replaceFileOp(previous: FileOpStep, next: FileOpStep | null): void {
  if (!stacks.undo.includes(previous)) return;
  setStacks({
    ...stacks,
    undo: stacks.undo.flatMap((step) => (step !== previous ? [step] : next === null ? [] : [next])),
  });
}

function pruneTrashed(keep: (entry: TrashedItem) => boolean): {
  readonly next: Readonly<Record<FileOpDirection, readonly FileOpStep[]>>;
  readonly changed: boolean;
} {
  let changed = false;
  const prune = (steps: readonly FileOpStep[]) =>
    steps.flatMap((step): FileOpStep[] => {
      if ('moves' in step || step.place.in !== 'trash') return [step];
      const entries = step.place.entries.filter(keep);
      if (entries.length === step.place.entries.length) return [step];
      changed = true;
      return entries.length === 0 ? [] : [inTrash(step, entries)];
    });
  const next = { undo: prune(stacks.undo), redo: prune(stacks.redo) };
  return { next, changed };
}

function forgetExpired(): void {
  const now = Date.now();
  const { next, changed } = pruneTrashed((entry) => {
    if (entry.expiresAt === undefined) return true;
    const left = msUntil(entry.expiresAt, now);
    return left !== null && left > 0;
  });
  if (changed) setStacks(next);
}

export function hasFileOp(direction: FileOpDirection): boolean {
  forgetExpired();
  if (stacks[direction].length > 0) return true;
  return direction === 'undo' && (retentionDays !== undefined || deleteUndo) && saving.size > 0;
}

export function registerFileOpPerformer(next: FileOpPerformer): () => void {
  performer = next;
  return () => {
    if (performer === next) performer = null;
  };
}

function forgetTrashed(keep: (entry: TrashedItem) => boolean): void {
  setStacks(pruneTrashed(keep).next);
}

export function forgetTrashEntry(entryId: string): void {
  forgetTrashed((entry) => entry.id !== entryId);
}

export function forgetEveryTrashEntry(): void {
  forgetTrashed(() => false);
}

const ReadableRestoreSchema = PublicTrashRestoreSchema.extend({ entry: ReadableTrashEntrySchema });

export async function restoreTrashEntry(
  id: string,
  scope?: BrainRequestScope,
): Promise<TrashRestoreOutcome> {
  let answer: unknown;
  try {
    const brain = await connectBrainApi('except-outputs', scope === undefined ? {} : { scope });
    answer = await callBrainApi(RESTORE_TRASH_ENTRY, brain, (restore, brainId) =>
      restore({ brainId, entryId: id }),
    );
  } catch (error) {
    if (classifyPublicApiError(error).source !== 'api') throw error;
    const refusal = restoreRefusal(error);
    if (refusal !== 'retryable') forgetTrashed((entry) => entry.id !== id);
    const reason = restoreRefusalReason(error);
    return {
      ok: false,
      refusal,
      cause: failureCause(error),
      ...(reason === undefined ? {} : { reason }),
    };
  }
  forgetTrashed((entry) => entry.id !== id);
  emitDocumentsChanged(['files', 'backlinks', 'graph']);
  const parsed = ReadableRestoreSchema.safeParse(answer);
  if (!parsed.success) {
    console.warn('[content-trash] restore answer schema drift', { issues: parsed.error.issues });
    return { ok: false, refusal: 'unreadable', cause: 'other' };
  }
  const { entry, restoredPath, filesMissing } = parsed.data;
  return { ok: true, deletedPath: entry.path, restoredPath, filesMissing };
}

export function restoreFailureMessage(
  label: ReactNode,
  outcome: Pick<Extract<TrashRestoreOutcome, { ok: false }>, 'refusal' | 'cause' | 'reason'>,
) {
  if (outcome.refusal === 'not-found')
    return retentionDays === undefined
      ? renderLocalizedMessage(msg({ message: '{label} can no longer be restored.' }), {
          label,
        })
      : renderLocalizedMessage(msg({ message: '{label} is no longer in the trash.' }), {
          label,
        });
  if (outcome.refusal === 'name-taken')
    return renderLocalizedMessage(
      msg({
        message: "Couldn't restore {label} because every name it could come back under is taken.",
      }),
      { label },
    );
  if (outcome.refusal === 'credentials-path')
    return renderLocalizedMessage(
      msg({
        message:
          "Couldn't restore {label} because the folder it was in was moved or renamed, which would make it a credentials file that the brain does not store.",
      }),
      { label },
    );
  if (outcome.refusal === 'unreadable') {
    const guidance = unreadableAnswerGuidance();
    return renderLocalizedMessage(msg({ message: '{label} was restored. {guidance}' }), {
      label,
      guidance: createElement(Fragment, null, guidance),
    });
  }
  if (outcome.refusal === 'stale')
    return renderLocalizedMessage(
      msg({
        message: "{label} was changed again after it was deleted, so this delete can't be undone.",
      }),
      { label },
    );
  if (outcome.refusal === 'no-trash')
    return renderLocalizedMessage(
      msg({ message: "Couldn't restore {label}, because this brain doesn't keep deleted items." }),
      { label },
    );
  if (outcome.reason !== undefined && typeof outcome.cause !== 'object') {
    const guidance = refusalSentence(outcome.reason);
    return renderLocalizedMessage(msg({ message: "Couldn't restore {label}. {guidance}" }), {
      label,
      guidance: createElement(Fragment, null, guidance),
    });
  }
  return couldNotRestore(label, outcome.cause);
}

function couldNotRestore(label: ReactNode, cause: RestoreFailureCause) {
  if (typeof cause === 'object') {
    const { message } = cause;
    return renderLocalizedMessage(msg({ message: "Couldn't restore {label}. {message}" }), {
      label,
      message: createElement(Fragment, null, message),
    });
  }
  if (cause === 'forbidden')
    return renderLocalizedMessage(msg({ message: "You can't restore {label}." }), { label });
  if (cause === 'client-outdated' || cause === 'project-open-failed') {
    const guidance =
      cause === 'client-outdated' ? clientOutdatedGuidance() : failedOpenWriteGuidance();
    return renderLocalizedMessage(msg({ message: "Couldn't restore {label}. {guidance}" }), {
      label,
      guidance: createElement(Fragment, null, guidance),
    });
  }
  return renderLocalizedMessage(msg({ message: "Couldn't restore {label}. Try again." }), {
    label,
  });
}

function filesMissingMessage(label: ReactNode) {
  return renderLocalizedMessage(
    msg({ message: 'Restored {label}, but its files were no longer in the trash.' }),
    { label },
  );
}

function failureMessage(label: ReactNode, direction: FileOpDirection, reason: string) {
  return direction === 'undo'
    ? renderLocalizedMessage(msg({ message: "Couldn't undo the change to {label}: {reason}" }), {
        label,
        reason: createElement(Fragment, null, reason),
      })
    : renderLocalizedMessage(msg({ message: "Couldn't redo the change to {label}: {reason}" }), {
        label,
        reason: createElement(Fragment, null, reason),
      });
}

function stepLabel(step: FileOpStep) {
  if ('moves' in step) {
    return typeof step.label === 'number'
      ? plural(step.label, { one: '# item', other: '# items' })
      : renderEntityName(step.label);
  }
  return stepSize(step) === 1 ? renderEntityName(step.label) : step.label;
}

function doneMessage(step: FileOpStep, direction: FileOpDirection) {
  const label = stepLabel(step);
  const undone = direction === 'undo';
  switch (step.kind) {
    case 'delete':
      return undone
        ? renderLocalizedMessage(msg({ message: 'Restored {label}' }), { label })
        : renderLocalizedMessage(msg({ message: 'Deleted {label}' }), { label });
    case 'create':
      return undone
        ? renderLocalizedMessage(msg({ message: 'Undid creation of {label}' }), { label })
        : renderLocalizedMessage(msg({ message: 'Redid creation of {label}' }), { label });
    case 'rename':
      return undone
        ? renderLocalizedMessage(msg({ message: 'Undid rename of {label}' }), { label })
        : renderLocalizedMessage(msg({ message: 'Redid rename of {label}' }), { label });
    case 'move':
      return undone
        ? renderLocalizedMessage(msg({ message: 'Undid move of {label}' }), { label })
        : renderLocalizedMessage(msg({ message: 'Redid move of {label}' }), { label });
  }
}

async function restoreEntries(
  entries: readonly TrashedItem[],
  scope: BrainRequestScope,
): Promise<{
  readonly restored: readonly RestoredItem[];
  readonly filesMissing: boolean;
  readonly unanswered: readonly TrashedItem[];
  readonly unconfirmed: boolean;
}> {
  const restored: RestoredItem[] = [];
  const unanswered: TrashedItem[] = [];
  let filesMissing = false;
  let unconfirmed = false;
  for (const entry of [...entries].reverse()) {
    let thrown: unknown = null;
    const outcome = await restoreTrashEntry(entry.id, scope).catch(
      (error: unknown): TrashRestoreOutcome => {
        thrown = error;
        if (!scope.signal.aborted) console.warn('[content-trash] restore failed', error);
        return { ok: false, refusal: 'retryable', cause: 'other' };
      },
    );
    if (outcome.ok) {
      restored.push({
        label: entry.label,
        deleted: { kind: entry.item.kind, path: outcome.deletedPath },
        restored: { kind: entry.item.kind, path: outcome.restoredPath },
      });
      filesMissing ||= outcome.filesMissing;
      if (scope.signal.aborted) break;
      continue;
    }
    if (scope.signal.aborted) {
      unconfirmed = cutInFlight(thrown);
      break;
    }
    if (outcome.refusal === 'retryable') unanswered.unshift(entry);
    const message = restoreFailureMessage(renderEntityName(entry.label), outcome);
    if (outcome.refusal === 'unreadable') toast.show({ title: message, tone: 'warning' });
    else toast.show({ title: message, tone: 'error' });
  }
  return { restored, filesMissing, unanswered, unconfirmed };
}

interface Flipped {
  readonly step: FileOpStep | null;
  readonly filesMissing: boolean;
  readonly unconfirmed?: boolean;
  readonly message?: ReactNode;
  readonly kept?: FileOpStep;
}

type Flip = (direction: FileOpDirection, scope: BrainRequestScope) => Promise<Flipped | null>;

interface RestoredItem {
  readonly label: string;
  readonly deleted: TreeItem;
  readonly restored: TreeItem;
}

function folderOf(path: string): string {
  return path.slice(0, path.length - assetFileName(path).length);
}

function restoredMessage(rawLabel: string, restored: readonly RestoredItem[]) {
  const label = restored.length === 1 ? renderEntityName(rawLabel) : rawLabel;
  const nameTaken = restored.filter(
    ({ deleted, restored: back }) => assetFileName(deleted.path) !== assetFileName(back.path),
  );
  const folderMoved = restored.filter(
    ({ deleted, restored: back }) => folderOf(deleted.path) !== folderOf(back.path),
  );
  const [only] = restored;
  if (restored.length === 1 && only !== undefined) {
    if (nameTaken.length > 0) {
      const restoredName =
        folderMoved.length > 0
          ? createElement(
              'code',
              { translate: 'no' },
              isolatePath(escapeNameForDisplay(only.restored.path)),
            )
          : renderEntityName(assetFileName(only.restored.path));
      return renderLocalizedMessage(
        msg({ message: 'Restored {label} as {restoredName}, because its name was taken' }),
        { label, restoredName },
      );
    }
    if (folderMoved.length > 0) {
      const folder = createElement(
        'code',
        { translate: 'no' },
        isolatePath(escapeNameForDisplay(folderOf(only.restored.path))),
      );
      return renderLocalizedMessage(
        msg({ message: 'Restored {label} to {folder}, the folder it was deleted from' }),
        { label, folder },
      );
    }
    return renderLocalizedMessage(msg({ message: 'Restored {label}' }), { label });
  }
  if (nameTaken.length > 0)
    return renderLocalizedMessage(
      msg({
        message:
          'Restored {label}. Some came back under a new name, because their names were taken.',
      }),
      { label },
    );
  if (folderMoved.length > 0)
    return renderLocalizedMessage(
      msg({
        message: 'Restored {label}. Some came back in a folder that was moved or renamed since.',
      }),
      { label },
    );
  return renderLocalizedMessage(msg({ message: 'Restored {label}' }), { label });
}

function flipFor(step: FileOpStep, actor: FileOpPerformer | null): Flip | null {
  if ('moves' in step) {
    if (actor === null) return null;
    return async (direction) => {
      const inverse = [...step.moves].reverse().map(({ from, to }) => ({ from: to, to: from }));
      const { moved, failure, unconfirmed = false } = await actor.move(inverse);
      if (failure !== null)
        toast.show({ title: failureMessage(stepLabel(step), direction, failure), tone: 'error' });
      if (moved.length === 0)
        return unconfirmed ? { step: null, filesMissing: false, unconfirmed } : null;
      return { step: { ...step, moves: moved }, filesMissing: false, unconfirmed };
    };
  }
  const place = step.place;
  if (place.in === 'trash') {
    return async (_direction, scope) => {
      const { restored, filesMissing, unanswered, unconfirmed } = await restoreEntries(
        place.entries,
        scope,
      );
      const kept = unanswered.length === 0 ? undefined : inTrash(step, unanswered);
      if (restored.length === 0) {
        if (kept === undefined)
          return unconfirmed ? { step: null, filesMissing: false, unconfirmed } : null;
        return { step: null, filesMissing: false, kept, unconfirmed };
      }
      const label = itemsLabel(restored.map((item) => item.label));
      const landedElsewhere = restored.some(
        ({ deleted, restored: back }) => deleted.path !== back.path,
      );
      return {
        step: {
          ...step,
          label,
          place: { in: 'tree', items: restored.map(({ restored: back }) => back) },
        },
        filesMissing,
        unconfirmed,
        ...(landedElsewhere ? { message: restoredMessage(label, restored) } : {}),
        ...(kept === undefined ? {} : { kept }),
      };
    };
  }
  if (actor === null) return null;
  return async (direction) => {
    const { trashed, failure, unconfirmed = false } = await actor.trash(place.items);
    if (failure !== null)
      toast.show({ title: failureMessage(stepLabel(step), direction, failure), tone: 'error' });
    if (trashed.length === 0)
      return unconfirmed ? { step: null, filesMissing: false, unconfirmed } : null;
    const named =
      place.items.length === 1
        ? trashed.map((entry) => ({ ...entry, label: step.label }))
        : trashed;
    return { step: inTrash(step, named), filesMissing: false, unconfirmed };
  };
}

function cutShortCounts(
  step: FileOpStep,
  flipped: Flipped | null,
): { readonly done: number; readonly total: number } {
  const after = flipped?.step ?? null;
  if ('moves' in step)
    return {
      total: step.moves.length,
      done: after !== null && 'moves' in after ? after.moves.length : 0,
    };
  const place = step.place;
  if (place.in === 'trash') {
    const back =
      after !== null && !('moves' in after) && after.place.in === 'tree' ? after.place.items : [];
    return { total: place.entries.length, done: back.length };
  }
  const gone =
    after !== null && !('moves' in after) && after.place.in === 'trash' ? after.place.entries : [];
  return { total: place.items.length, done: gone.length };
}

export type CutShortChange =
  | 'moved'
  | 'moved-back'
  | 'trashed'
  | 'deleted'
  | 'deleted-skills'
  | 'restored';

export function cutShortUnconfirmed(): string {
  return t`One more could not be confirmed.`;
}

const DELETED_CUT_SHORT_WORDS = {
  nothing: (brain: string) =>
    renderLocalizedMessage(msg({ message: 'Nothing in {brain} was deleted.' }), {
      brain: renderEntityName(brain),
    }),
  counted: (done: number, total: number, brain: string) =>
    renderLocalizedMessage(msg({ message: 'Deleted {done} of {total} items in {brain}' }), {
      done,
      total,
      brain: renderEntityName(brain),
    }),
  rest: (rest: number) =>
    plural(rest, {
      one: 'The other one was not deleted.',
      other: 'The other # were not deleted.',
    }),
};

const CUT_SHORT_WORDS: Record<
  CutShortChange,
  {
    readonly nothing: (brain: string) => ReactNode;
    readonly counted: (done: number, total: number, brain: string) => ReactNode;
    readonly rest: (rest: number) => string;
  }
> = {
  moved: {
    nothing: (brain) =>
      renderLocalizedMessage(msg({ message: 'Nothing in {brain} was moved.' }), {
        brain: renderEntityName(brain),
      }),
    counted: (done, total, brain) =>
      renderLocalizedMessage(msg({ message: 'Moved {done} of {total} items in {brain}' }), {
        done,
        total,
        brain: renderEntityName(brain),
      }),
    rest: (rest) =>
      plural(rest, { one: 'The other one was not moved.', other: 'The other # were not moved.' }),
  },
  'moved-back': {
    nothing: (brain) =>
      renderLocalizedMessage(msg({ message: 'Nothing in {brain} was moved back.' }), {
        brain: renderEntityName(brain),
      }),
    counted: (done, total, brain) =>
      renderLocalizedMessage(msg({ message: 'Moved back {done} of {total} items in {brain}' }), {
        done,
        total,
        brain: renderEntityName(brain),
      }),
    rest: (rest) =>
      plural(rest, {
        one: 'The other one was not moved back.',
        other: 'The other # were not moved back.',
      }),
  },
  trashed: {
    nothing: (brain) =>
      renderLocalizedMessage(msg({ message: 'Nothing in {brain} was moved to the Trash.' }), {
        brain: renderEntityName(brain),
      }),
    counted: (done, total, brain) =>
      renderLocalizedMessage(
        msg({ message: 'Moved {done} of {total} items in {brain} to the Trash' }),
        { done, total, brain: renderEntityName(brain) },
      ),
    rest: (rest) =>
      plural(rest, { one: 'The other one was not moved.', other: 'The other # were not moved.' }),
  },
  deleted: DELETED_CUT_SHORT_WORDS,
  'deleted-skills': {
    ...DELETED_CUT_SHORT_WORDS,
    counted: (done, total, brain) =>
      renderLocalizedMessage(msg({ message: 'Deleted {done} of {total} skills in {brain}' }), {
        done,
        total,
        brain: renderEntityName(brain),
      }),
  },
  restored: {
    nothing: (brain) =>
      renderLocalizedMessage(msg({ message: 'Nothing in {brain} was restored.' }), {
        brain: renderEntityName(brain),
      }),
    counted: (done, total, brain) =>
      renderLocalizedMessage(msg({ message: 'Restored {done} of {total} items in {brain}' }), {
        done,
        total,
        brain: renderEntityName(brain),
      }),
    rest: (rest) =>
      plural(rest, {
        one: 'The other one was not restored.',
        other: 'The other # were not restored.',
      }),
  },
};

export type CutShortShape =
  | { readonly kind: 'nothing' }
  | { readonly kind: 'counted'; readonly never: number };

export function cutShortShape(
  done: number,
  total: number,
  unconfirmed: boolean,
): CutShortShape | null {
  if (total < 2 || done >= total) return null;
  if (done === 0 && !unconfirmed) return { kind: 'nothing' };
  return { kind: 'counted', never: total - done - (unconfirmed ? 1 : 0) };
}

export function cutShortDescription(
  never: number,
  rest: (count: number) => string,
  unconfirmed: boolean,
): string | undefined {
  const lines = [
    ...(never > 0 ? [rest(never)] : []),
    ...(unconfirmed ? [cutShortUnconfirmed()] : []),
  ];
  return lines.length === 0 ? undefined : lines.join(' ');
}

export function toastCutShort(
  change: CutShortChange,
  done: number,
  total: number,
  brain: string,
  unconfirmed = false,
): void {
  const shape = cutShortShape(done, total, unconfirmed);
  if (shape === null) return;
  const words = CUT_SHORT_WORDS[change];
  if (shape.kind === 'nothing') {
    toast.show({ title: words.nothing(brain) });
    return;
  }
  toast.show({
    title: words.counted(done, total, brain),
    description: cutShortDescription(shape.never, words.rest, unconfirmed),
  });
}

function cutShortChange(step: FileOpStep, direction: FileOpDirection): CutShortChange {
  if ('moves' in step) return direction === 'undo' ? 'moved-back' : 'moved';
  return step.place.in === 'trash' ? 'restored' : 'trashed';
}

function showCutShort(
  step: FileOpStep,
  direction: FileOpDirection,
  flipped: Flipped | null,
  brain: string,
): void {
  const { done, total } = cutShortCounts(step, flipped);
  toastCutShort(cutShortChange(step, direction), done, total, brain, flipped?.unconfirmed === true);
}

async function travel(
  direction: FileOpDirection,
  scope: BrainRequestScope,
  requested?: FileOpStep,
): Promise<boolean> {
  if (scope.signal.aborted) return false;
  forgetExpired();
  const source = stacks[direction];
  const step = requested ?? source.at(-1);
  if (step === undefined || !source.includes(step)) return false;
  const flip = flipFor(step, performer);
  if (flip === null) return false;
  setStacks({ ...stacks, [direction]: source.filter((candidate) => candidate !== step) });
  const generation = getBrainScopeGeneration();
  const flipped = await flip(direction, scope).catch((err: unknown) => {
    if (generation === getBrainScopeGeneration())
      toast.show({
        title: failureMessage(stepLabel(step), direction, resolveErrorMessage(err, String(err))),
        tone: 'error',
      });
    return null;
  });
  if (scope.signal.aborted) {
    const brain = brainNameOf(scope.brain);
    if (brain !== null) showCutShort(step, direction, flipped, brain);
    return true;
  }
  if (flipped === null || generation !== getBrainScopeGeneration()) return true;
  if (flipped.kept !== undefined)
    setStacks({ ...stacks, [direction]: [...stacks[direction], flipped.kept] });
  if (flipped.step === null) return true;
  const target = OPPOSITE[direction];
  setStacks({ ...stacks, [target]: [...stacks[target], flipped.step] });
  if (flipped.filesMissing)
    toast.show({ title: filesMissingMessage(stepLabel(flipped.step)), tone: 'warning' });
  else
    toast.show({ title: flipped.message ?? doneMessage(flipped.step, direction), tone: 'success' });
  return true;
}

export function finishBeforeUndo<T>(operation: Promise<T>): Promise<T> {
  saving.add(operation);
  const settle = () => {
    saving.delete(operation);
  };
  operation.then(settle, settle);
  queue = Promise.allSettled([queue, operation]);
  return operation;
}

export function undoOrRedoFileOp(direction: FileOpDirection, step?: FileOpStep): Promise<boolean> {
  const scope = takeBrainRequestScope();
  const run = queue.then(() => travel(direction, scope, step));
  queue = run.catch(() => undefined);
  return run;
}

export function offerFileOpUndo(message: ReactNode, step: FileOpStep): void {
  const forget = () => {
    undoToasts.delete(id);
  };
  const id = toast.show({
    title: message,
    actions: {
      main: {
        kind: 'act',
        label: t`Undo`,
        onSelect: () => {
          forget();
          void undoOrRedoFileOp('undo', step);
        },
      },
    },
    onDismiss: forget,
    onExpire: forget,
  });
  undoToasts.add(id);
}

export function __resetContentTrashForTests(): void {
  retentionDays = undefined;
  deleteUndo = false;
  stacks = { undo: [], redo: [] };
  performer = null;
  queue = Promise.resolve();
  saving.clear();
  undoToasts.clear();
  listeners.clear();
}
