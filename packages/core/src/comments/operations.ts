import * as z from 'zod';
import type { ConnectionType } from '../client-version.ts';
import { DEPRECATED_FIELD_SUNSET, deprecatedUntil } from '../public-api/deprecation.ts';
import { CommentOperationIdSchema, mintedResourceIdFromUuid } from '../resource-ids.ts';
import {
  CommentMessageInputSchema,
  CommentReplyInputSchema,
  CreateCommentThreadRequestSchema,
  type StoredCommentMessage,
  type StoredCommentThread,
} from './v1-contract.ts';

const operationId = CommentOperationIdSchema.meta({
  description:
    'UUID the client mints once per operation and reuses when it replays the same operation.',
});
const DERIVED_IDS =
  'Once Cloud issues prefixed IDs, they are this UUID written as a `thr_` thread ID and a `cmt_` message ID.';
const clientCreatedAt = z
  .number()
  .int()
  .nonnegative()
  .optional()
  .meta({
    description: 'When the client queued the operation. The server ignores it; omit it.',
    ...deprecatedUntil(DEPRECATED_FIELD_SUNSET),
  });
const threadId = z
  .string()
  .min(1)
  .meta({ description: 'Thread ID that listing or creating comment threads returns.' });

export const CommentOperationSchema = z
  .discriminatedUnion('kind', [
    z.strictObject({
      kind: z.literal('create').meta({ description: '`create`: start a thread.' }),
      operationId: operationId.meta({
        description: `Client-generated UUID, used as the thread ID and as the first message ID. ${DERIVED_IDS}`,
      }),
      clientCreatedAt,
      payload: CreateCommentThreadRequestSchema,
    }),
    z.strictObject({
      kind: z.literal('reply').meta({ description: '`reply`: add a message to a thread.' }),
      operationId: operationId.meta({
        description: `Client-generated UUID, used as the ID of the new message. ${DERIVED_IDS}`,
      }),
      clientCreatedAt,
      threadId: threadId.meta({ description: 'Thread to reply in.' }),
      payload: CommentReplyInputSchema.meta({ description: 'The reply.' }),
    }),
    z.strictObject({
      kind: z.literal('edit').meta({ description: "`edit`: replace a message's body." }),
      operationId: operationId.meta({
        description: 'Client-generated UUID identifying this queued edit.',
      }),
      clientCreatedAt,
      threadId: threadId.meta({ description: 'Thread containing the message.' }),
      messageId: z
        .string()
        .min(1)
        .meta({ description: 'Message to edit. You must be its author.' }),
      payload: CommentMessageInputSchema.meta({ description: 'The new message body.' }),
    }),
  ])
  .meta({
    id: 'CommentOperation',
    description:
      'A queued offline comment create, reply or edit. A create makes a thread whose `threadId` and first `messageId` are its `operationId`, and a reply makes a message whose `messageId` is its `operationId`, written as prefixed IDs once Cloud issues them, so reading that thread shows whether the operation applied. The operation ID keeps naming the thread or message it created after a delete: replaying a create after its thread was deleted answers that the thread is gone, and replaying a reply after its message was deleted succeeds without bringing the message back while its thread remains. An edit has no revision and is not deduplicated: a replay applies its body again, over any later edit.',
  });

export type CommentOperation = z.infer<typeof CommentOperationSchema>;

export interface CommentOperationTarget {
  readonly threadId: string;
  readonly messageId: string;
}

export function commentOperationTarget(operation: CommentOperation): CommentOperationTarget {
  switch (operation.kind) {
    case 'create':
      return {
        threadId: mintedResourceIdFromUuid('commentThread', operation.operationId),
        messageId: mintedResourceIdFromUuid('commentMessage', operation.operationId),
      };
    case 'reply':
      return {
        threadId: operation.threadId,
        messageId: mintedResourceIdFromUuid('commentMessage', operation.operationId),
      };
    case 'edit':
      return { threadId: operation.threadId, messageId: operation.messageId };
  }
}
export interface CommentWriter {
  readonly principalId: string;
  readonly clientId: string | null;
  readonly connectionType: ConnectionType | null;
  readonly sessionId: string | null;
  readonly sessionName: string | null;
}

export type CommentOperationResult = {
  readonly state: 'applied' | 'replayed';
  readonly thread: StoredCommentThread;
  readonly replayedMessage?: StoredCommentMessage;
  readonly committedBy?: CommentWriter;
};
