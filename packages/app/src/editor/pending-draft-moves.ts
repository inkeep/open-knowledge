import { type ScopedStorageScope, storageName } from '@inkeep/openknowledge-core/names';
import { randomUUID } from '@inkeep/openknowledge-core/utils/random-uuid';
import { z } from 'zod';
import { localItem, type StoredItem } from '@/lib/browser-storage/web-storage';
import {
  dropPendingDocumentRecord,
  movePendingDocumentRecord,
  pendingDocumentsRecord,
} from './pending-document-sync';

export interface PendingDraftScope {
  readonly accountId: string;
  readonly storageScope: ScopedStorageScope;
}

const PENDING_DRAFT_MOVES_BASE = 'pending-draft-moves-v1';
const PENDING_DRAFT_CHANGE_BASE = 'pending-draft-change-v1';
const PENDING_DRAFTS_LOCK_BASE = 'pending-drafts-v1';

const STORED_FROM = 'fromDocName';
const STORED_TO = 'toDocName';

function storedChange({
  fromDocumentPath,
  toDocumentPath,
  ...rest
}: RecordedPendingDraftMove | PendingDraftChange) {
  return { ...rest, [STORED_FROM]: fromDocumentPath, [STORED_TO]: toDocumentPath };
}

function readChange(value: unknown): unknown {
  if (
    typeof value !== 'object' ||
    value === null ||
    !(STORED_FROM in value) ||
    !(STORED_TO in value)
  )
    return value;
  const { [STORED_FROM]: fromDocumentPath, [STORED_TO]: toDocumentPath, ...rest } = value;
  return { ...rest, fromDocumentPath, toDocumentPath };
}

const PendingDraftMoveSchema = z.discriminatedUnion('phase', [
  z.object({
    phase: z.literal('started'),
    branch: z.string(),
    fromDocumentPath: z.string(),
    toDocumentPath: z.string(),
  }),
  z.object({
    phase: z.literal('copied'),
    branch: z.string(),
    fromDocumentPath: z.string(),
    toDocumentPath: z.string().nullable(),
  }),
]);

type RecordedPendingDraftMove = z.infer<typeof PendingDraftMoveSchema>;

type PendingDraftEntry = Pick<
  RecordedPendingDraftMove,
  'branch' | 'fromDocumentPath' | 'toDocumentPath'
>;

export type PendingDraftMove = Omit<
  Extract<RecordedPendingDraftMove, { phase: 'started' }>,
  'phase'
>;

export interface PendingDraftDiscard {
  readonly branch: string;
  readonly documentPath: string;
}

const StoredListSchema = z.array(z.unknown());

export class PendingDraftMoveUnrecordedError extends Error {
  constructor(documentPath: string) {
    super(
      `The change to the draft ${documentPath} could not be recorded on this device, so it was not made`,
    );
    this.name = 'PendingDraftMoveUnrecordedError';
  }
}

export class PendingDraftCopyKeptError extends Error {
  readonly documentPath: string;
  readonly movedTo: string | null;

  constructor(documentPath: string, movedTo: string | null, cause: unknown) {
    super(
      movedTo === null
        ? `The draft ${documentPath} will not sync, but its copy could not be cleared yet`
        : `The draft ${documentPath} now lives at ${movedTo}, but its old copy could not be cleared yet`,
      { cause },
    );
    this.name = 'PendingDraftCopyKeptError';
    this.documentPath = documentPath;
    this.movedTo = movedTo;
  }
}

function movesRecord(scope: PendingDraftScope): StoredItem | undefined {
  return localItem(PENDING_DRAFT_MOVES_BASE, scope.storageScope);
}

function changeRecord(scope: PendingDraftScope): StoredItem | undefined {
  return localItem(PENDING_DRAFT_CHANGE_BASE, scope.storageScope);
}

function lockName(scope: PendingDraftScope): string {
  const name = storageName(PENDING_DRAFTS_LOCK_BASE, scope.storageScope);
  if (name === undefined) throw new Error('Pending drafts are kept only for a brain');
  return name;
}

function readJson<T>(record: StoredItem | undefined, schema: z.ZodType<T>, empty: T): T {
  return parseJson(record?.read() ?? null, schema, empty);
}

function parseJson<T>(raw: string | null, schema: z.ZodType<T>, empty: T): T {
  try {
    const parsed = schema.safeParse(JSON.parse(raw ?? 'null') ?? empty);
    if (parsed.success) return parsed.data;
    console.warn('[pending-draft-moves] ignoring an unreadable record');
    return empty;
  } catch (error) {
    console.warn('[pending-draft-moves] reading a record failed', { error });
    return empty;
  }
}

function writeJson(record: StoredItem | undefined, value: unknown, empty: boolean): boolean {
  const written = empty ? record?.remove() : record?.write(JSON.stringify(value));
  if (written === true) return true;
  console.warn('[pending-draft-moves] saving a record failed');
  return false;
}

function readMoves(scope: PendingDraftScope): RecordedPendingDraftMove[] {
  return readJson(movesRecord(scope), StoredListSchema, []).flatMap((entry) => {
    const move = PendingDraftMoveSchema.safeParse(readChange(entry));
    if (move.success) return [move.data];
    console.warn('[pending-draft-moves] ignoring an unreadable move');
    return [];
  });
}

function writeMoves(scope: PendingDraftScope, moves: readonly RecordedPendingDraftMove[]): boolean {
  return writeJson(movesRecord(scope), moves.map(storedChange), moves.length === 0);
}

function sameEntry(a: PendingDraftEntry, b: PendingDraftEntry): boolean {
  return (
    a.branch === b.branch &&
    a.fromDocumentPath === b.fromDocumentPath &&
    a.toDocumentPath === b.toDocumentPath
  );
}

function recordEntry(scope: PendingDraftScope, entry: RecordedPendingDraftMove): void {
  const moves = readMoves(scope).filter((recorded) => !sameEntry(recorded, entry));
  if (!writeMoves(scope, [...moves, entry]))
    throw new PendingDraftMoveUnrecordedError(entry.fromDocumentPath);
}

function forgetEntry(scope: PendingDraftScope, entry: PendingDraftEntry): void {
  writeMoves(
    scope,
    readMoves(scope).filter((recorded) => !sameEntry(recorded, entry)),
  );
}

function discardEntry({ branch, documentPath }: PendingDraftDiscard): PendingDraftEntry {
  return { branch, fromDocumentPath: documentPath, toDocumentPath: null };
}

export function beginPendingDraftMove(scope: PendingDraftScope, move: PendingDraftMove): void {
  recordEntry(scope, { ...move, phase: 'started' });
}

export function notePendingDraftCopied(scope: PendingDraftScope, move: PendingDraftMove): void {
  recordEntry(scope, { ...move, phase: 'copied' });
}

export function finishPendingDraftMove(scope: PendingDraftScope, move: PendingDraftMove): void {
  forgetEntry(scope, move);
}

export function beginPendingDraftDiscard(
  scope: PendingDraftScope,
  discard: PendingDraftDiscard,
): void {
  recordEntry(scope, { ...discardEntry(discard), phase: 'copied' });
}

export function finishPendingDraftDiscard(
  scope: PendingDraftScope,
  discard: PendingDraftDiscard,
): void {
  forgetEntry(scope, discardEntry(discard));
}

export function recordsPendingDraftMoves(scope: PendingDraftScope): boolean {
  return readMoves(scope).length > 0;
}

export function draftsLeftByPendingMoves(scope: PendingDraftScope): ReadonlySet<string> {
  return new Set(
    readMoves(scope).map((move) =>
      move.phase === 'started' ? move.toDocumentPath : move.fromDocumentPath,
    ),
  );
}

export function draftsHeldByPendingMoves(scope: PendingDraftScope): ReadonlySet<string> {
  return new Set(
    readMoves(scope).flatMap((move) =>
      move.phase === 'started'
        ? [move.fromDocumentPath, move.toDocumentPath]
        : [move.fromDocumentPath],
    ),
  );
}

export function draftsInPendingMoves(scope: PendingDraftScope): ReadonlySet<string> {
  return new Set(
    readMoves(scope).flatMap((move) =>
      move.toDocumentPath === null
        ? [move.fromDocumentPath]
        : [move.fromDocumentPath, move.toDocumentPath],
    ),
  );
}

const DraftChangeSchema = z.object({
  id: z.string(),
  fromDocumentPath: z.string(),
  toDocumentPath: z.string().nullable(),
});

export type PendingDraftChange = z.infer<typeof DraftChangeSchema>;

export function draftChangesDecidedByPendingMoves(
  scope: PendingDraftScope,
): readonly Omit<PendingDraftChange, 'id'>[] {
  return readMoves(scope).flatMap(({ phase, fromDocumentPath, toDocumentPath }) =>
    phase === 'copied' ? [{ fromDocumentPath, toDocumentPath }] : [],
  );
}

export function announceDraftChange(
  scope: PendingDraftScope,
  change: Omit<PendingDraftChange, 'id'>,
): void {
  writeJson(changeRecord(scope), storedChange({ ...change, id: randomUUID() }), false);
}

export function watchAnnouncedDraftChanges(
  scope: PendingDraftScope,
  onChange: (change: PendingDraftChange) => void,
): () => void {
  return (
    changeRecord(scope)?.watch((value) => {
      const change = parseJson(value, z.preprocess(readChange, DraftChangeSchema.nullable()), null);
      if (change !== null) onChange(change);
    }) ?? (() => {})
  );
}

export function watchPendingDraftMoves(scope: PendingDraftScope, onChange: () => void): () => void {
  return movesRecord(scope)?.watch(onChange) ?? (() => {});
}

export function forgetPendingDraftChanges(scope: PendingDraftScope): boolean {
  return writeMoves(scope, []) && writeJson(changeRecord(scope), null, true);
}

export function withPendingDrafts<T>(scope: PendingDraftScope, work: () => Promise<T>): Promise<T> {
  return navigator.locks.request(lockName(scope), work);
}

export function pendingDocumentsOfDrafts(
  scope: PendingDraftScope,
  branch: string,
): StoredItem | undefined {
  return pendingDocumentsRecord(scope.storageScope, branch);
}

async function settleMove(
  scope: PendingDraftScope,
  move: RecordedPendingDraftMove,
  clearCopy: (branch: string, documentPath: string) => Promise<void>,
): Promise<void> {
  const record = pendingDocumentsOfDrafts(scope, move.branch);
  if (move.phase === 'started') {
    await clearCopy(move.branch, move.toDocumentPath);
    if (!movePendingDocumentRecord(record, move.toDocumentPath, move.fromDocumentPath))
      throw new PendingDraftMoveUnrecordedError(move.fromDocumentPath);
  } else {
    const recorded =
      move.toDocumentPath === null
        ? dropPendingDocumentRecord(record, move.fromDocumentPath)
        : movePendingDocumentRecord(record, move.fromDocumentPath, move.toDocumentPath);
    if (!recorded) throw new PendingDraftMoveUnrecordedError(move.fromDocumentPath);
    await clearCopy(move.branch, move.fromDocumentPath);
  }
  forgetEntry(scope, move);
}

export async function settlePendingDraftMoves(
  scope: PendingDraftScope,
  clearCopy: (branch: string, documentPath: string) => Promise<void>,
): Promise<void> {
  for (const move of readMoves(scope)) {
    try {
      await settleMove(scope, move, clearCopy);
    } catch (error) {
      console.warn('[pending-draft-moves] settling an interrupted draft move failed', {
        storageScope: scope.storageScope,
        fromDocumentPath: move.fromDocumentPath,
        toDocumentPath: move.toDocumentPath,
        phase: move.phase,
        error,
      });
    }
  }
}
