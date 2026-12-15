import {
  CLIENT_CONNECTION_TYPES,
  SERVER_CONNECTION_TYPES,
} from '@inkeep/openknowledge-core/client-version';
import {
  CommentTargetSchema,
  CommentThreadStatusSchema,
  CommentVisibilitySchema,
  type CommentWriter,
} from '@inkeep/openknowledge-core/comments-api';
import type { StoredCredit } from '@inkeep/openknowledge-core/utils/identity';
import { createInsertSchema, createSelectSchema } from 'drizzle-zod';
import { z } from 'zod';
import { commentMessages, commentThreads } from './schema.ts';

const epochMs = z.number().int().nonnegative();
const identifier = z.string().min(1);

const threadValueSchemas = {
  threadId: identifier,
  docId: identifier,
  target: CommentTargetSchema,
  visibility: CommentVisibilitySchema,
  createdBy: identifier,
  status: CommentThreadStatusSchema,
  createdAt: epochMs,
  updatedAt: epochMs,
};

const messageValueSchemas = {
  messageId: identifier,
  threadId: identifier,
  createdBy: identifier,
  body: z.string().min(1),
  createdAt: epochMs,
  updatedAt: epochMs,
};

const unreadColumns = {
  deletedAt: true,
  deletedBy: true,
  principalId: true,
  actorClientId: true,
  actorConnectionType: true,
  actorSessionId: true,
  actorSessionName: true,
} as const;

export const CommentThreadSelectSchema = createSelectSchema(
  commentThreads,
  threadValueSchemas,
).omit(unreadColumns);
const CommentThreadListSelectSchema = CommentThreadSelectSchema.extend({
  path: identifier,
});
export const CommentThreadInsertSchema = createInsertSchema(commentThreads, threadValueSchemas);
export const CommentMessageSelectSchema = createSelectSchema(
  commentMessages,
  messageValueSchemas,
).omit({ ...unreadColumns, originalBodyHash: true });
export const CommentMessageInsertSchema = createInsertSchema(commentMessages, messageValueSchemas);
export function parseCommentThreadRow(value: unknown) {
  return CommentThreadSelectSchema.safeParse(parseStoredTarget(value));
}

export function parseCommentThreadListRow(value: unknown) {
  return CommentThreadListSelectSchema.safeParse(parseStoredTarget(value));
}

export function parseCommentMessageRow(value: unknown) {
  return CommentMessageSelectSchema.safeParse(value);
}

const CommentWriterRowSchema = z.object({
  principalId: identifier.nullable(),
  actorClientId: z.string().nullable(),
  actorConnectionType: z
    .enum([...CLIENT_CONNECTION_TYPES, ...SERVER_CONNECTION_TYPES])
    .or(z.literal('hosted_mcp').transform(() => 'cloud_mcp' as const))
    .nullable()
    .catch(null),
  actorSessionId: z.string().nullable(),
  actorSessionName: z.string().nullable(),
});

export function commentWriterOf(value: unknown): CommentWriter | undefined {
  const parsed = CommentWriterRowSchema.safeParse(value);
  if (!parsed.success || parsed.data.principalId === null) return undefined;
  return {
    principalId: parsed.data.principalId,
    clientId: parsed.data.actorClientId,
    connectionType: parsed.data.actorConnectionType,
    sessionId: parsed.data.actorSessionId,
    sessionName: parsed.data.actorSessionName,
  };
}

const CommentCreatorRowSchema = z.looseObject({ createdBy: identifier });

export function storedCommentCreditOf(value: unknown): StoredCredit | undefined {
  const creator = CommentCreatorRowSchema.safeParse(value);
  if (!creator.success) return undefined;
  const writer = commentWriterOf(value);
  return {
    kind: 'attributed',
    write:
      writer === undefined
        ? {
            principalId: creator.data.createdBy,
            actorClientId: null,
            actorConnectionType: null,
            actorSessionName: null,
          }
        : {
            principalId: writer.principalId,
            actorClientId: writer.clientId,
            actorConnectionType: writer.connectionType,
            actorSessionName: writer.sessionName,
          },
  };
}

function parseStoredTarget(value: unknown): unknown {
  if (typeof value !== 'object' || value === null || !('target' in value)) return value;
  const target = value.target;
  if (typeof target !== 'string') return value;
  try {
    return { ...value, target: JSON.parse(target) };
  } catch {
    return value;
  }
}
