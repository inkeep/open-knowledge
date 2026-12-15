import { SUPPORTED_DOC_EXTENSIONS } from '@inkeep/openknowledge-core';
import { BRAIN_FULL_AGENT_MESSAGE } from '@inkeep/openknowledge-core/cloud-constants';
import {
  COMMENT_BODY_MAX_LENGTH,
  type CommentMentionCandidatesOutcome,
  type CommentMessageDeletionOutcome,
  type CommentOperationResult,
  type CommentsService,
  type CommentsServiceFailure,
  CommentTargetSchema,
  type CommentThreadCounts,
  type CommentThreadDeletionOutcome,
  type CommentThreadListOutcome,
  type CommentThreadOutcome,
  type CommentThreadStatusOutcome,
  type CommentTokenPart,
  type CommentWriter,
  commentOperationTarget,
  commentTimestamps,
  escapeCommentTokenText,
  isUserMentionId,
  type ListCommentThreadsRequest,
  parseCommentTokens,
  type StoredCommentMessage,
  type StoredCommentThread,
  stepThreadStatus,
  type ThreadStatusEvent,
} from '@inkeep/openknowledge-core/comments-api';
import { isEmailAddress } from '@inkeep/openknowledge-core/public-api';
import type { User, WriterCredit } from '@inkeep/openknowledge-core/public-api/schemas';
import {
  generateResourceId,
  isResourceIdOfUuid,
  resourceIdFormsOfUuid,
} from '@inkeep/openknowledge-core/resource-ids';
import { presentCredit, type StoredCredit } from '@inkeep/openknowledge-core/utils/identity';
import type { CommentMentionScope } from '@inkeep/openknowledge-server/comments-api';
import {
  assertBrainMutationAuthority,
  type BrainActionAuthority,
  isBrainStorageFullError,
} from '@inkeep/openknowledge-server/storage-runtime';
import { hashCommentBody, PRESERVE_ORIGINAL_BODY_HASH } from './comment-body.ts';
import {
  commentWriterOf,
  parseCommentMessageRow,
  parseCommentThreadListRow,
  storedCommentCreditOf,
} from './db/comment-schema.ts';
import type { BrainDb, BrainTransaction, Synchronous } from './db/contract.ts';
import { isCapacityFailure } from './db/errors.ts';
import { principals, ROOT_PARENT_SENTINEL } from './db/schema.ts';
import { writerColumns } from './doclog/writer-columns.ts';
import { docFileSuffix, splitDocFileName } from './registry/catalog/names.ts';

type StoredThread = ReturnType<typeof decodeListedThread>;

export interface CreateCommentsServiceOptions {
  readonly db: BrainDb;
  readonly workspaceId: string;
  readonly mintId?: () => string;
  readonly activePrincipalIds?: () => Promise<ReadonlySet<string>>;
  readonly knownActivePrincipalIds?: () => Promise<ReadonlySet<string> | undefined>;
  readonly workspacePrincipals?: () => Promise<WorkspacePrincipals | undefined>;
}

export interface WorkspacePrincipals {
  readonly active: ReadonlySet<string>;
  readonly removed: ReadonlySet<string>;
  readonly complete: boolean;
}

class StoredCommentStateError extends Error {
  constructor(cause: unknown) {
    super('Stored comment state is invalid.', { cause });
  }
}

interface CommentMembers {
  readonly isMember: (principalId: string) => boolean;
  readonly mentionable: ReadonlySet<string>;
}

const NO_MENTIONABLE_PRINCIPALS: ReadonlySet<string> = new Set();

interface RecordedPrincipal {
  readonly displayName: string | null;
  readonly email: string | null;
}

function candidateEmail(email: string | null): string | null {
  const trimmed = email?.trim();
  return trimmed && isEmailAddress(trimmed) ? trimmed : null;
}

function principalLabel(principal: RecordedPrincipal, mayShowEmail: boolean): string | null {
  return principal.displayName?.trim() || (mayShowEmail && principal.email?.trim()) || null;
}

function byNameThenId(
  a: { readonly displayName: string; readonly userId: string },
  b: { readonly displayName: string; readonly userId: string },
): number {
  if (a.displayName !== b.displayName) return a.displayName < b.displayName ? -1 : 1;
  return a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0;
}

function mentionedPeople(body: string | undefined): string[] {
  const parts = body === undefined ? [] : (parseCommentTokens(body) ?? []);
  return parts.flatMap((part) => (part.kind === 'mention' ? [part.userId] : []));
}

function introducesPeople(body: string, previousBody?: string): boolean {
  const remaining = new Map<string, number>();
  for (const userId of mentionedPeople(previousBody))
    remaining.set(userId, (remaining.get(userId) ?? 0) + 1);
  return mentionedPeople(body).some((userId) => {
    const left = remaining.get(userId) ?? 0;
    if (left === 0) return true;
    remaining.set(userId, left - 1);
    return false;
  });
}

const THREAD_COLUMNS =
  't.thread_id AS threadId, t.doc_id AS docId, t.target AS target, t.visibility AS visibility, t.created_by AS createdBy, t.status AS status, t.created_at AS createdAt, COALESCE(t.updated_at, t.created_at) AS updatedAt, t.principal_id AS principalId, t.actor_client_id AS actorClientId, t.actor_connection_type AS actorConnectionType, t.actor_session_id AS actorSessionId, t.actor_session_name AS actorSessionName';
const SCOPED_THREAD_COLUMNS = `${THREAD_COLUMNS}, d.name AS docFileName, d.parent_folder_id AS docParent`;

const WRITER_COLUMNS =
  'principal_id AS principalId, actor_client_id AS actorClientId, actor_connection_type AS actorConnectionType, actor_session_id AS actorSessionId, actor_session_name AS actorSessionName';

const MESSAGE_COLUMNS =
  'm.message_id AS messageId, m.thread_id AS threadId, m.created_by AS createdBy, m.principal_id AS principalId, m.actor_client_id AS actorClientId, m.actor_connection_type AS actorConnectionType, m.actor_session_id AS actorSessionId, m.actor_session_name AS actorSessionName, m.body AS body, m.created_at AS createdAt, COALESCE(m.updated_at, m.created_at) AS updatedAt';

const recordedPrincipalsByTransaction = new WeakMap<
  BrainTransaction,
  Map<string, RecordedPrincipal | undefined>
>();

function recordedPrincipal(tx: BrainTransaction, userId: string): RecordedPrincipal | undefined {
  let recorded = recordedPrincipalsByTransaction.get(tx);
  if (recorded === undefined) {
    recorded = new Map();
    recordedPrincipalsByTransaction.set(tx, recorded);
  }
  if (!recorded.has(userId))
    recorded.set(
      userId,
      tx.query<RecordedPrincipal>(
        'SELECT display_name AS displayName, display_email AS email FROM principals WHERE principal_id = ?',
        [userId],
      ).rows[0],
    );
  return recorded.get(userId);
}

function recordedUser(
  tx: BrainTransaction,
  userId: string,
  members: CommentMembers,
  mentionScope: CommentMentionScope,
): User | undefined {
  const row = recordedPrincipal(tx, userId);
  if (row === undefined) return undefined;
  return {
    userId,
    name: principalLabel(row, false) ?? '',
    image: null,
    email:
      mentionScope === 'project' && members.isMember(userId)
        ? (candidateEmail(row.email) ?? '')
        : '',
  };
}

function storedCreditOf(row: unknown): StoredCredit {
  const stored = storedCommentCreditOf(row);
  if (stored === undefined) throw new StoredCommentStateError(row);
  return stored;
}

function creditOf(
  tx: BrainTransaction,
  stored: StoredCredit,
  members: CommentMembers,
  mentionScope: CommentMentionScope,
): WriterCredit {
  return presentCredit(stored, {
    personOf: (userId) => recordedUser(tx, userId, members, mentionScope),
  });
}

function decodeListedThread(row: unknown) {
  const parsed = parseCommentThreadListRow(row);
  if (!parsed.success) throw new StoredCommentStateError(parsed.error);
  return { ...parsed.data, storedCredit: storedCreditOf(row) };
}

function storedThreadCredit(tx: BrainTransaction, threadId: string): StoredCredit {
  return storedCreditOf(
    tx.query(
      `SELECT created_by AS createdBy, ${WRITER_COLUMNS} FROM comment_threads WHERE thread_id = ?`,
      [threadId],
    ).rows[0],
  );
}

interface MentionedDocument {
  readonly docName: string;
  readonly path: string;
}

const mentionedDocumentsByTransaction = new WeakMap<
  BrainTransaction,
  Map<string, MentionedDocument | undefined>
>();

function lookupMentionedDocument(
  tx: BrainTransaction,
  target: string,
  workspaceId: string,
): MentionedDocument | undefined {
  const segments = target.split('/');
  const leaf = segments.pop() ?? '';
  let parent = ROOT_PARENT_SENTINEL;
  for (const segment of segments) {
    const folder = tx.query<{ folderId: string }>(
      `SELECT folder_id AS folderId FROM folders
       WHERE brain_id = ? AND coalesce(parent_folder_id, '${ROOT_PARENT_SENTINEL}') = ?
         AND name = ? AND deleted_at IS NULL`,
      [workspaceId, parent, segment],
    ).rows[0];
    if (folder === undefined) return undefined;
    parent = folder.folderId;
  }
  const names = [leaf, ...SUPPORTED_DOC_EXTENSIONS.map((suffix) => `${leaf}${suffix}`)];
  const docs = tx.query<{ name: string }>(
    `SELECT name FROM docs
     WHERE brain_id = ? AND coalesce(parent_folder_id, '${ROOT_PARENT_SENTINEL}') = ?
       AND name IN (${names.map(() => '?').join(', ')}) AND deleted_at IS NULL`,
    [workspaceId, parent, ...names],
  ).rows;
  const folderPath = segments.join('/');
  const inFolder = (name: string) => (folderPath === '' ? name : `${folderPath}/${name}`);
  const document = (fileName: string): MentionedDocument => ({
    docName: inFolder(splitDocFileName(fileName).leaf),
    path: inFolder(fileName),
  });
  const byFileName = docs.find((doc) => doc.name === leaf && docFileSuffix(doc.name) !== '');
  if (byFileName !== undefined) return document(byFileName.name);
  const byDocName = docs.find((doc) => splitDocFileName(doc.name).leaf === leaf);
  return byDocName === undefined ? undefined : document(byDocName.name);
}

function resolveMentionedDocument(tx: BrainTransaction, target: string, workspaceId: string) {
  let resolved = mentionedDocumentsByTransaction.get(tx);
  if (resolved === undefined) {
    resolved = new Map();
    mentionedDocumentsByTransaction.set(tx, resolved);
  }
  if (!resolved.has(target)) resolved.set(target, lookupMentionedDocument(tx, target, workspaceId));
  return resolved.get(target);
}

function projectedCommentText(part: CommentTokenPart): string {
  switch (part.kind) {
    case 'text':
      return part.text;
    case 'file':
      return part.alias ?? 'File';
    case 'mention':
      return 'Member';
    case 'agent':
      return 'Agent';
  }
}

function decodeMessage(
  tx: BrainTransaction,
  row: unknown,
  workspaceId: string,
  members: CommentMembers,
  mentionScope: CommentMentionScope,
): StoredCommentMessage {
  const parsed = parseCommentMessageRow(row);
  if (!parsed.success) throw new StoredCommentStateError(parsed.error);
  const { messageId, ...stored } = parsed.data;
  const message = {
    ...stored,
    id: messageId,
    credit: creditOf(tx, storedCreditOf(row), members, mentionScope),
    ...commentTimestamps(parsed.data),
  };
  const parts = parseCommentTokens(message.body, {
    includeCodeMentions: mentionScope === 'document',
  });
  if (mentionScope === 'document') {
    const readable =
      parts === null ? 'Comment unavailable' : parts.map(projectedCommentText).join('');
    const body = escapeCommentTokenText(readable);
    const encodedParts = parseCommentTokens(body);
    const readableTextPreserved =
      encodedParts?.every((part) => part.kind === 'text') &&
      encodedParts.map((part) => part.text).join('') === readable;
    return {
      ...message,
      body:
        body.length > COMMENT_BODY_MAX_LENGTH || !readableTextPreserved
          ? 'Comment unavailable'
          : body,
      resolvedMentions: [],
      resolvedDocuments: [],
    };
  }
  if (parts === null) return { ...message, resolvedMentions: [], resolvedDocuments: [] };
  const people = new Map<string, User>();
  for (const part of parts) {
    if (part.kind !== 'mention' || people.has(part.userId)) continue;
    people.set(
      part.userId,
      recordedUser(tx, part.userId, members, mentionScope) ?? {
        userId: part.userId,
        name: '',
        image: null,
        email: '',
      },
    );
  }
  const documents = new Map<string, { path: string | null }>();
  for (const part of parts) {
    if (part.kind !== 'file' || documents.has(part.target)) continue;
    const document = resolveMentionedDocument(tx, part.target, workspaceId);
    documents.set(part.target, { path: document?.path ?? null });
  }
  return {
    ...message,
    resolvedDocuments: [...documents].map(([target, value]) => ({ target, ...value })),
    resolvedMentions: [...people.values()],
  };
}

function documentBelongsToWorkspace(
  tx: BrainTransaction,
  docId: string,
  workspaceId: string,
): boolean {
  return (
    tx.query('SELECT 1 FROM docs WHERE doc_id = ? AND brain_id = ?', [docId, workspaceId]).rows
      .length > 0
  );
}

interface LiveFolder {
  readonly name: string;
  readonly parentFolderId: string | null;
}

type LiveFolderLookup = (folderId: string) => LiveFolder | undefined;

function liveFolderLookup(tx: BrainTransaction, workspaceId: string): LiveFolderLookup {
  const found = new Map<string, LiveFolder | undefined>();
  return (folderId) => {
    if (!found.has(folderId))
      found.set(
        folderId,
        tx.query<LiveFolder>(
          `SELECT name, parent_folder_id AS parentFolderId FROM folders
           WHERE folder_id = ? AND brain_id = ? AND deleted_at IS NULL`,
          [folderId, workspaceId],
        ).rows[0],
      );
    return found.get(folderId);
  };
}

function documentPath(
  document: { readonly name: string; readonly parentFolderId: string | null },
  folderOf: LiveFolderLookup,
): string {
  const folders: string[] = [];
  const visited = new Set<string>();
  let parentFolderId = document.parentFolderId;
  while (parentFolderId !== null) {
    if (visited.has(parentFolderId)) return document.name;
    visited.add(parentFolderId);
    const folder = folderOf(parentFolderId);
    if (folder === undefined) return document.name;
    folders.unshift(folder.name);
    parentFolderId = folder.parentFolderId;
  }
  return [...folders, document.name].join('/');
}

function workspaceDocumentPath(
  tx: BrainTransaction,
  docId: string,
  workspaceId: string,
): string | undefined {
  const document = tx.query<{ name: string; parentFolderId: string | null }>(
    'SELECT name, parent_folder_id AS parentFolderId FROM docs WHERE doc_id = ? AND brain_id = ?',
    [docId, workspaceId],
  ).rows[0];
  return document === undefined
    ? undefined
    : documentPath(document, liveFolderLookup(tx, workspaceId));
}

type ScopedThreadRow = Record<string, unknown> & {
  readonly docFileName: string;
  readonly docParent: string | null;
};

function decodeScopedThread(row: ScopedThreadRow, folderOf: LiveFolderLookup): StoredThread {
  const { docFileName, docParent, ...thread } = row;
  return decodeListedThread({
    ...thread,
    path: documentPath({ name: docFileName, parentFolderId: docParent }, folderOf),
  });
}

function readScopedThread(
  tx: BrainTransaction,
  threadId: string,
  workspaceId: string,
): StoredThread | null {
  const row = tx.query<ScopedThreadRow>(
    `SELECT ${SCOPED_THREAD_COLUMNS}
     FROM comment_threads t
     JOIN docs d ON d.doc_id = t.doc_id
     WHERE t.thread_id = ? AND d.brain_id = ? AND t.deleted_at IS NULL`,
    [threadId, workspaceId],
  ).rows[0];
  return row === undefined ? null : decodeScopedThread(row, liveFolderLookup(tx, workspaceId));
}

function readOperationThread(
  tx: BrainTransaction,
  operationId: string,
  workspaceId: string,
): StoredThread | null {
  for (const threadId of resourceIdFormsOfUuid('commentThread', operationId)) {
    const thread = readScopedThread(tx, threadId, workspaceId);
    if (thread) return thread;
  }
  return null;
}

interface DeletedOperationThread {
  readonly threadId: string;
  readonly createdBy: string;
  readonly docId: string;
  readonly visibility: string;
  readonly target: string;
}

function readDeletedOperationThread(
  tx: BrainTransaction,
  operationId: string,
): DeletedOperationThread | undefined {
  return tx.query<DeletedOperationThread>(
    'SELECT thread_id AS threadId, created_by AS createdBy, doc_id AS docId, visibility, target FROM comment_threads WHERE thread_id IN (?, ?) AND deleted_at IS NOT NULL',
    [...resourceIdFormsOfUuid('commentThread', operationId)],
  ).rows[0];
}

function sameStoredTarget(stored: string, target: unknown): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stored);
  } catch {
    return false;
  }
  const storedTarget = CommentTargetSchema.safeParse(parsed);
  const requested = CommentTargetSchema.safeParse(target);
  return (
    storedTarget.success &&
    requested.success &&
    JSON.stringify(storedTarget.data) === JSON.stringify(requested.data)
  );
}

interface OperationMessage {
  readonly messageId: string;
  readonly threadId: string;
  readonly createdBy: string;
  readonly originalBodyHash: string | null;
  readonly legacyBody: string | null;
}

function readOperationMessage(
  tx: BrainTransaction,
  operationId: string,
): OperationMessage | undefined {
  return tx.query<OperationMessage>(
    `SELECT message_id AS messageId, thread_id AS threadId, created_by AS createdBy,
            original_body_hash AS originalBodyHash,
            CASE WHEN original_body_hash IS NULL AND updated_at = created_at THEN body END AS legacyBody
     FROM comment_messages WHERE message_id IN (?, ?)`,
    [...resourceIdFormsOfUuid('commentMessage', operationId)],
  ).rows[0];
}

function matchesOriginalBody(message: OperationMessage, body: string): boolean {
  return message.originalBodyHash === null
    ? message.legacyBody === body
    : message.originalBodyHash === hashCommentBody(body);
}

function threadSelection(
  workspaceId: string,
  command: ListCommentThreadsRequest & { readonly viewer?: string },
) {
  const params: unknown[] = [workspaceId];
  let sql = `FROM comment_threads t
    CROSS JOIN docs d ON d.doc_id = t.doc_id
    WHERE d.brain_id = ? AND d.deleted_at IS NULL AND t.deleted_at IS NULL`;
  if (command.documentId !== undefined) {
    sql += ' AND t.doc_id = ?';
    params.push(command.documentId);
  }
  if (command.status !== undefined) {
    sql += ' AND t.status = ?';
    params.push(command.status);
  }
  if (command.viewer !== undefined) {
    sql += " AND (t.visibility = 'shared' OR t.created_by = ?)";
    params.push(command.viewer);
  }
  return { sql, params };
}

function readMessages(
  tx: BrainTransaction,
  threadIds: readonly string[],
  workspaceId: string,
  members: CommentMembers,
  mentionScope: CommentMentionScope,
): StoredCommentMessage[] {
  const result = tx.query(
    `SELECT ${MESSAGE_COLUMNS} FROM comment_messages m
     WHERE m.thread_id IN (${threadIds.map(() => '?').join(', ')}) AND m.deleted_at IS NULL
     ORDER BY m.thread_id, m.created_at, m.rowid`,
    threadIds,
  );
  return result.rows.map((row) => decodeMessage(tx, row, workspaceId, members, mentionScope));
}

function acceptMentions(
  tx: BrainTransaction,
  body: string,
  visibility: StoredThread['visibility'],
  workspaceId: string,
  mentionable: ReadonlySet<string>,
  mentionScope: CommentMentionScope,
  previousBody?: string,
): CommentTokenPart[] | null {
  const parts = parseCommentTokens(body);
  if (parts === null) return null;
  const previous = previousBody === undefined ? [] : (parseCommentTokens(previousBody) ?? []);
  const previouslyMentioned = new Map<string, number>();
  for (const part of previous) {
    if (part.kind === 'text' || part.kind === 'agent') continue;
    const id = part.kind === 'file' ? `doc:${part.target}` : `user:${part.userId}`;
    previouslyMentioned.set(id, (previouslyMentioned.get(id) ?? 0) + 1);
  }
  for (const mention of parts) {
    if (mention.kind === 'text' || mention.kind === 'agent') continue;
    if (mention.kind === 'mention' && visibility === 'private') return null;
    const id = mention.kind === 'file' ? `doc:${mention.target}` : `user:${mention.userId}`;
    const remaining = previouslyMentioned.get(id) ?? 0;
    if (remaining > 0) {
      previouslyMentioned.set(id, remaining - 1);
      continue;
    }
    if (mentionScope === 'document') return null;
    if (mention.kind === 'file') {
      if (resolveMentionedDocument(tx, mention.target, workspaceId) === undefined) return null;
      continue;
    }
    if (!mentionable.has(mention.userId)) return null;
  }
  return parts;
}

const WRITER_INSERT_COLUMNS =
  'principal_id, actor_client_id, actor_connection_type, actor_session_id, actor_session_name';

function committed(
  tx: BrainTransaction,
  state: CommentOperationResult['state'],
  thread: StoredCommentThread,
  messageId: string,
): CommentOperationResult {
  const committedBy = commentWriterOf(
    tx.query(`SELECT ${WRITER_COLUMNS} FROM comment_messages WHERE message_id = ?`, [messageId])
      .rows[0],
  );
  return committedBy === undefined ? { state, thread } : { state, thread, committedBy };
}

function touchThread(tx: BrainTransaction, thread: StoredThread, now: number): StoredThread {
  const updatedAt = Math.max(now, (thread.updatedAt ?? thread.createdAt) + 1);
  tx.query('UPDATE comment_threads SET updated_at = ? WHERE thread_id = ?', [
    updatedAt,
    thread.threadId,
  ]);
  return { ...thread, updatedAt };
}

export async function readCommentThreadIdsByDocument(
  db: Pick<BrainDb, 'transaction' | 'maxBoundParameters'>,
  workspaceId: string,
  docIds: readonly string[],
): Promise<ReadonlyMap<string, readonly string[]>> {
  const batch = Math.max(1, db.maxBoundParameters - 1);
  const rows = await db.transaction((tx) => {
    const found: { docId: string; threadId: string }[] = [];
    for (let start = 0; start < docIds.length; start += batch) {
      const ids = docIds.slice(start, start + batch);
      found.push(
        ...tx.query<{ docId: string; threadId: string }>(
          `SELECT t.doc_id AS docId, t.thread_id AS threadId
           FROM comment_threads t
           JOIN docs d ON d.doc_id = t.doc_id
           WHERE d.brain_id = ? AND t.deleted_at IS NULL AND t.doc_id IN (${ids.map(() => '?').join(', ')})
           ORDER BY t.doc_id, t.thread_id`,
          [workspaceId, ...ids],
        ).rows,
      );
    }
    return found;
  });
  const threads = new Map<string, string[]>();
  for (const { docId, threadId } of rows) {
    const known = threads.get(docId);
    if (known) known.push(threadId);
    else threads.set(docId, [threadId]);
  }
  return threads;
}

interface ActionScopedCommentsService extends CommentsService {
  withActionAuthority(
    authority: BrainActionAuthority | undefined,
    mentionScope: CommentMentionScope,
    writer?: CommentWriter,
  ): CommentsService;
}

class CommentActionRefusal extends Error {
  readonly refusal: unknown;

  constructor(refusal: unknown) {
    super('Comment action refused.');
    this.refusal = refusal;
  }
}

export function createCommentsService(
  options: CreateCommentsServiceOptions,
): ActionScopedCommentsService {
  return createScopedCommentsService(options, 'project');
}

function createScopedCommentsService(
  options: CreateCommentsServiceOptions,
  mentionScope: CommentMentionScope,
  actionAuthority?: BrainActionAuthority,
  writer?: CommentWriter,
): ActionScopedCommentsService {
  const assertCurrent = () => {
    try {
      assertBrainMutationAuthority(actionAuthority);
    } catch (cause) {
      throw new CommentActionRefusal(cause);
    }
  };
  const mintThreadId = options.mintId ?? (() => generateResourceId('commentThread'));
  const mintMessageId = options.mintId ?? (() => generateResourceId('commentMessage'));
  const withMessages = (
    tx: BrainTransaction,
    thread: StoredThread,
    members: CommentMembers,
    messages = readMessages(tx, [thread.threadId], options.workspaceId, members, mentionScope),
  ): StoredCommentThread => {
    const { threadId, docId, createdAt, updatedAt, storedCredit, ...stored } = thread;
    return {
      id: threadId,
      documentId: docId,
      ...stored,
      credit: creditOf(tx, storedCredit, members, mentionScope),
      ...commentTimestamps({ createdAt, updatedAt }),
      messages,
    };
  };

  const verifiedMembers =
    (supplier = options.activePrincipalIds) =>
    async (): Promise<CommentMembers> => {
      const mentionable = supplier
        ? await supplier()
        : new Set(
            (
              await options.db.drizzle
                .select({ principalId: principals.principalId })
                .from(principals)
            ).map((row) => row.principalId),
          );
      const listed = options.knownActivePrincipalIds
        ? await options.knownActivePrincipalIds()
        : mentionable;
      return {
        mentionable,
        isMember: (principalId) =>
          mentionable.has(principalId) && (listed?.has(principalId) ?? false),
      };
    };

  const knownMembers = async (): Promise<CommentMembers> => {
    if (!options.knownActivePrincipalIds) return verifiedMembers()();
    const known = await options.knownActivePrincipalIds();
    return {
      mentionable: NO_MENTIONABLE_PRINCIPALS,
      isMember: (principalId) => known?.has(principalId) ?? false,
    };
  };

  const membersFor = (body: string, previousBody?: string) =>
    mentionScope !== 'document' && introducesPeople(body, previousBody)
      ? verifiedMembers()
      : knownMembers;

  const membersForCreate = (body: string, visibility: StoredThread['visibility']) =>
    visibility === 'private' ? knownMembers : membersFor(body);

  const membersForEdit = (threadId: string, messageId: string, body: string) =>
    mentionScope === 'document' || mentionedPeople(body).length === 0
      ? knownMembers
      : async (): Promise<CommentMembers> => {
          const stored = await options.db.query<{ body: string }>(
            'SELECT body FROM comment_messages WHERE message_id = ? AND thread_id = ? AND deleted_at IS NULL',
            [messageId, threadId],
          );
          return membersFor(body, stored.rows[0]?.body)();
        };

  const withStorageErrors = async <R>(
    operation: () => Promise<R>,
  ): Promise<R | CommentsServiceFailure> => {
    try {
      return await operation();
    } catch (cause) {
      if (cause instanceof CommentActionRefusal) throw cause.refusal;
      if (isBrainStorageFullError(cause)) {
        return { ok: false, reason: 'project-storage-full', message: cause.message, cause };
      }
      if (isCapacityFailure(cause)) {
        return {
          ok: false,
          reason: 'project-storage-full',
          message: BRAIN_FULL_AGENT_MESSAGE,
          cause,
        };
      }
      if (cause instanceof StoredCommentStateError) {
        return { ok: false, reason: 'stored-state-invalid', cause: cause.cause };
      }
      return { ok: false, reason: 'authority-unavailable', cause };
    }
  };

  const run = <R, M extends CommentMembers = CommentMembers>(
    operation: (tx: BrainTransaction, members: M) => Synchronous<R>,
    loadMembers: () => Promise<M>,
  ) =>
    withStorageErrors(async () => {
      const members = await loadMembers();
      return options.db.transaction<R>((tx) => operation(tx, members));
    });

  const mutate = <R>(
    operation: (tx: BrainTransaction, members: CommentMembers) => Synchronous<R>,
    loadMembers: () => Promise<CommentMembers>,
  ): Promise<R | CommentsServiceFailure> =>
    run((tx, members) => {
      assertCurrent();
      return operation(tx, members);
    }, loadMembers);

  const withThread = (
    threadId: string,
    operation: (
      tx: BrainTransaction,
      thread: StoredThread,
      members: CommentMembers,
    ) => CommentThreadOutcome,
    loadMembers: () => Promise<CommentMembers>,
    mutation = true,
  ): Promise<CommentThreadOutcome> =>
    (mutation ? mutate : run)<CommentThreadOutcome>((tx, members) => {
      const thread = readScopedThread(tx, threadId, options.workspaceId);
      if (thread === null) return { ok: false, reason: 'thread-not-found' };
      return operation(tx, thread, members);
    }, loadMembers);

  const settleStatus = (
    threadId: string,
    event: ThreadStatusEvent,
  ): Promise<CommentThreadStatusOutcome> =>
    mutate<CommentThreadStatusOutcome>((tx, members) => {
      const thread = readScopedThread(tx, threadId, options.workspaceId);
      if (thread === null) return { ok: false, reason: 'thread-not-found' };
      const step = stepThreadStatus(thread.status, event);
      if (step.kind === 'stay')
        return { ok: true, thread: withMessages(tx, thread, members), from: thread.status, step };
      const updatedAt = Math.max(options.db.now(), (thread.updatedAt ?? thread.createdAt) + 1);
      tx.query('UPDATE comment_threads SET status = ?, updated_at = ? WHERE thread_id = ?', [
        step.to,
        updatedAt,
        thread.threadId,
      ]);
      return {
        ok: true,
        thread: withMessages(tx, { ...thread, status: step.to, updatedAt }, members),
        from: thread.status,
        step,
      };
    }, knownMembers);

  const writerValues = (actor: string) => {
    if (writer !== undefined && writer.principalId !== actor)
      throw new Error('A comment writer must name the person the comment is written for.');
    return writerColumns(
      writer ?? {
        principalId: actor,
        clientId: null,
        connectionType: null,
        sessionId: null,
        sessionName: null,
      },
    );
  };

  const insertThread = (
    tx: BrainTransaction,
    thread: Pick<StoredThread, 'threadId' | 'docId' | 'target' | 'visibility' | 'createdBy'>,
    at: number,
  ): void => {
    tx.query(
      `INSERT INTO comment_threads(thread_id, doc_id, target, visibility, created_by, status, created_at, updated_at, ${WRITER_INSERT_COLUMNS})
       VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        thread.threadId,
        thread.docId,
        JSON.stringify(thread.target),
        thread.visibility,
        thread.createdBy,
        'open',
        at,
        at,
        ...writerValues(thread.createdBy),
      ],
    );
  };

  const insertMessage = (
    tx: BrainTransaction,
    message: {
      readonly messageId: string;
      readonly threadId: string;
      readonly author: string;
      readonly body: string;
      readonly originalBodyHash?: string;
      readonly at: number;
    },
  ): void => {
    const latest = tx.query<{ latest: number | null }>(
      'SELECT MAX(created_at) AS latest FROM comment_messages WHERE thread_id = ?',
      [message.threadId],
    ).rows[0]?.latest;
    const at = Math.max(
      message.at,
      latest === null || latest === undefined ? message.at : latest + 1,
    );
    tx.query(
      `INSERT INTO comment_messages(message_id, thread_id, created_by, body, original_body_hash, created_at, updated_at, ${WRITER_INSERT_COLUMNS}) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        message.messageId,
        message.threadId,
        message.author,
        message.body,
        message.originalBodyHash ?? null,
        at,
        at,
        ...writerValues(message.author),
      ],
    );
  };

  return {
    withActionAuthority: (authority, scope, scopedWriter) =>
      createScopedCommentsService(options, scope, authority, scopedWriter),
    listMentionCandidates() {
      const candidateMembers = verifiedMembers(options.activePrincipalIds);
      return run<
        CommentMentionCandidatesOutcome,
        CommentMembers & { workspace: WorkspacePrincipals | undefined }
      >(
        (tx, members) => {
          const recorded = tx.query<RecordedPrincipal & { userId: string }>(
            'SELECT principal_id AS userId, display_name AS displayName, display_email AS email FROM principals',
          ).rows;
          const candidates = recorded
            .filter(
              (candidate) =>
                members.mentionable.has(candidate.userId) && isUserMentionId(candidate.userId),
            )
            .map((candidate) => ({
              userId: candidate.userId,
              displayName: principalLabel(candidate, true) ?? candidate.userId,
              email: candidateEmail(candidate.email),
            }))
            .sort(byNameThenId);
          const { workspace } = members;
          if (workspace === undefined) return { ok: true, candidates };
          const candidateIds = new Set(candidates.map((candidate) => candidate.userId));
          const workspacePeople = recorded.flatMap((person) => {
            if (candidateIds.has(person.userId)) return [];
            const removed = workspace.removed.has(person.userId);
            const current = !removed && workspace.active.has(person.userId);
            const displayName = principalLabel(person, current);
            return isUserMentionId(person.userId) && (current || removed) && displayName !== null
              ? [{ userId: person.userId, displayName, removed }]
              : [];
          });
          return {
            ok: true,
            candidates,
            people: [
              ...candidates.map(({ userId, displayName }) => ({
                userId,
                displayName,
                removed: false,
              })),
              ...workspacePeople,
            ].sort(byNameThenId),
            peopleComplete: workspace.complete,
          };
        },
        async () => {
          const [members, workspace] = await Promise.all([
            candidateMembers(),
            options.workspacePrincipals?.(),
          ]);
          return { ...members, workspace };
        },
      );
    },
    create(actor, command) {
      const at = options.db.now();
      const threadId = mintThreadId();
      return mutate<CommentThreadOutcome>(
        (tx, members) => {
          const path = workspaceDocumentPath(tx, command.documentId, options.workspaceId);
          if (path === undefined) return { ok: false, reason: 'document-not-found' };
          const parts = acceptMentions(
            tx,
            command.body,
            command.visibility,
            options.workspaceId,
            members.mentionable,
            mentionScope,
          );
          if (parts === null) return { ok: false, reason: 'mention-invalid' };
          options.db.capacity.assertGrowthAllowed('comment');
          insertThread(
            tx,
            {
              threadId,
              docId: command.documentId,
              target: command.target,
              visibility: command.visibility,
              createdBy: actor,
            },
            at,
          );
          insertMessage(tx, {
            messageId: mintMessageId(),
            threadId,
            author: actor,
            body: command.body,
            at,
          });
          const thread: StoredThread = {
            threadId,
            docId: command.documentId,
            path,
            target: command.target,
            visibility: command.visibility,
            createdBy: actor,
            status: 'open',
            createdAt: at,
            updatedAt: at,
            storedCredit: storedThreadCredit(tx, threadId),
          };
          return { ok: true, thread: withMessages(tx, thread, members) };
        },
        membersForCreate(command.body, command.visibility),
      );
    },

    list(command) {
      return run<CommentThreadListOutcome>((tx, members) => {
        if (
          command.documentId !== undefined &&
          !documentBelongsToWorkspace(tx, command.documentId, options.workspaceId)
        ) {
          return { ok: false, reason: 'document-not-found' };
        }
        let { sql, params } = threadSelection(options.workspaceId, command);
        if (command.after !== undefined) {
          sql += ' AND t.created_at <= ? AND (t.created_at < ? OR t.thread_id > ?)';
          params.push(command.after.createdAt, command.after.createdAt, command.after.threadId);
        }
        const limit = command.limit === undefined ? '' : ' LIMIT ?';
        if (command.limit !== undefined) params.push(command.limit);
        const result = tx.query<ScopedThreadRow>(
          `SELECT ${SCOPED_THREAD_COLUMNS} ${sql}
           ORDER BY t.created_at DESC, t.thread_id ASC${limit}`,
          params,
        );
        const folderOf = liveFolderLookup(tx, options.workspaceId);
        const threads: StoredCommentThread[] = [];
        const batchSize = options.db.maxBoundParameters;
        for (let start = 0; start < result.rows.length; start += batchSize) {
          const batch = result.rows
            .slice(start, start + batchSize)
            .map((row) => decodeScopedThread(row, folderOf));
          const ids = batch.map((thread) => thread.threadId);
          const messages = readMessages(tx, ids, options.workspaceId, members, mentionScope);
          const byThread = Map.groupBy(messages, (message) => message.threadId);
          for (const thread of batch)
            threads.push(withMessages(tx, thread, members, byThread.get(thread.threadId) ?? []));
        }
        return { ok: true, threads };
      }, knownMembers);
    },

    countByDocument(command) {
      return withStorageErrors(async () => {
        const { sql, params } = threadSelection(options.workspaceId, command);
        const { rows } = await options.db.query<CommentThreadCounts>(
          `SELECT t.doc_id AS docId, SUM(t.status = 'open') AS open, SUM(t.status = 'resolved') AS resolved
           ${sql} GROUP BY t.doc_id`,
          params,
        );
        return { ok: true as const, counts: rows };
      });
    },

    read(command) {
      return withThread(
        command.threadId,
        (tx, thread, members) => ({
          ok: true,
          thread: withMessages(tx, thread, members),
        }),
        knownMembers,
        false,
      );
    },

    reply(actor, command) {
      const at = options.db.now();
      return withThread(
        command.threadId,
        (tx, thread, members) => {
          const parts = acceptMentions(
            tx,
            command.body,
            thread.visibility,
            options.workspaceId,
            members.mentionable,
            mentionScope,
          );
          if (parts === null) return { ok: false, reason: 'mention-invalid' };
          options.db.capacity.assertGrowthAllowed('comment');
          insertMessage(tx, {
            messageId: mintMessageId(),
            threadId: thread.threadId,
            author: actor,
            body: command.body,
            at,
          });
          return { ok: true, thread: withMessages(tx, touchThread(tx, thread, at), members) };
        },
        membersFor(command.body),
      );
    },

    editMessage(actor, command) {
      return withThread(
        command.threadId,
        (tx, thread, members) => {
          const existing = tx.query<{ body: string; updatedAt: number }>(
            `SELECT body, COALESCE(updated_at, created_at) AS updatedAt FROM comment_messages WHERE message_id = ? AND thread_id = ? AND created_by = ? AND deleted_at IS NULL`,
            [command.messageId, thread.threadId, actor],
          ).rows[0];
          if (!existing) return { ok: false, reason: 'message-not-found' };
          if (
            acceptMentions(
              tx,
              command.body,
              thread.visibility,
              options.workspaceId,
              members.mentionable,
              mentionScope,
              existing.body,
            ) === null
          ) {
            return { ok: false, reason: 'mention-invalid' };
          }
          if (existing.body === command.body)
            return { ok: true, thread: withMessages(tx, thread, members) };
          if (
            new TextEncoder().encode(command.body).byteLength >
            new TextEncoder().encode(existing.body).byteLength
          )
            options.db.capacity.assertGrowthAllowed('comment');
          const editedAt = Math.max(options.db.now(), existing.updatedAt + 1);
          const edited = tx.query(
            `UPDATE comment_messages SET body = ?, updated_at = ?, ${PRESERVE_ORIGINAL_BODY_HASH}
             WHERE message_id = ? AND thread_id = ? AND created_by = ? AND deleted_at IS NULL`,
            [
              command.body,
              editedAt,
              hashCommentBody(existing.body),
              command.messageId,
              thread.threadId,
              actor,
            ],
          );
          if (edited.rowCount !== 1) return { ok: false, reason: 'message-not-found' };
          return { ok: true, thread: withMessages(tx, touchThread(tx, thread, editedAt), members) };
        },
        membersForEdit(command.threadId, command.messageId, command.body),
      );
    },

    deleteMessage(actor, command) {
      return mutate<CommentMessageDeletionOutcome>((tx, members) => {
        const thread = readScopedThread(tx, command.threadId, options.workspaceId);
        if (thread === null) return { ok: false, reason: 'thread-not-found' };
        const own = tx.query(
          `SELECT 1 FROM comment_messages WHERE thread_id = ? AND message_id = ? AND created_by = ? AND deleted_at IS NULL`,
          [thread.threadId, command.messageId, actor],
        );
        if (own.rows.length === 0) return { ok: false, reason: 'message-not-found' };
        const others = tx.query(
          'SELECT 1 FROM comment_messages WHERE thread_id = ? AND message_id <> ? AND deleted_at IS NULL LIMIT 1',
          [thread.threadId, command.messageId],
        );
        if (others.rows.length === 0) return { ok: false, reason: 'last-message' };
        const message = withMessages(tx, thread, members).messages.find(
          ({ id }) => id === command.messageId,
        );
        if (message === undefined) return { ok: false, reason: 'message-not-found' };
        const removed = tx.query(
          `UPDATE comment_messages SET deleted_at = MAX(?, COALESCE(updated_at, created_at) + 1), deleted_by = ? WHERE message_id = ? AND thread_id = ? AND created_by = ? AND deleted_at IS NULL`,
          [options.db.now(), actor, command.messageId, thread.threadId, actor],
        );
        if (removed.rowCount !== 1) return { ok: false, reason: 'message-not-found' };
        return {
          ok: true,
          message,
          thread: withMessages(tx, touchThread(tx, thread, options.db.now()), members),
        };
      }, knownMembers);
    },

    resolve(command) {
      return settleStatus(command.threadId, 'resolve');
    },

    reopen(command) {
      return settleStatus(command.threadId, 'reopen');
    },

    deleteThread(actor, command) {
      return mutate<CommentThreadDeletionOutcome>((tx, members) => {
        const thread = readScopedThread(tx, command.threadId, options.workspaceId);
        if (thread === null || thread.createdBy !== actor)
          return { ok: false, reason: 'thread-not-found' };
        const removed = withMessages(tx, thread, members);
        tx.query(
          'UPDATE comment_threads SET deleted_at = MAX(?, COALESCE(updated_at, created_at) + 1), deleted_by = ? WHERE thread_id = ? AND deleted_at IS NULL',
          [options.db.now(), actor, thread.threadId],
        );
        return { ok: true, thread: removed };
      }, knownMembers);
    },

    applyOperation(actor, operation) {
      const now = options.db.now();
      const target = commentOperationTarget(operation);
      const loadMembers =
        operation.kind === 'edit'
          ? membersForEdit(target.threadId, target.messageId, operation.payload.body)
          : operation.kind === 'create'
            ? membersForCreate(operation.payload.body, operation.payload.visibility)
            : membersFor(operation.payload.body);
      return mutate<CommentOperationResult | CommentsServiceFailure>((tx, members) => {
        let thread: StoredThread;
        const messageId = target.messageId;
        if (operation.kind === 'create') {
          const command = operation.payload;
          const existing = readOperationThread(tx, operation.operationId, options.workspaceId);
          const keyedMessage = readOperationMessage(tx, operation.operationId);
          if (existing) {
            if (
              existing.createdBy !== actor ||
              existing.docId !== command.documentId ||
              existing.visibility !== command.visibility ||
              JSON.stringify(existing.target) !== JSON.stringify(command.target) ||
              keyedMessage?.threadId !== existing.threadId ||
              !matchesOriginalBody(keyedMessage, command.body)
            )
              return { ok: false, reason: 'operation-conflict' };
            return committed(
              tx,
              'replayed',
              withMessages(tx, existing, members),
              keyedMessage.messageId,
            );
          }
          const deleted = readDeletedOperationThread(tx, operation.operationId);
          if (deleted) {
            if (
              deleted.createdBy === actor &&
              deleted.docId === command.documentId &&
              deleted.visibility === command.visibility &&
              sameStoredTarget(deleted.target, command.target) &&
              keyedMessage?.threadId === deleted.threadId &&
              matchesOriginalBody(keyedMessage, command.body)
            )
              return { ok: false, reason: 'thread-not-found' };
            return { ok: false, reason: 'operation-conflict' };
          }
          if (keyedMessage) return { ok: false, reason: 'operation-conflict' };
          const path = workspaceDocumentPath(tx, command.documentId, options.workspaceId);
          if (path === undefined) return { ok: false, reason: 'document-not-found' };
          const parts = acceptMentions(
            tx,
            command.body,
            command.visibility,
            options.workspaceId,
            members.mentionable,
            mentionScope,
          );
          if (parts === null) return { ok: false, reason: 'mention-invalid' };
          options.db.capacity.assertGrowthAllowed('comment');
          const created = {
            threadId: target.threadId,
            docId: command.documentId,
            path,
            target: command.target,
            visibility: command.visibility,
            createdBy: actor,
            status: 'open' as const,
            createdAt: now,
            updatedAt: now,
          };
          insertThread(tx, created, now);
          thread = { ...created, storedCredit: storedThreadCredit(tx, created.threadId) };
          insertMessage(tx, {
            messageId,
            threadId: thread.threadId,
            author: actor,
            body: command.body,
            originalBodyHash: hashCommentBody(command.body),
            at: now,
          });
        } else {
          const found = readScopedThread(tx, target.threadId, options.workspaceId);
          if (!found) return { ok: false, reason: 'thread-not-found' };
          thread = found;
          if (operation.kind === 'reply') {
            const previous = readOperationMessage(tx, operation.operationId);
            if (previous) {
              if (
                previous.threadId !== thread.threadId ||
                previous.createdBy !== actor ||
                isResourceIdOfUuid('commentThread', thread.threadId, operation.operationId) ||
                !matchesOriginalBody(previous, operation.payload.body)
              )
                return { ok: false, reason: 'operation-conflict' };
              const replayed = committed(
                tx,
                'replayed',
                withMessages(tx, thread, members),
                previous.messageId,
              );
              const kept = tx.query(
                `SELECT ${MESSAGE_COLUMNS} FROM comment_messages m WHERE m.message_id = ? AND m.deleted_at IS NOT NULL`,
                [previous.messageId],
              ).rows[0];
              return kept === undefined
                ? replayed
                : {
                    ...replayed,
                    replayedMessage: decodeMessage(
                      tx,
                      kept,
                      options.workspaceId,
                      members,
                      mentionScope,
                    ),
                  };
            }
          }
          const original =
            operation.kind === 'edit'
              ? tx.query<{ body: string; updatedAt: number }>(
                  `SELECT body, COALESCE(updated_at, created_at) AS updatedAt FROM comment_messages WHERE message_id = ? AND thread_id = ? AND created_by = ? AND deleted_at IS NULL`,
                  [messageId, thread.threadId, actor],
                ).rows[0]
              : undefined;
          const parts = acceptMentions(
            tx,
            operation.payload.body,
            thread.visibility,
            options.workspaceId,
            members.mentionable,
            mentionScope,
            original?.body,
          );
          if (parts === null) return { ok: false, reason: 'mention-invalid' };
          if (operation.kind === 'reply') {
            options.db.capacity.assertGrowthAllowed('comment');
            insertMessage(tx, {
              messageId,
              threadId: thread.threadId,
              author: actor,
              body: operation.payload.body,
              originalBodyHash: hashCommentBody(operation.payload.body),
              at: now,
            });
            thread = touchThread(tx, thread, now);
          } else {
            if (!original) return { ok: false, reason: 'message-not-found' };
            if (original.body === operation.payload.body)
              return { state: 'replayed', thread: withMessages(tx, thread, members) };
            if (
              new TextEncoder().encode(operation.payload.body).byteLength >
              new TextEncoder().encode(original.body).byteLength
            )
              options.db.capacity.assertGrowthAllowed('comment');
            const editedAt = Math.max(now, original.updatedAt + 1);
            const updated = tx.query(
              `UPDATE comment_messages SET body = ?, updated_at = ?, ${PRESERVE_ORIGINAL_BODY_HASH}
               WHERE message_id = ? AND thread_id = ? AND created_by = ? AND deleted_at IS NULL`,
              [
                operation.payload.body,
                editedAt,
                hashCommentBody(original.body),
                messageId,
                thread.threadId,
                actor,
              ],
            );
            if (updated.rowCount !== 1) return { ok: false, reason: 'message-not-found' };
            thread = touchThread(tx, thread, editedAt);
          }
        }
        const applied = withMessages(tx, thread, members);
        return operation.kind === 'edit'
          ? { state: 'applied', thread: applied }
          : committed(tx, 'applied', applied, messageId);
      }, loadMembers);
    },
  };
}
