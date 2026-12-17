import { fnv1aDigest } from '@inkeep/openknowledge-core/bridge';
import {
  CommentMentionSchema,
  CommentMessageInputSchema,
  type CommentOperation,
  CommentOperationSchema,
  type CommentTarget,
  CommentVisibilitySchema,
  escapeCommentTokenText,
  serializeCommentDraft,
} from '@inkeep/openknowledge-core/comments-api';
import { type CloudAccountRef, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { CommentOperationIdSchema } from '@inkeep/openknowledge-core/resource-ids';
import { z } from 'zod';
import { registerBrainScopeReset } from '@/lib/brain-scope';
import {
  appDatabaseName,
  indexedDbAvailable,
  openStoredDatabase,
} from '@/lib/browser-storage/indexed-db';
import { localItem, type StoredItem } from '@/lib/browser-storage/web-storage';
import {
  commentAudience,
  commentDraftVisibility,
  normalizeCommentDraftAudience,
} from './comment-audience';
import {
  editsSameMessage,
  stepOutboxRecord,
  supersedesEdit,
} from './machines/outbox-record-machine';

const DATABASE_NAME = 'ok-comment-drafts';
const DATABASE = appDatabaseName(DATABASE_NAME, {
  per: 'app',
  because: 'every backend and account shares one database; each record names its own',
});
const CLEANUP_MARKER = 'comment-drafts-cleanup-v1';
const RECORDS = 'records';
const ACCOUNTS = 'accounts';
const OUTBOX = 'outbox';
const REPAIRS = 'repairs';
const scopeSchema = z.object({
  backendId: z.string().min(1),
  brainKey: z.string().min(1).brand<'key:brain'>(),
  principalId: z.string().min(1),
  branch: z.string().optional(),
});
const valueSchema = z.object({
  body: z.string(),
  mentions: z.array(CommentMentionSchema).readonly(),
  visibility: CommentVisibilitySchema.optional(),
});
const legacyFileMentionSchema = z.looseObject({
  kind: z.literal('file'),
  target: z.string().min(1),
  extension: z.enum(['.md', '.mdx']),
});
const storedMentionSchema = z.preprocess((value) => {
  const legacy = legacyFileMentionSchema.safeParse(value);
  if (!legacy.success) return value;
  const { target, extension, ...mention } = legacy.data;
  return { ...mention, target: target + extension };
}, CommentMentionSchema);
const storedValueSchema = valueSchema.extend({
  mentions: z.array(storedMentionSchema).readonly(),
});
const inputSchema = z.object({
  id: z.string().min(1),
  kind: z.enum(['text', 'property', 'reply', 'edit']),
  docId: z.string().min(1),
  threadId: z.string().optional(),
  messageId: z.string().optional(),
  value: valueSchema,
  targetContext: z.record(z.string(), z.json()).optional(),
  originalMessage: valueSchema.optional(),
});
const recordSchema = inputSchema.extend({
  value: storedValueSchema,
  originalMessage: storedValueSchema.optional(),
  schemaVersion: z.literal(1),
  scope: scopeSchema,
  revision: z.number().int().positive(),
  createdAt: z.number(),
  updatedAt: z.number(),
  conflictOf: z.string().optional(),
});
const storedSchema = z.object({
  account: z.string(),
  scope: z.string(),
  revision: z.number().int().positive(),
  record: recordSchema.nullable(),
});
const accountSchema = z.object({
  generation: z.number().int().nonnegative(),
  cleanupPending: z.boolean(),
});
const anchorSchema = z.object({ from: z.number().int(), to: z.number().int(), text: z.string() });
const OUTBOX_MARKER_VERSION = 2;
const outboxSchema = z.object({
  schemaVersion: z.union([z.literal(1), z.literal(OUTBOX_MARKER_VERSION)]),
  account: z.string(),
  scope: z.string(),
  operation: CommentOperationSchema,
  displayDraft: storedValueSchema.optional(),
  draftId: z.string(),
  docId: z.string(),
  anchor: anchorSchema.optional(),
  anchorState: z.enum(['pending', 'confirmed']).optional(),
  status: z.enum(['queued', 'attempting', 'blocked', 'unknown', 'confirmed', 'failed']),
  unconfirmed: z.enum(['read-back', 'resend']).optional(),
  parked: z.enum(['retries', 'absent']).optional(),
  lastRefusal: z
    .enum(['project-storage-full', 'brain-storage-full', 'not-author'])
    .transform((refusal) => (refusal === 'brain-storage-full' ? 'project-storage-full' : refusal))
    .optional(),
  claim: z.object({ holder: z.string().min(1), until: z.number().int().nonnegative() }).optional(),
  attemptMarkers: z.literal(true).optional(),
  attempts: z.number().int().nonnegative(),
  nextAttemptAt: z.number().int().nonnegative(),
  lastStatus: z.number().int().nullable(),
  threadId: z.string().nullable(),
});
const outboxHoldSchema = z.object({ notBefore: z.number().int().nonnegative() });
const STORED_PATH = 'docName';
const awaitingDocumentSchema = z.object({
  schemaVersion: z.literal(1),
  awaiting: z.literal('document'),
  account: z.string(),
  scope: z.string(),
  branch: z.string().optional(),
  documentPath: z.string().min(1),
  draftId: z.string().min(1),
  operationId: CommentOperationIdSchema,
  clientCreatedAt: z.number().int().nonnegative(),
  displayDraft: storedValueSchema,
  anchor: anchorSchema
    .extend({ prefix: z.string().optional(), suffix: z.string().optional() })
    .optional(),
});
export type CommentAwaitingDocument = z.infer<typeof awaitingDocumentSchema>;
export type CommentAwaitingDocumentInput = Omit<
  CommentAwaitingDocument,
  'schemaVersion' | 'awaiting' | 'account' | 'scope' | 'branch'
>;
export type CommentAwaitingDocumentBinding =
  | { readonly kind: 'bound'; readonly record: CommentOutboxRecord }
  | { readonly kind: 'not-waiting' };
const legacyOutboxSchema = z.looseObject({
  operation: z.looseObject({
    payload: z.looseObject({ body: z.string(), mentions: z.array(storedMentionSchema) }),
  }),
});
export type CommentOutboxRecord = z.infer<typeof outboxSchema>;
const outboxOperationIdSchema = z.object({ operation: z.object({ operationId: z.string() }) });
const outboxDocIdSchema = z.object({ docId: z.string() });
const cleanupSchema = z.object({
  account: z.string(),
  scope: z.string(),
  docId: z.string(),
  threadId: z.string(),
});
export type CommentAnchorCleanupRecord = z.infer<typeof cleanupSchema>;

export type CommentDraftScope = z.infer<typeof scopeSchema>;
export type CommentDraftInput = z.infer<typeof inputSchema>;
export type CommentDraftRecord = z.infer<typeof recordSchema>;
export interface CommentDraftSession {
  readonly scope: CommentDraftScope;
  readonly generation: number;
  readonly localGeneration: number;
}
type CommentDraftStorageFailure =
  | 'unavailable'
  | 'transaction'
  | 'schema'
  | 'invalidated'
  | 'edit-in-flight'
  | 'edit-replaced';
class CommentDraftStorageError extends Error {
  readonly code: CommentDraftStorageFailure;
  constructor(code: CommentDraftStorageFailure, options?: ErrorOptions) {
    super(`Comment draft storage: ${code}`, options);
    this.name = 'CommentDraftStorageError';
    this.code = code;
  }
}
export function commentDraftStorageFailure(error: unknown): CommentDraftStorageFailure | null {
  return error instanceof CommentDraftStorageError ? error.code : null;
}
const localGenerations = new Map<string, number>();
const pendingCleanups = new Set<string>();
export type CommentDraftChange =
  | {
      kind: 'changed' | 'purged';
      backendId: string;
      principalId: string;
      brainKey?: string;
    }
  | {
      kind: 'retry-requested';
      backendId: string;
      principalId: string;
      brainKey?: string;
    };
const listeners = new Set<(event: CommentDraftChange) => void>();
let channel: BroadcastChannel | null = null;
function notify(event: CommentDraftChange, broadcast = true): void {
  for (const listener of listeners) listener(event);
  if (broadcast) channel?.postMessage(event);
}
function ensureChangeChannel(): void {
  if (!channel && typeof window !== 'undefined' && typeof BroadcastChannel !== 'undefined') {
    channel = new BroadcastChannel(DATABASE_NAME);
    channel.onmessage = (event: MessageEvent<unknown>) => {
      const parsed = z
        .object({
          kind: z.enum(['changed', 'purged']),
          backendId: z.string(),
          principalId: z.string(),
          brainKey: z.string().optional(),
        })
        .safeParse(event.data);
      if (parsed.success) {
        if (parsed.data.kind === 'purged') {
          const account = accountKey(parsed.data.backendId, parsed.data.principalId);
          localGenerations.set(account, (localGenerations.get(account) ?? 0) + 1);
        }
        notify(parsed.data, false);
      }
    };
  }
}
export function subscribeCommentDraftChanges(
  listener: (event: CommentDraftChange) => void,
): () => void {
  listeners.add(listener);
  ensureChangeChannel();
  return () => {
    listeners.delete(listener);
  };
}
export function requestCommentOutboxRetry(scope: CommentDraftScope): void {
  notify(
    {
      kind: 'retry-requested',
      backendId: scope.backendId,
      principalId: scope.principalId,
      brainKey: scope.brainKey,
    },
    false,
  );
}
function changed(session: CommentDraftSession): void {
  notify({ kind: 'changed', ...session.scope });
}
export function accountKey(backendId: string, principalId: string): string {
  return JSON.stringify([backendId, principalId]);
}
export function scopeKey(scope: CommentDraftScope): string {
  return JSON.stringify([scope.backendId, scope.principalId, scope.brainKey, scope.branch ?? null]);
}
export function sameCommentDraftScope(left: CommentDraftScope, right: CommentDraftScope): boolean {
  return scopeKey(left) === scopeKey(right);
}
function recordKey(scope: CommentDraftScope, id: string): string {
  return JSON.stringify([scopeKey(scope), id]);
}
function outboxKey(scope: CommentDraftScope, operationId: string): string {
  return JSON.stringify([scopeKey(scope), operationId]);
}
function outboxHoldKey(scope: CommentDraftScope): string {
  return `outbox-hold:${scopeKey(scope)}`;
}
function cleanupMarker(backendId: string, principalId: string): StoredItem | undefined {
  const server = parseCloudServer(backendId);
  return localItem(CLEANUP_MARKER, {
    per: 'account',
    account: server === undefined ? undefined : { server, accountId: principalId },
  });
}
function cleanupMarked(scope: Pick<CommentDraftScope, 'backendId' | 'principalId'>): boolean {
  return cleanupMarker(scope.backendId, scope.principalId)?.read() === '1';
}
function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new CommentDraftStorageError('schema', { cause: result.error });
  return result.data;
}
const reportedUnreadableDrafts = new Set<string>();

registerBrainScopeReset(() => {
  reportedUnreadableDrafts.clear();
});

function checkedDraft(value: unknown, key: IDBValidKey) {
  const parsed = storedSchema.safeParse(value);
  if (!parsed.success) {
    const draftDigest = fnv1aDigest(String(key));
    if (!reportedUnreadableDrafts.has(draftDigest)) {
      reportedUnreadableDrafts.add(draftDigest);
      const fields = parsed.error.issues.map(({ path }) =>
        (path[1] === 'targetContext' ? path.slice(0, 2) : path).join('.'),
      );
      console.warn('[comments] saved draft this build cannot read', { draftDigest, fields });
    }
  }
  return parsed;
}
function storedDraft(value: unknown, key: string): z.infer<typeof storedSchema> | null {
  if (value === undefined) return null;
  const parsed = checkedDraft(value, key);
  if (!parsed.success) throw new CommentDraftStorageError('schema', { cause: parsed.error });
  return parsed.data;
}
function withStoredCreateDocumentId(value: unknown): unknown {
  if (typeof value !== 'object' || value === null || !('operation' in value)) return value;
  const { operation } = value;
  if (typeof operation !== 'object' || operation === null || !('payload' in operation))
    return value;
  const { payload } = operation;
  if (typeof payload !== 'object' || payload === null || !('docId' in payload)) return value;
  const { docId, ...rest } = payload;
  return { ...value, operation: { ...operation, payload: { ...rest, documentId: docId } } };
}

function parseOutbox(stored: unknown): CommentOutboxRecord {
  const value = withStoredCreateDocumentId(stored);
  const current = outboxSchema.safeParse(value);
  if (current.success) return current.data;
  const legacy = legacyOutboxSchema.safeParse(value);
  if (!legacy.success) return parse(outboxSchema, value);
  const { operation } = legacy.data;
  const { mentions, ...cleanPayload } = operation.payload;
  let body: string;
  let malformed = false;
  try {
    body = serializeCommentDraft(cleanPayload.body, mentions);
  } catch {
    body = escapeCommentTokenText(cleanPayload.body);
    malformed = true;
  }
  return parse(outboxSchema, {
    ...legacy.data,
    status: malformed ? 'failed' : legacy.data.status,
    displayDraft: { body: cleanPayload.body, mentions },
    operation: { ...operation, payload: { ...cleanPayload, body } },
  });
}
function storedOutbox(record: CommentOutboxRecord): CommentOutboxRecord {
  const marked =
    record.unconfirmed !== undefined || record.parked !== undefined || record.claim !== undefined;
  return parse(outboxSchema, { ...record, schemaVersion: marked ? OUTBOX_MARKER_VERSION : 1 });
}
function readableOutbox(value: unknown): CommentOutboxRecord | null {
  try {
    return parseOutbox(value);
  } catch {
    return null;
  }
}
const reportedUnreadableOutbox = new Set<string>();
function listedOutbox(value: unknown): CommentOutboxRecord | null {
  try {
    return parseOutbox(value);
  } catch (error) {
    const cause = error instanceof Error ? error.cause : undefined;
    const fields =
      cause instanceof z.ZodError
        ? cause.issues.map((issue) => issue.path.map(String).join('.'))
        : [];
    const operationId = outboxOperationIdSchema.safeParse(value);
    const key = operationId.success ? operationId.data.operation.operationId : fields.join(',');
    if (!reportedUnreadableOutbox.has(key)) {
      reportedUnreadableOutbox.add(key);
      console.warn('[comments] queued comment this build cannot read', { fields });
    }
    return null;
  }
}
function awaitingDocument(value: unknown): CommentAwaitingDocument | null {
  if (typeof value !== 'object' || value === null || !(STORED_PATH in value)) return null;
  const { [STORED_PATH]: documentPath, ...fields } = value;
  const parsed = awaitingDocumentSchema.safeParse({ ...fields, documentPath });
  return parsed.success ? parsed.data : null;
}
function readableOutboxRecords(values: readonly unknown[]): CommentOutboxRecord[] {
  return values.flatMap((value) => {
    if (awaitingDocument(value) !== null) return [];
    const record = listedOutbox(value);
    return record === null ? [] : [record];
  });
}
function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (!indexedDbAvailable()) {
      reject(new CommentDraftStorageError('unavailable'));
      return;
    }
    const request = openStoredDatabase(DATABASE, 2);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(ACCOUNTS))
        request.result.createObjectStore(ACCOUNTS);
      if (!request.result.objectStoreNames.contains(RECORDS)) {
        const records = request.result.createObjectStore(RECORDS);
        records.createIndex('account', 'account');
        records.createIndex('scope', 'scope');
      }
      if (!request.result.objectStoreNames.contains(OUTBOX)) {
        const outbox = request.result.createObjectStore(OUTBOX);
        outbox.createIndex('account', 'account');
        outbox.createIndex('scope', 'scope');
      }
      if (!request.result.objectStoreNames.contains(REPAIRS)) {
        const repairs = request.result.createObjectStore(REPAIRS);
        repairs.createIndex('scope', 'scope');
      }
    };
    request.onerror = () =>
      reject(new CommentDraftStorageError('unavailable', { cause: request.error }));
    request.onblocked = () => reject(new CommentDraftStorageError('unavailable'));
    request.onsuccess = () => resolve(request.result);
  });
}
async function transaction<T>(
  mode: IDBTransactionMode,
  work: (tx: IDBTransaction, finish: (result: T) => void, fail: (error: unknown) => void) => void,
): Promise<T> {
  const db = await openDatabase();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction([ACCOUNTS, RECORDS, OUTBOX, REPAIRS], mode);
      let result: T;
      let failure: unknown;
      const fail = (error: unknown) => {
        failure = error;
        tx.abort();
      };
      tx.oncomplete = () => resolve(result);
      tx.onabort = () =>
        reject(failure ?? new CommentDraftStorageError('transaction', { cause: tx.error }));
      tx.onerror = () => {
        failure ??= new CommentDraftStorageError('transaction', { cause: tx.error });
      };
      try {
        work(
          tx,
          (value) => {
            result = value;
          },
          fail,
        );
      } catch (error) {
        fail(error);
      }
    });
  } finally {
    db.close();
  }
}
function readAccount(
  tx: IDBTransaction,
  account: string,
  ready: (state: z.infer<typeof accountSchema>) => void,
  fail: (error: unknown) => void,
): void {
  const request = tx.objectStore(ACCOUNTS).get(account);
  request.onsuccess = () => {
    try {
      ready(
        request.result === undefined
          ? { generation: 0, cleanupPending: false }
          : parse(accountSchema, request.result),
      );
    } catch (error) {
      fail(error);
    }
  };
}
function withSession<T>(
  session: CommentDraftSession,
  mode: IDBTransactionMode,
  work: (tx: IDBTransaction, finish: (result: T) => void, fail: (error: unknown) => void) => void,
): Promise<T> {
  const account = accountKey(session.scope.backendId, session.scope.principalId);
  return transaction(mode, (tx, finish, fail) => {
    readAccount(
      tx,
      account,
      (state) => {
        if (
          state.cleanupPending ||
          pendingCleanups.has(account) ||
          state.generation !== session.generation ||
          (localGenerations.get(account) ?? 0) !== session.localGeneration ||
          cleanupMarked(session.scope)
        ) {
          throw new CommentDraftStorageError('invalidated');
        }
        work(tx, finish, fail);
      },
      fail,
    );
  });
}
export async function openCommentDraftSession(
  scope: CommentDraftScope,
): Promise<CommentDraftSession> {
  ensureChangeChannel();
  const validated = parse(scopeSchema, scope);
  const account = accountKey(scope.backendId, scope.principalId);
  const localGeneration = localGenerations.get(account) ?? 0;
  const state = await transaction<z.infer<typeof accountSchema>>('readonly', (tx, finish, fail) =>
    readAccount(tx, account, finish, fail),
  );
  if (state.cleanupPending || pendingCleanups.has(account) || cleanupMarked(validated)) {
    await purgeAccountRecords(scope.backendId, scope.principalId, false);
    return openCommentDraftSession(validated);
  }
  if ((localGenerations.get(account) ?? 0) !== localGeneration)
    throw new CommentDraftStorageError('invalidated');
  return { scope: validated, generation: state.generation, localGeneration };
}
export function loadCommentDraftState(
  session: CommentDraftSession,
  id: string,
): Promise<{ record: CommentDraftRecord | null; revision: number | null }> {
  return withSession(session, 'readonly', (tx, finish, fail) => {
    const key = recordKey(session.scope, id);
    const request = tx.objectStore(RECORDS).get(key);
    request.onsuccess = () => {
      try {
        const stored = storedDraft(request.result, key);
        finish({ record: stored?.record ?? null, revision: stored?.revision ?? null });
      } catch (error) {
        fail(error);
      }
    };
  });
}
export async function loadCommentDraft(
  session: CommentDraftSession,
  id: string,
): Promise<CommentDraftRecord | null> {
  return (await loadCommentDraftState(session, id)).record;
}
export function listCommentDrafts(session: CommentDraftSession): Promise<CommentDraftRecord[]> {
  return withSession(session, 'readonly', (tx, finish) => {
    const index = tx.objectStore(RECORDS).index('scope');
    const keys = index.getAllKeys(scopeKey(session.scope));
    const values = index.getAll(scopeKey(session.scope));
    values.onsuccess = () => {
      finish(
        values.result.flatMap((value: unknown, position) => {
          const record = checkedDraft(value, keys.result[position]).data?.record;
          return record ? [record] : [];
        }),
      );
    };
  });
}
export async function setAsideUnreadableCommentDraft(
  session: CommentDraftSession,
  id: string,
): Promise<number | null> {
  const revision = await withSession<number | null>(session, 'readwrite', (tx, finish, fail) => {
    const store = tx.objectStore(RECORDS);
    const key = recordKey(session.scope, id);
    const request = store.get(key);
    request.onsuccess = () => {
      try {
        const value: unknown = request.result;
        if (value === undefined) return finish(null);
        const current = checkedDraft(value, key);
        if (current.success)
          return finish(current.data.record === null ? current.data.revision : null);
        const account = accountKey(session.scope.backendId, session.scope.principalId);
        store.add({ account, setAside: value }, [key, crypto.randomUUID()]);
        const previous = storedSchema.pick({ revision: true }).safeParse(value);
        const nextRevision = previous.success ? previous.data.revision + 1 : 1;
        store.put(
          { account, scope: scopeKey(session.scope), revision: nextRevision, record: null },
          key,
        );
        finish(nextRevision);
      } catch (error) {
        fail(error);
      }
    };
  });
  if (revision !== null) changed(session);
  return revision;
}
export async function saveCommentDraft(
  session: CommentDraftSession,
  input: CommentDraftInput,
  expectedRevision: number | null,
): Promise<{ status: 'saved' | 'conflict'; record: CommentDraftRecord }> {
  const validated = parse(inputSchema, input);
  const result = await withSession<{ status: 'saved' | 'conflict'; record: CommentDraftRecord }>(
    session,
    'readwrite',
    (tx, finish, fail) => {
      const store = tx.objectStore(RECORDS);
      const key = recordKey(session.scope, validated.id);
      const request = store.get(key);
      request.onsuccess = () => {
        try {
          const previous = storedDraft(request.result, key);
          const conflict = (previous?.revision ?? null) !== expectedRevision;
          if (previous && previous.record === null && conflict)
            throw new CommentDraftStorageError('invalidated');
          const now = Date.now();
          const record: CommentDraftRecord = {
            ...validated,
            id: conflict ? crypto.randomUUID() : validated.id,
            schemaVersion: 1,
            scope: session.scope,
            revision: conflict ? 1 : (previous?.revision ?? 0) + 1,
            createdAt: conflict ? now : (previous?.record?.createdAt ?? now),
            updatedAt: now,
            ...(conflict ? { conflictOf: validated.id } : {}),
          };
          store.put(
            {
              account: accountKey(session.scope.backendId, session.scope.principalId),
              scope: scopeKey(session.scope),
              revision: record.revision,
              record,
            },
            recordKey(session.scope, record.id),
          );
          finish({ status: conflict ? 'conflict' : 'saved', record });
        } catch (error) {
          fail(error);
        }
      };
    },
  );
  changed(session);
  return result;
}
export async function clearCommentDraft(
  session: CommentDraftSession,
  id: string,
  expectedRevision: number,
): Promise<boolean> {
  const result = await withSession<boolean>(session, 'readwrite', (tx, finish, fail) => {
    const store = tx.objectStore(RECORDS);
    const key = recordKey(session.scope, id);
    const request = store.get(key);
    request.onsuccess = () => {
      try {
        const previous = storedDraft(request.result, key);
        if (!previous || previous.revision !== expectedRevision) {
          finish(false);
          return;
        }
        store.put(
          { ...previous, record: null, revision: previous.revision + 1 },
          recordKey(session.scope, id),
        );
        finish(true);
      } catch (error) {
        fail(error);
      }
    };
  });
  if (result) changed(session);
  return result;
}
function queuedOutboxRecord(
  session: CommentDraftSession,
  fields: Pick<CommentOutboxRecord, 'operation' | 'displayDraft' | 'draftId' | 'docId'>,
  anchor: { from: number; to: number; text: string } | undefined,
  writesMark: boolean,
): CommentOutboxRecord {
  return {
    schemaVersion: 1,
    account: accountKey(session.scope.backendId, session.scope.principalId),
    scope: scopeKey(session.scope),
    ...fields,
    ...(anchor === undefined
      ? {}
      : writesMark
        ? { anchor, anchorState: 'pending' as const }
        : { anchor }),
    status: 'queued',
    attemptMarkers: true,
    attempts: 0,
    nextAttemptAt: Date.now(),
    lastStatus: null,
    threadId: null,
  };
}
export interface QueuedCommentOperation {
  readonly record: CommentOutboxRecord;
  readonly replaced: readonly string[];
}
export async function enqueueCommentOperation(
  session: CommentDraftSession,
  draftId: string,
  expectedRevision: number,
  operation: CommentOperation,
  anchor?: { from: number; to: number; text: string },
  { writesMark = true }: { readonly writesMark?: boolean } = {},
): Promise<QueuedCommentOperation> {
  const validated = parse(CommentOperationSchema, operation);
  const replaced: string[] = [];
  const result = await withSession<CommentOutboxRecord>(
    session,
    'readwrite',
    (tx, finish, fail) => {
      const drafts = tx.objectStore(RECORDS);
      const key = recordKey(session.scope, draftId);
      const request = drafts.get(key);
      request.onsuccess = () => {
        try {
          const previous = storedDraft(request.result, key);
          if (!previous?.record || previous.revision !== expectedRevision)
            throw new CommentDraftStorageError('invalidated');
          const body = validated.payload.body;
          if (
            serializeCommentDraft(previous.record.value.body, previous.record.value.mentions) !==
            body
          )
            throw new CommentDraftStorageError('invalidated');
          const outbox = queuedOutboxRecord(
            session,
            {
              operation: validated,
              displayDraft: previous.record.value,
              draftId,
              docId: previous.record.docId,
            },
            anchor,
            writesMark,
          );
          const store = tx.objectStore(OUTBOX);
          const queue = () => {
            const put = store.add(outbox, outboxKey(session.scope, validated.operationId));
            put.onerror = () => fail(put.error);
            drafts.put(
              { ...previous, record: null, revision: previous.revision + 1 },
              recordKey(session.scope, draftId),
            );
            finish(outbox);
          };
          if (validated.kind !== 'edit') {
            queue();
            return;
          }
          const listed = store.index('scope').getAll(scopeKey(session.scope));
          listed.onerror = () => fail(listed.error);
          listed.onsuccess = () => {
            try {
              const earlier = readableOutboxRecords(listed.result).filter((record) =>
                editsSameMessage(record.operation, validated),
              );
              if (
                earlier.some(
                  (record) => stepOutboxRecord(record, { kind: 'replaced' }).step.kind !== 'move',
                )
              )
                throw new CommentDraftStorageError('edit-in-flight');
              for (const record of earlier) {
                store.delete(outboxKey(session.scope, record.operation.operationId));
                replaced.push(record.operation.operationId);
              }
              queue();
            } catch (error) {
              fail(error);
            }
          };
        } catch (error) {
          fail(error);
        }
      };
    },
  );
  changed(session);
  return { record: result, replaced };
}

export function listCommentOutbox(session: CommentDraftSession): Promise<CommentOutboxRecord[]> {
  return withSession(session, 'readonly', (tx, finish) => {
    const request = tx.objectStore(OUTBOX).index('scope').getAll(scopeKey(session.scope));
    request.onsuccess = () => finish(readableOutboxRecords(request.result));
  });
}

export interface UnreadableCommentOutboxRecord {
  readonly key: string;
  readonly docId: string | null;
}

interface CommentOutboxEntries {
  readonly records: CommentOutboxRecord[];
  readonly unreadable: UnreadableCommentOutboxRecord[];
}

export function listCommentOutboxEntries(
  session: CommentDraftSession,
): Promise<CommentOutboxEntries> {
  return withSession(session, 'readonly', (tx, finish) => {
    const index = tx.objectStore(OUTBOX).index('scope');
    const keys = index.getAllKeys(scopeKey(session.scope));
    const values = index.getAll(scopeKey(session.scope));
    values.onsuccess = () => {
      const records: CommentOutboxRecord[] = [];
      const unreadable: UnreadableCommentOutboxRecord[] = [];
      values.result.forEach((value: unknown, position) => {
        if (awaitingDocument(value) !== null) return;
        const record = listedOutbox(value);
        const key = keys.result[position];
        if (record !== null) records.push(record);
        else if (typeof key === 'string') {
          const docId = outboxDocIdSchema.safeParse(value);
          unreadable.push({ key, docId: docId.success ? docId.data.docId : null });
        }
      });
      finish({ records, unreadable });
    };
  });
}

export async function removeUnreadableCommentOutbox(
  session: CommentDraftSession,
  key: string,
): Promise<boolean> {
  const removed = await withSession<boolean>(session, 'readwrite', (tx, finish) => {
    const store = tx.objectStore(OUTBOX);
    const request = store.get(key);
    request.onsuccess = () => {
      const stored: unknown = request.result;
      const scoped = z.object({ scope: z.literal(scopeKey(session.scope)) }).safeParse(stored);
      if (!scoped.success || readableOutbox(stored) !== null) return finish(false);
      store.delete(key);
      finish(true);
    };
  });
  if (removed) changed(session);
  return removed;
}

export function awaitingScopeKey(scope: CommentDraftScope): string {
  return scopeKey({
    backendId: scope.backendId,
    brainKey: scope.brainKey,
    principalId: scope.principalId,
  });
}

function awaitingKey(scope: CommentDraftScope, operationId: string): string {
  return JSON.stringify([awaitingScopeKey(scope), operationId]);
}

export function awaitingCommentFitsScope(
  waiting: CommentAwaitingDocument,
  scope: CommentDraftScope,
): boolean {
  return waiting.branch === undefined || waiting.branch === scope.branch;
}

export async function queueCommentAwaitingDocument(
  session: CommentDraftSession,
  input: CommentAwaitingDocumentInput,
): Promise<CommentAwaitingDocument> {
  const waiting = parse(awaitingDocumentSchema, {
    ...input,
    schemaVersion: 1,
    awaiting: 'document',
    account: accountKey(session.scope.backendId, session.scope.principalId),
    scope: awaitingScopeKey(session.scope),
    ...(session.scope.branch === undefined ? {} : { branch: session.scope.branch }),
  });
  parse(CommentMessageInputSchema, {
    body: serializeCommentDraft(waiting.displayDraft.body, waiting.displayDraft.mentions),
  });
  await withSession<void>(session, 'readwrite', (tx, finish, fail) => {
    const { documentPath, ...fields } = waiting;
    const storedWaiting = { ...fields, [STORED_PATH]: documentPath };
    const request = tx
      .objectStore(OUTBOX)
      .add(storedWaiting, awaitingKey(session.scope, waiting.operationId));
    request.onerror = () => fail(request.error);
    request.onsuccess = () => finish();
  });
  changed(session);
  return waiting;
}

export function listCommentsAwaitingDocument(
  session: CommentDraftSession,
): Promise<CommentAwaitingDocument[]> {
  return withSession(session, 'readonly', (tx, finish) => {
    const request = tx.objectStore(OUTBOX).index('scope').getAll(awaitingScopeKey(session.scope));
    request.onsuccess = () =>
      finish(
        request.result.flatMap((value: unknown) => {
          const waiting = awaitingDocument(value);
          return waiting === null || !awaitingCommentFitsScope(waiting, session.scope)
            ? []
            : [waiting];
        }),
      );
  });
}

export async function bindCommentAwaitingDocument(
  session: CommentDraftSession,
  operationId: string,
  page: {
    readonly documentPath: string;
    readonly docId: string;
    readonly target: CommentTarget;
    readonly anchor: { from: number; to: number; text: string } | undefined;
    readonly writesMark: boolean;
  },
): Promise<CommentAwaitingDocumentBinding> {
  const result = await withSession<CommentAwaitingDocumentBinding>(
    session,
    'readwrite',
    (tx, finish, fail) => {
      const store = tx.objectStore(OUTBOX);
      const key = awaitingKey(session.scope, operationId);
      const request = store.get(key);
      request.onsuccess = () => {
        try {
          const waiting = awaitingDocument(request.result);
          if (
            waiting === null ||
            waiting.documentPath !== page.documentPath ||
            !awaitingCommentFitsScope(waiting, session.scope)
          )
            return finish({ kind: 'not-waiting' });
          const audience = commentAudience(session.scope.backendId);
          const displayDraft = normalizeCommentDraftAudience(audience, waiting.displayDraft);
          const operation = parse(CommentOperationSchema, {
            kind: 'create',
            operationId: waiting.operationId,
            clientCreatedAt: waiting.clientCreatedAt,
            payload: {
              documentId: page.docId,
              target: page.target,
              visibility: commentDraftVisibility(audience, displayDraft.visibility),
              body: serializeCommentDraft(displayDraft.body, displayDraft.mentions),
            },
          });
          const outbox = storedOutbox(
            queuedOutboxRecord(
              session,
              {
                operation,
                displayDraft,
                draftId: waiting.draftId,
                docId: page.docId,
              },
              page.anchor,
              page.writesMark,
            ),
          );
          store.delete(key);
          const added = store.add(outbox, outboxKey(session.scope, waiting.operationId));
          added.onerror = () => fail(added.error);
          finish({ kind: 'bound', record: outbox });
        } catch (error) {
          fail(error);
        }
      };
    },
  );
  if (result.kind === 'bound') changed(session);
  return result;
}

export async function discardCommentAwaitingDocument(
  session: CommentDraftSession,
  operationId: string,
): Promise<boolean> {
  const removed = await withSession<boolean>(session, 'readwrite', (tx, finish) => {
    const store = tx.objectStore(OUTBOX);
    const key = awaitingKey(session.scope, operationId);
    const request = store.get(key);
    request.onsuccess = () => {
      if (awaitingDocument(request.result) === null) return finish(false);
      store.delete(key);
      finish(true);
    };
  });
  if (removed) changed(session);
  return removed;
}

function readOutboxHold(
  tx: IDBTransaction,
  scope: CommentDraftScope,
  ready: (notBefore: number) => void,
  fail: (error: unknown) => void,
): void {
  const request = tx.objectStore(ACCOUNTS).get(outboxHoldKey(scope));
  request.onsuccess = () => {
    try {
      ready(request.result === undefined ? 0 : parse(outboxHoldSchema, request.result).notBefore);
    } catch (error) {
      fail(error);
    }
  };
}

export function readCommentOutboxHold(session: CommentDraftSession): Promise<number> {
  return withSession(session, 'readonly', (tx, finish, fail) =>
    readOutboxHold(tx, session.scope, finish, fail),
  );
}

export async function holdCommentOutbox(
  session: CommentDraftSession,
  notBefore: number,
): Promise<void> {
  await withSession<void>(session, 'readwrite', (tx, finish, fail) =>
    readOutboxHold(
      tx,
      session.scope,
      (current) => {
        tx.objectStore(ACCOUNTS).put(
          parse(outboxHoldSchema, { notBefore: Math.max(current, notBefore) }),
          outboxHoldKey(session.scope),
        );
        finish();
      },
      fail,
    ),
  );
  changed(session);
}

type OutboxRevision = CommentOutboxRecord | null | undefined;

function reviseOutbox(
  tx: IDBTransaction,
  session: CommentDraftSession,
  operationId: string,
  revise: (record: CommentOutboxRecord) => OutboxRevision,
  finish: (result: { record: CommentOutboxRecord | null; written: boolean }) => void,
  fail: (error: unknown) => void,
): void {
  const store = tx.objectStore(OUTBOX);
  const key = outboxKey(session.scope, operationId);
  const request = store.get(key);
  request.onsuccess = () => {
    try {
      if (request.result === undefined) return finish({ record: null, written: false });
      const record = parseOutbox(request.result);
      const next = revise(record);
      if (next === undefined) return finish({ record, written: false });
      if (next === null) {
        store.delete(key);
        return finish({ record: null, written: true });
      }
      const stored = storedOutbox(next);
      store.put(stored, key);
      finish({ record: stored, written: true });
    } catch (error) {
      fail(error);
    }
  };
}

export async function updateCommentOutbox(
  session: CommentDraftSession,
  operationId: string,
  update: (record: CommentOutboxRecord) => OutboxRevision,
): Promise<CommentOutboxRecord | null> {
  const result = await withSession<{ record: CommentOutboxRecord | null; written: boolean }>(
    session,
    'readwrite',
    (tx, finish, fail) => reviseOutbox(tx, session, operationId, update, finish, fail),
  );
  if (result.written) changed(session);
  return result.record;
}

export async function claimCommentOutbox(
  session: CommentDraftSession,
  operationId: string,
  claim: (record: CommentOutboxRecord, holdUntil: number) => CommentOutboxRecord | undefined,
): Promise<CommentOutboxRecord | null> {
  const result = await withSession<{ record: CommentOutboxRecord | null; written: boolean }>(
    session,
    'readwrite',
    (tx, finish, fail) =>
      readOutboxHold(
        tx,
        session.scope,
        (holdUntil) =>
          reviseOutbox(
            tx,
            session,
            operationId,
            (record) => claim(record, holdUntil),
            finish,
            fail,
          ),
        fail,
      ),
  );
  if (!result.written) return null;
  changed(session);
  return result.record;
}

export async function restoreCommentOutbox(
  session: CommentDraftSession,
  record: CommentOutboxRecord,
): Promise<void> {
  const stored = storedOutbox(record);
  await withSession<void>(session, 'readwrite', (tx, finish, fail) => {
    const store = tx.objectStore(OUTBOX);
    const restore = () => {
      const request = store.add(stored, outboxKey(session.scope, stored.operation.operationId));
      request.onerror = () => fail(request.error);
      request.onsuccess = () => finish();
    };
    if (stored.operation.kind !== 'edit') {
      restore();
      return;
    }
    const listed = store.index('scope').getAll(scopeKey(session.scope));
    listed.onerror = () => fail(listed.error);
    listed.onsuccess = () => {
      if (
        readableOutboxRecords(listed.result).some((other) =>
          supersedesEdit(other.operation, stored.operation),
        )
      ) {
        fail(new CommentDraftStorageError('edit-replaced'));
        return;
      }
      restore();
    };
  });
  changed(session);
}

export async function saveCommentAnchorCleanup(
  session: CommentDraftSession,
  docId: string,
  threadId: string,
): Promise<void> {
  await withSession<void>(session, 'readwrite', (tx, finish) => {
    tx.objectStore(REPAIRS).put(
      {
        account: accountKey(session.scope.backendId, session.scope.principalId),
        scope: scopeKey(session.scope),
        docId,
        threadId,
      },
      recordKey(session.scope, threadId),
    );
    finish();
  });
  changed(session);
}

export function listCommentAnchorCleanups(
  session: CommentDraftSession,
): Promise<CommentAnchorCleanupRecord[]> {
  return withSession(session, 'readonly', (tx, finish, fail) => {
    const request = tx.objectStore(REPAIRS).index('scope').getAll(scopeKey(session.scope));
    request.onsuccess = () => {
      try {
        finish(request.result.map((item: unknown) => parse(cleanupSchema, item)));
      } catch (error) {
        fail(error);
      }
    };
  });
}

export async function clearCommentAnchorCleanup(
  session: CommentDraftSession,
  threadId: string,
): Promise<void> {
  await withSession<void>(session, 'readwrite', (tx, finish) => {
    tx.objectStore(REPAIRS).delete(recordKey(session.scope, threadId));
    finish();
  });
  changed(session);
}
export async function purgeCommentDraftsForAccount(account: CloudAccountRef): Promise<void> {
  return purgeAccountRecords(account.server, account.accountId, true);
}
async function purgeAccountRecords(
  backendId: string,
  principalId: string,
  revoke: boolean,
): Promise<void> {
  const account = accountKey(backendId, principalId);
  const marker = cleanupMarker(backendId, principalId);
  localGenerations.set(account, (localGenerations.get(account) ?? 0) + 1);
  pendingCleanups.add(account);
  marker?.write('1');
  if (revoke) notify({ kind: 'purged', backendId, principalId });
  await transaction<void>('readwrite', (tx, finish, fail) => {
    readAccount(
      tx,
      account,
      (state) => {
        tx.objectStore(ACCOUNTS).put(
          { generation: state.generation + 1, cleanupPending: true },
          account,
        );
        finish();
      },
      fail,
    );
  });
  await transaction<void>('readwrite', (tx, finish, fail) => {
    readAccount(
      tx,
      account,
      (state) => {
        const cursor = tx.objectStore(RECORDS).index('account').openCursor(account);
        cursor.onsuccess = () => {
          if (cursor.result) {
            cursor.result.delete();
            cursor.result.continue();
          } else {
            const pending = tx.objectStore(OUTBOX).index('account').openCursor(account);
            pending.onsuccess = () => {
              if (pending.result) {
                const item = readableOutbox(pending.result.value);
                if (
                  (item !== null && item.attempts === 0) ||
                  awaitingDocument(pending.result.value) !== null
                )
                  pending.result.delete();
                pending.result.continue();
              } else {
                tx.objectStore(ACCOUNTS).put({ ...state, cleanupPending: false }, account);
                finish();
              }
            };
          }
        };
      },
      fail,
    );
  });
  marker?.remove();
  pendingCleanups.delete(account);
  if (revoke) notify({ kind: 'purged', backendId, principalId });
}
