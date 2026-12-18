import * as z from 'zod';
import { isPublicApiAnswerObject } from '../public-api/answer.ts';
import { ListTotalCountSchema } from '../public-api/list-count.ts';
import { readingOwnIdFrom } from '../public-api/own-id.ts';
import { responseEnum } from '../public-api/response-enum.ts';
import { closedResponseUnion, responseUnion } from '../public-api/response-union.ts';
import {
  ActorSchema,
  NextCursorSchema,
  UserSchema,
  type WriterCredit,
} from '../public-api/schemas.ts';
import { nullableEmailSchema } from '../public-api/string-formats.ts';
import { epochMillisToIso, timestampSchema } from '../public-api/timestamps.ts';
import { ResourceIdSchemas } from '../resource-ids.ts';
import { parentBrainId } from '../schemas/api/file-item-fields.ts';
import { AGENT_MENTION_ID_PATTERN } from './agent-mention-id.ts';

export const COMMENT_VISIBILITIES = ['shared', 'private'] as const;
export const COMMENT_THREAD_STATUSES = ['open', 'resolved'] as const;
export const COMMENT_BODY_MAX_LENGTH = 10_000;
export const GUEST_COMMENT_SAVE_DESCRIPTION =
  'A Guest without brain access who saves this text replaces it for everyone with the placeholders or `Comment unavailable`.';
export const COMMENT_QUOTE_MAX_LENGTH = 65_536;
export const COMMENT_CONTEXT_MAX_LENGTH = 1_000;
export const COMMENT_PROPERTY_KEY_MAX_LENGTH = 1_000;
export const COMMENT_PROPERTY_PATH_MAX_ITEMS = 32;

export function commentTextLength(text: string): number {
  return z.core.util.codePointLength(text);
}

const VISIBILITY_DESCRIPTION =
  'Anyone with comment access can see shared threads. Only the thread owner can see a private thread.';
const THREAD_STATUS_DESCRIPTION = 'Whether the discussion is still open or has been resolved.';
export const CommentVisibilitySchema = z.enum(COMMENT_VISIBILITIES).meta({
  description: VISIBILITY_DESCRIPTION,
});
export const CommentThreadStatusSchema = z.enum(COMMENT_THREAD_STATUSES).meta({
  description: THREAD_STATUS_DESCRIPTION,
});

export type CommentVisibility = z.infer<typeof CommentVisibilitySchema>;
export type CommentThreadStatus = z.infer<typeof CommentThreadStatusSchema>;

const identifier = z.string().min(1);
function timestamps(created: string, updated: string) {
  return {
    createdAt: timestampSchema(created),
    updatedAt: timestampSchema(updated).nullable().meta({ description: updated }),
  };
}
const BODY_LIMIT = `Limit each message to ${COMMENT_BODY_MAX_LENGTH.toLocaleString('en-US')} characters.`;
const COMMENT_MARKDOWN_DESCRIPTION =
  'Markdown links (HTTP, HTTPS, mailto, tel), bold, italics, strikethrough, code, lists, quotes, emoji and `<br>` line breaks; other markup shows as text. HTML and MDX stay inert. Emoji reactions are unavailable.';
const storedBody = z.string().min(1);
const body = storedBody
  .max(COMMENT_BODY_MAX_LENGTH)
  .meta({ description: `${COMMENT_MARKDOWN_DESCRIPTION} ${BODY_LIMIT}` });
const DOCUMENT_ID_SOURCE = 'The thread’s `documentId` stays the same after a rename.';
export const CommentDocumentIdSchema = ResourceIdSchemas.document.meta({
  description: DOCUMENT_ID_SOURCE,
});

export const CommentThreadIdSchema = identifier;

export const CommentDocPathSchema = z.string().min(1).max(4096).meta({
  description:
    'Brain-relative file path of the document, such as `notes/plan.md`, instead of `documentId`.',
});

const TEXT_TARGET_DESCRIPTION =
  'A thread target that is a passage of the document body, with the text that finds it again.';
const CONTEXT_LIMIT = COMMENT_CONTEXT_MAX_LENGTH.toLocaleString('en-US');
const QUOTE_DESCRIPTION = `Text of the passage when the thread was started, up to ${COMMENT_QUOTE_MAX_LENGTH.toLocaleString('en-US')} characters. Used to find the passage again when its comment mark is gone.`;
const PREFIX_DESCRIPTION = `Text just before \`quote\`, used to tell repeated passages apart, up to ${CONTEXT_LIMIT} characters.`;
const SUFFIX_DESCRIPTION = `Text just after \`quote\`, used to tell repeated passages apart, up to ${CONTEXT_LIMIT} characters.`;

const commentTargets = z.discriminatedUnion('kind', [
  z
    .strictObject({
      kind: z
        .literal('document')
        .meta({ description: '`document`: the thread discusses the whole document.' }),
    })
    .meta({
      id: 'DocumentCommentTarget',
      description: 'A thread target that is the whole document.',
    }),
  z
    .strictObject({
      kind: z
        .literal('text')
        .meta({ description: '`text`: the thread discusses a passage of the document body.' }),
      quote: identifier.optional().meta({ description: QUOTE_DESCRIPTION }),
      prefix: z.string().optional().meta({ description: PREFIX_DESCRIPTION }),
      suffix: z.string().optional().meta({ description: SUFFIX_DESCRIPTION }),
    })
    .meta({ description: TEXT_TARGET_DESCRIPTION }),
  z
    .strictObject({
      kind: z
        .literal('property')
        .meta({ description: '`property`: the thread discusses a frontmatter property.' }),
      key: identifier.meta({ description: 'Name of the frontmatter property.' }),
      path: z.array(z.union([identifier, z.number().int().nonnegative()])).meta({
        description:
          'Path to the target within the property. List object keys and array indexes from outermost to innermost. An empty list selects the whole value.',
      }),
    })
    .meta({
      id: 'PropertyCommentTarget',
      description: 'A thread target that is a frontmatter property, or a place inside its value.',
    }),
]);

const TARGET_DESCRIPTION =
  'A document, text passage or frontmatter property that a thread discusses.';

export const CommentTargetSchema = closedResponseUnion(commentTargets, {
  description: TARGET_DESCRIPTION,
});

const [documentTarget, textTarget, propertyTarget] = commentTargets.options;
const propertyKeyInput = identifier.max(COMMENT_PROPERTY_KEY_MAX_LENGTH);
const PROPERTY_KEY_LIMIT = COMMENT_PROPERTY_KEY_MAX_LENGTH.toLocaleString('en-US');

const CommentTargetInputSchema = z
  .discriminatedUnion('kind', [
    documentTarget,
    textTarget
      .extend({
        quote: identifier
          .max(COMMENT_QUOTE_MAX_LENGTH)
          .optional()
          .meta({ description: QUOTE_DESCRIPTION }),
        prefix: z
          .string()
          .max(COMMENT_CONTEXT_MAX_LENGTH)
          .optional()
          .meta({ description: PREFIX_DESCRIPTION }),
        suffix: z
          .string()
          .max(COMMENT_CONTEXT_MAX_LENGTH)
          .optional()
          .meta({ description: SUFFIX_DESCRIPTION }),
      })
      .meta({ id: 'TextCommentTargetInput', description: TEXT_TARGET_DESCRIPTION }),
    propertyTarget
      .extend({
        key: propertyKeyInput.meta({
          description: `Name of the frontmatter property, up to ${PROPERTY_KEY_LIMIT} characters.`,
        }),
        path: z
          .array(z.union([propertyKeyInput, z.number().int().nonnegative()]))
          .max(COMMENT_PROPERTY_PATH_MAX_ITEMS)
          .meta({
            description: `Path to the target within the property: up to ${COMMENT_PROPERTY_PATH_MAX_ITEMS} object keys and array indexes, outermost first, each key up to ${PROPERTY_KEY_LIMIT} characters. An empty list selects the whole value.`,
          }),
      })
      .meta({
        id: 'PropertyCommentTargetInput',
        description: 'A thread target that is a frontmatter property, or a place inside its value.',
      }),
  ])
  .meta({ id: 'CommentTarget', description: TARGET_DESCRIPTION });

export type CommentTarget = z.infer<typeof CommentTargetSchema>;

export const ServedCommentThreadPassageSchema = z.discriminatedUnion('kind', [
  z
    .strictObject({
      kind: z
        .literal('current')
        .meta({ description: 'The passage still appears in the saved document.' }),
      text: z.string().meta({
        description:
          'The passage as it reads now in the saved document. A thread that covers separate pieces, such as several table cells, returns every piece in document order, separated by line breaks.',
      }),
    })
    .meta({
      id: 'CurrentCommentThreadPassage',
      description: 'Current text of the passage in the saved document.',
    }),
  z
    .strictObject({
      kind: z
        .literal('lost')
        .meta({ description: '`lost` means a single passage could not be located.' }),
      reason: z.literal('ambiguous').nullable().meta({
        description:
          '`ambiguous` when several occurrences match equally well, `null` when the passage is lost for another reason.',
      }),
    })
    .meta({
      id: 'LostCommentThreadPassage',
      description: "A text thread's passage that a single location could not be found for.",
    }),
]);

export type ServedCommentThreadPassage = z.infer<typeof ServedCommentThreadPassageSchema>;

export const CommentThreadPassageSchema = responseUnion(ServedCommentThreadPassageSchema, {
  id: 'CommentThreadPassage',
  description:
    'Highlight only a `current` passage. A `lost` passage has no single match. Equally likely matches return `reason: ambiguous`.',
});

export type CommentThreadPassage = z.infer<typeof CommentThreadPassageSchema>;

export const CommentAgentIdSchema = z.string().regex(AGENT_MENTION_ID_PATTERN).meta({
  description: 'ID of an in-app agent as used in `<@a:ID>` mentions.',
});

const mentionStart = z
  .number()
  .int()
  .nonnegative()
  .meta({ description: 'Offset of the mention token in the body.' });
const mentionEnd = z
  .number()
  .int()
  .positive()
  .meta({ description: 'Offset just after the mention token in the body.' });
const PersonCommentMentionSchema = z.strictObject({
  userId: identifier.meta({ description: 'Global user ID of the mentioned person.' }),
  start: mentionStart,
  end: mentionEnd,
});
export const CommentMentionSchema = z.union([
  PersonCommentMentionSchema,
  z.strictObject({
    kind: z.literal('agent'),
    agentId: CommentAgentIdSchema,
    start: mentionStart,
    end: mentionEnd,
  }),
  z.strictObject({
    kind: z.literal('file'),
    target: identifier.meta({
      description:
        'Path of the mentioned document relative to the brain, including its extension, such as `notes/spec.mdx`.',
    }),
    alias: z.string().nullable().optional().meta({ description: 'Text shown for the link.' }),
    anchor: z
      .string()
      .nullable()
      .optional()
      .meta({ description: 'Heading anchor inside the document.' }),
    start: mentionStart,
    end: mentionEnd,
  }),
]);
export type CommentMention = z.infer<typeof CommentMentionSchema>;

export const CommentMentionCandidateSchema = z.strictObject({
  userId: identifier.meta({ description: 'Identifier of a person who can be mentioned.' }),
  displayName: identifier.meta({ description: 'Name shown in the mention picker.' }),
  email: nullableEmailSchema('Email when available to this member.'),
});
export type CommentMentionCandidate = z.infer<typeof CommentMentionCandidateSchema>;

export const CommentMentionPersonSchema = z.strictObject({
  userId: identifier.meta({ description: 'User ID in the mention.' }),
  displayName: identifier.meta({
    description: 'Last known display name for this mention.',
  }),
  removed: z.boolean().meta({
    description:
      'Whether the person left the workspace, was removed or deactivated their account. The app shows all three as deactivated. Current members return `false` even if they lack brain access.',
  }),
});
export type CommentMentionPerson = z.infer<typeof CommentMentionPersonSchema>;

export type CommentAgentId = z.infer<typeof CommentAgentIdSchema>;

const commentParents = {
  brainId: parentBrainId('discussion'),
  documentId: ResourceIdSchemas.document.meta({
    description: 'Document ID. Moving or renaming the document preserves this ID.',
  }),
};

export const CommentMessageSchema = z
  .strictObject({
    id: identifier.meta({
      description: 'Unique ID of this comment message.',
    }),
    ...commentParents,
    threadId: identifier.meta({ description: 'ID of the comment thread containing this message.' }),
    createdBy: UserSchema.nullable().meta({
      description:
        'The message owner, also when an agent wrote for them; `null` when no person is recorded. `image` is always `null`, missing names and emails are empty, and only readers with brain access see members’ emails.',
    }),
    actor: ActorSchema.nullable().meta({
      description:
        'Agent that wrote the message for `createdBy`, or `null` for a direct post; the name defaults to `Agent`. Hosted MCP, `local_mcp`, `desktop_acp_cli` and `desktop_acp_mcp` writes count as agents, and others with `openknowledge-session-name`, except `browser` and `folder_sync`.',
    }),
    body: storedBody.meta({
      description: `Guests without brain access see escaped text with placeholder mentions. ${GUEST_COMMENT_SAVE_DESCRIPTION} Only the owner can edit; \`createdBy: null\` messages cannot be edited.`,
    }),
    resolvedDocuments: z
      .array(
        z
          .strictObject({
            target: identifier.meta({
              description:
                'Document reference as written in `body`. A Markdown link gives the path it names, such as `notes/spec.mdx`. A wiki link gives its link text, such as `notes/spec`.',
            }),
            path: z.string().nullable().meta({
              description:
                'Path relative to the brain, including the extension. Returns `null` if no document matches.',
            }),
          })
          .meta({
            id: 'CommentResolvedDocument',
            description: 'A document mentioned in a comment and the path it resolves to.',
          }),
      )
      .meta({
        description:
          'One entry per distinct document mention; empty for Guests without brain access or unparsable mentions. To show a mention as text, use its alias, then `path`, then `target`.',
      }),
    resolvedMentions: z.array(UserSchema).meta({
      description:
        'One entry per person mentioned; empty for Guests without brain access. Show `Unknown user` for an empty `name`. `image` is always `null`; email is empty for agents, people without access, and on Cloud until the member list loads.',
    }),
    ...timestamps(
      'When the message was posted.',
      'When the message was last edited, or `null` if unedited.',
    ),
  })
  .meta({ id: 'CommentMessage', description: 'One attributed message in a comment thread.' });

export type CommentMessage = z.infer<typeof CommentMessageSchema>;

export type ServedCommentMessage = z.input<typeof CommentMessageSchema>;

function isChronologicallyOrdered(earlier: CommentMessage, later: CommentMessage): boolean {
  return Date.parse(earlier.createdAt) <= Date.parse(later.createdAt);
}

function isServerOrdered(messages: readonly CommentMessage[]): boolean {
  let previous: CommentMessage | undefined;
  for (const message of messages) {
    if (previous !== undefined && !isChronologicallyOrdered(previous, message)) return false;
    previous = message;
  }
  return true;
}

export const CommentThreadRecordSchema = z.strictObject({
  id: identifier.meta({
    description: 'Unique ID of this comment thread.',
  }),
  ...commentParents,
  path: z.string().nullable().meta({
    description:
      'Current path relative to the brain, including the extension, or `null` if unavailable.',
  }),
  target: CommentTargetSchema,
  visibility: CommentVisibilitySchema,
  createdBy: UserSchema.nullable().meta({
    description:
      'The person credited with starting the thread, directly or through an agent; `null` when unknown. An imported private thread can have another owner. `image` is always `null`, and only readers with brain access see emails.',
  }),
  actor: ActorSchema.nullable().meta({
    description:
      'Agent that started the thread, or `null` if the person started it directly. Missing names default to `Agent`.',
  }),
  status: CommentThreadStatusSchema,
  ...timestamps(
    'When the thread was started.',
    'Last reply, edit, message deletion, resolution or reopening. Returns `null` until the first change.',
  ),
});

export type CommentThreadRecord = z.infer<typeof CommentThreadRecordSchema>;

export const CommentMessageAnswerSchema = readingOwnIdFrom('messageId', CommentMessageSchema);

const threadTargets = z.discriminatedUnion('kind', [
  documentTarget,
  textTarget
    .extend({
      quote: identifier.nullable().meta({
        description: 'Text selected when the thread started, or `null` if none was saved.',
      }),
      prefix: z.string().nullable().meta({
        description: 'Text just before the quote, or `null` if none was saved.',
      }),
      suffix: z.string().nullable().meta({
        description: 'Text just after the quote, or `null` if none was saved.',
      }),
    })
    .meta({
      id: 'TextCommentTarget',
      description: 'A passage of the document body and the context saved to locate it again.',
    }),
  propertyTarget,
]);

export const CommentThreadSchema = CommentThreadRecordSchema.extend({
  target: responseUnion(threadTargets, {
    id: 'CommentThreadTarget',
    description:
      'What the thread discusses. For an unfamiliar target, show the discussion without locating it on the page.',
  }),
  visibility: responseEnum(COMMENT_VISIBILITIES, { description: VISIBILITY_DESCRIPTION }),
  status: responseEnum(COMMENT_THREAD_STATUSES, { description: THREAD_STATUS_DESCRIPTION }),
  messages: z.array(CommentMessageAnswerSchema).meta({
    description:
      'Messages in chronological order. Keep the returned order for messages with the same `createdAt`.',
  }),
  passage: CommentThreadPassageSchema.nullable().meta({
    description:
      'Current passage for a text comment. Returns `lost` if no single passage matches and `reason: ambiguous` for ties. Returns `null` for document or property comments and unreadable documents.',
  }),
})
  .superRefine((thread, context) => {
    if (thread.messages.some((message) => message.threadId !== thread.id)) {
      context.addIssue({
        code: 'custom',
        message: 'Every message must belong to its thread.',
        path: ['messages'],
      });
    }
    if (!isServerOrdered(thread.messages)) {
      context.addIssue({
        code: 'custom',
        message: 'Messages must be ordered by createdAt.',
        path: ['messages'],
      });
    }
  })
  .meta({
    id: 'CommentThread',
    description: 'A visible discussion, its ordered messages and the passage it discusses.',
  });

export type CommentThread = z.infer<typeof CommentThreadSchema>;
export type ServedCommentThread = z.input<typeof CommentThreadSchema>;

export type StoredCommentMessage = Omit<
  ServedCommentMessage,
  'brainId' | 'documentId' | 'createdBy' | 'actor'
> & {
  readonly createdBy: string;
  readonly credit: WriterCredit;
};

export type StoredCommentThread = Omit<
  ServedCommentThread,
  'brainId' | 'passage' | 'createdBy' | 'actor' | 'messages' | 'target'
> & {
  readonly target: CommentTarget;
  readonly createdBy: string;
  readonly credit: WriterCredit;
  readonly messages: StoredCommentMessage[];
};

export function presentCommentMessage(
  { createdBy: _storedId, credit, ...message }: StoredCommentMessage,
  brainId: string,
  documentId: string,
): ServedCommentMessage {
  return { ...message, brainId, documentId, createdBy: credit.createdBy, actor: credit.actor };
}

export function presentCommentTarget(target: CommentTarget): ServedCommentThread['target'] {
  if (target.kind !== 'text') return target;
  return {
    kind: 'text',
    quote: target.quote ?? null,
    prefix: target.prefix ?? null,
    suffix: target.suffix ?? null,
  };
}

export function presentCommentThread(
  { createdBy: _storedId, credit, messages, ...thread }: StoredCommentThread,
  brainId: string,
): Omit<ServedCommentThread, 'passage'> {
  return {
    ...thread,
    target: presentCommentTarget(thread.target),
    brainId,
    createdBy: credit.createdBy,
    actor: credit.actor,
    messages: messages.map((message) => presentCommentMessage(message, brainId, thread.documentId)),
  };
}

export function commentPath({ path }: { readonly path: string | null }): string | null {
  return path;
}

export function commentThreadStatusOf(thread: Pick<CommentThread, 'status'>): CommentThreadStatus {
  return thread.status === 'resolved' ? 'resolved' : 'open';
}

export const CommentThreadAnswerSchema = readingOwnIdFrom('threadId', CommentThreadSchema);

const threadId = identifier.meta({
  description: 'Unique ID of the comment thread (from `id` on a thread).',
});

export const CommentThreadRefSchema = z.strictObject({ threadId });
const messageId = identifier.meta({
  description: 'Message ID from the thread’s `messages` list.',
});

export const CommentMessageRefSchema = z.strictObject({
  threadId,
  messageId,
});

export const CreateCommentThreadRequestSchema = z
  .strictObject({
    documentId: CommentDocumentIdSchema,
    target: CommentTargetInputSchema.default({ kind: 'document' }).meta({
      description: 'Where to attach the comment. Defaults to the whole document.',
    }),
    visibility: CommentVisibilitySchema,
    body: body.meta({
      description: `The initial message. ${COMMENT_MARKDOWN_DESCRIPTION} ${BODY_LIMIT}`,
    }),
  })
  .meta({ id: 'CreateCommentThread', description: 'Create a discussion on a brain document.' });

export const ListCommentThreadsRequestSchema = z
  .strictObject({
    documentId: ResourceIdSchemas.document
      .optional()
      .meta({ description: `Limit results to one document. ${DOCUMENT_ID_SOURCE}` }),
    status: CommentThreadStatusSchema.optional().meta({
      description: 'Filter threads by status: `open` or `resolved`.',
    }),
  })
  .meta({ description: 'Filters applied before comment pagination.' });

export const ReplyToCommentThreadRequestSchema = z.strictObject({
  threadId,
  body,
});

export const EditCommentMessageRequestSchema = z.strictObject({
  threadId,
  messageId,
  body,
});

export const CommentMessageInputSchema = z.strictObject({
  body,
});
export const CommentReplyInputSchema = z.strictObject({
  body,
});
export const UpdateCommentThreadRequestSchema = z.strictObject({
  status: CommentThreadStatusSchema,
});

export const CommentThreadCountsSchema = z.strictObject({
  docId: identifier.meta({ description: 'Identifier of the counted document.' }),
  open: z
    .number()
    .int()
    .nonnegative()
    .meta({ description: 'Number of open threads on the document that you can see.' }),
  resolved: z
    .number()
    .int()
    .nonnegative()
    .meta({ description: 'Number of resolved threads on the document that you can see.' }),
});

export const CommentThreadListResponseSchema = z
  .strictObject({
    threads: z.array(CommentThreadAnswerSchema),
  })
  .meta({ id: 'CommentThreadList', description: 'Visible threads in legacy unpaged responses.' });
export const CommentMentionCandidatesResponseSchema = z
  .strictObject({
    items: z
      .array(
        CommentMentionCandidateSchema.extend({
          mentionToken: z.string().meta({
            description:
              'Include this token unchanged in the comment to mention the person, for example `<@usr_7km2xp9qa4ls>`.',
          }),
        }),
      )
      .meta({
        description: 'People you can mention in a shared thread, ordered by display name.',
      }),
    nextCursor: NextCursorSchema,
    totalCount: ListTotalCountSchema,
    people: z.array(CommentMentionPersonSchema).meta({
      description:
        'Names for this page of mentions. The first page also includes known current and former members you cannot mention. Collect `people` from every page.',
    }),
    peopleComplete: z.boolean().meta({
      description:
        'Whether the workspace member lists loaded in full for the directory. Follow `nextCursor` until it is null even when this is true. The directory omits unnamed members and people with only a document share.',
    }),
  })
  .meta({
    id: 'CommentMentionCandidates',
    description:
      'One page of people eligible for shared mentions. A person who changes their display name can appear again on a later page. In both `items` and `people`, keep the last entry for each `userId`.',
  });

export const CommentMentionDirectorySchema = CommentMentionCandidatesResponseSchema.pick({
  people: true,
  peopleComplete: true,
}).extend({ candidates: CommentMentionCandidatesResponseSchema.shape.items });

export function peopleFromCandidates(
  candidates: readonly CommentMentionCandidate[],
): CommentMentionPerson[] {
  return candidates.map(({ userId, displayName }) => ({ userId, displayName, removed: false }));
}

const earlierCandidates = z.array(CommentMentionCandidateSchema.strip());

export function mentionCandidatesFilledIn(answer: unknown): unknown {
  if (!isPublicApiAnswerObject(answer)) return answer;
  if ('people' in answer) return { peopleComplete: false, ...answer };
  const candidates = earlierCandidates.safeParse(answer.candidates);
  if (!candidates.success) return answer;
  return { ...answer, people: peopleFromCandidates(candidates.data), peopleComplete: false };
}

export type CommentThreadRef = z.infer<typeof CommentThreadRefSchema>;
export type CommentMessageRef = z.infer<typeof CommentMessageRefSchema>;
export type CreateCommentThreadRequest = z.infer<typeof CreateCommentThreadRequestSchema>;
export type ListCommentThreadsRequest = z.infer<typeof ListCommentThreadsRequestSchema>;
export type ReplyToCommentThreadRequest = z.infer<typeof ReplyToCommentThreadRequestSchema>;
export type EditCommentMessageRequest = z.infer<typeof EditCommentMessageRequestSchema>;
export type CommentMessageInput = z.infer<typeof CommentMessageInputSchema>;
export type CommentReplyInput = z.infer<typeof CommentReplyInputSchema>;
export type UpdateCommentThreadRequest = z.infer<typeof UpdateCommentThreadRequestSchema>;
export type CommentThreadCounts = z.infer<typeof CommentThreadCountsSchema>;
export type CommentThreadListResponse = z.infer<typeof CommentThreadListResponseSchema>;

export function commentTimestamps(value: {
  readonly createdAt: number;
  readonly updatedAt: number;
}): { createdAt: string; updatedAt: string | null } {
  return {
    createdAt: epochMillisToIso(value.createdAt),
    updatedAt: value.updatedAt > value.createdAt ? epochMillisToIso(value.updatedAt) : null,
  };
}

export function commentThreadFilledIn(thread: unknown): unknown {
  if (!isPublicApiAnswerObject(thread)) return thread;
  const { target, passage } = thread;
  return {
    ...thread,
    ...(isPublicApiAnswerObject(target) && target.kind === 'text'
      ? { target: { quote: null, prefix: null, suffix: null, ...target } }
      : {}),
    ...(isPublicApiAnswerObject(passage) && passage.kind === 'lost'
      ? { passage: { reason: null, ...passage } }
      : {}),
  };
}

export function commentAnswerFilledIn(answer: unknown): unknown {
  if (!isPublicApiAnswerObject(answer)) return answer;
  if (Array.isArray(answer.items)) {
    return { ...answer, items: answer.items.map(commentThreadFilledIn) };
  }
  if ('thread' in answer) return { ...answer, thread: commentThreadFilledIn(answer.thread) };
  return commentThreadFilledIn(answer);
}
