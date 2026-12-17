import { describe, expect, test } from 'vitest';
import { readingOpenUnions } from '../public-api/response-union.ts';
import {
  CommentMentionCandidatesResponseSchema,
  CommentMessageAnswerSchema,
  CommentMessageRefSchema,
  CommentMessageSchema,
  CommentThreadAnswerSchema,
  CommentThreadListResponseSchema,
  CommentThreadRecordSchema,
  CommentThreadRefSchema,
  CommentThreadSchema,
  CreateCommentThreadRequestSchema,
  commentDocName,
  commentThreadFilledIn,
  commentThreadStatusOf,
  EditCommentMessageRequestSchema,
  ListCommentThreadsRequestSchema,
  mentionCandidatesFilledIn,
  ReplyToCommentThreadRequestSchema,
  UpdateCommentThreadRequestSchema,
} from './v1-contract.ts';

type StandardSchema = { readonly safeParse: (value: unknown) => { readonly success: boolean } };

const BRAIN_ID = 'brn_01m7p56r9wf3jtg6dpvx1etd70';
const DOC_ID = 'doc_01m7p56r9wf3jtg6dpvx1etd73';
const THREAD_ID = 'thread-a';
const AUTHOR_ID = 'principal-ada';
const AUTHOR = { id: AUTHOR_ID, name: 'Ada', image: null, email: '' };

function withIso<T extends Record<string, unknown>>(value: T) {
  return {
    updatedAt: null,
    ...value,
    createdAt: new Date(Number(value.createdAt)).toISOString(),
  };
}

function message(overrides: Record<string, unknown> = {}) {
  return withIso({
    id: 'message-1',
    brainId: BRAIN_ID,
    documentId: DOC_ID,
    threadId: THREAD_ID,
    createdBy: AUTHOR,
    actor: null,
    body: 'Should this paragraph name the cloud workspace?',
    resolvedDocuments: [],
    resolvedMentions: [],
    createdAt: 1_757_000_000_000,
    ...overrides,
  });
}

function thread(overrides: Record<string, unknown> = {}) {
  return withIso({
    id: THREAD_ID,
    brainId: BRAIN_ID,
    documentId: DOC_ID,
    path: 'notes/rollout.md',
    target: { kind: 'text', quote: null, prefix: null, suffix: null },
    visibility: 'shared',
    createdBy: AUTHOR,
    actor: null,
    status: 'open',
    createdAt: 1_757_000_000_000,
    messages: [message()],
    passage: null,
    ...overrides,
  });
}

test('a text target can omit context on input, but replies require all three nullable fields', () => {
  const target = { kind: 'text' };
  const request = { documentId: DOC_ID, visibility: 'shared', body: 'Hello', target };
  expect(CreateCommentThreadRequestSchema.parse(request)).toStrictEqual(request);
  expect(CommentThreadSchema.safeParse(thread({ target })).success).toBe(false);
  expect(CommentThreadSchema.safeParse(thread()).success).toBe(true);
  expect(
    CreateCommentThreadRequestSchema.safeParse({ ...request, target: { ...target, quote: null } })
      .success,
  ).toBe(false);
});

test('older thread replies without a passage keep their saved text context', () => {
  const target = { kind: 'text', quote: 'selected', prefix: '' };
  const old = thread({ target });
  const current = thread({ target: { ...target, suffix: null } });
  expect(CommentThreadSchema.parse(commentThreadFilledIn(old))).toEqual(current);
});

test('older mention lists supply only the known candidate names until a roster is loaded', () => {
  const candidates = [
    {
      userId: AUTHOR_ID,
      displayName: 'Ada',
      email: 'ada@example.com',
      mentionToken: '<@principal-ada>',
    },
  ];
  const old = { candidates };
  const current = {
    candidates,
    people: [{ userId: AUTHOR_ID, displayName: 'Ada', removed: false }],
    peopleComplete: false,
  };
  expect(CommentMentionCandidatesResponseSchema.safeParse(old).success).toBe(false);
  expect(CommentMentionCandidatesResponseSchema.parse(mentionCandidatesFilledIn(old))).toEqual(
    current,
  );
  const known = {
    candidates: [],
    people: [{ userId: AUTHOR_ID, displayName: 'Ada', removed: true }],
  };
  expect(mentionCandidatesFilledIn(known)).toEqual({ ...known, peopleComplete: false });
  const complete = { ...known, peopleComplete: true };
  expect(mentionCandidatesFilledIn(complete)).toEqual(complete);
});

test('an unfamiliar target cannot be stored, submitted or emitted', () => {
  const target = { kind: 'image', x: 1 };
  const record = CommentThreadRecordSchema.strip().parse(thread({ target: { kind: 'text' } }));
  expect(CommentThreadRecordSchema.safeParse({ ...record, target }).success).toBe(false);
  expect(CommentThreadSchema.safeParse(thread({ target })).success).toBe(false);
  expect(
    CreateCommentThreadRequestSchema.safeParse({
      documentId: DOC_ID,
      visibility: 'shared',
      body: 'Hello',
      target,
    }).success,
  ).toBe(false);
});

const OMITTED_THREAD_FIELDS = {
  workspaceId: 'workspace-1',
  quote: 'the cloud workspace',
  prefix: 'before ',
  suffix: ' after',
  start: 12,
  end: 31,
  anchorState: 'attached',
  anchor_state: 'attached',
  stateVersion: 3,
  revision: 3,
  resolvedBy: AUTHOR_ID,
  resolvedAt: 1_757_000_000_000,
  docEpoch: 'epoch-1',
};

const OMITTED_MESSAGE_FIELDS = {
  workspaceId: 'workspace-1',
  start: 12,
  end: 31,
  threadSeq: 2,
  sequence: 2,
  messageVersion: 1,
  editedAt: 1_757_000_000_000,
  deletedAt: 1_757_000_000_000,
  dispatchId: 'dispatch-1',
  externalRunId: 'run-1',
};

describe('comment thread records', () => {
  test('a thread carries its root message', () => {
    expect(CommentThreadSchema.safeParse(thread()).success).toBe(true);
  });

  test('a thread whose document has no current path names it by documentId alone', () => {
    expect(CommentThreadSchema.safeParse(thread({ path: null })).success).toBe(true);
  });

  test('readers preserve a discussion with a future passage but still validate current passages', () => {
    const read = readingOpenUnions(CommentThreadAnswerSchema);
    const passage = { kind: 'region', page: 3 };
    const discussion = thread({ passage });
    expect(read.parse(discussion)).toMatchObject({
      messages: discussion.messages,
      passage: { kind: 'unknown', raw: passage },
    });
    expect(read.safeParse(thread({ passage: { kind: 'current' } })).success).toBe(false);
    expect(CommentThreadSchema.safeParse(discussion).success).toBe(false);
  });

  test('a thread carries the passage it discusses, or null when there is none to read', () => {
    expect(
      CommentThreadSchema.safeParse(
        thread({ passage: { kind: 'current', text: 'the cloud workspace' } }),
      ).success,
    ).toBe(true);
    expect(
      CommentThreadSchema.safeParse(thread({ passage: { kind: 'lost', reason: null } })).success,
    ).toBe(true);
    const { passage: _passage, ...withoutPassage } = thread();
    expect(CommentThreadSchema.safeParse(withoutPassage).success).toBe(false);
  });

  test('an edited message and a changed thread carry when they last changed', () => {
    const edited = thread({
      updatedAt: '2025-09-04T15:33:21.000Z',
      messages: [message({ updatedAt: '2025-09-04T15:33:21.000Z' })],
    });
    expect(CommentThreadSchema.safeParse(edited).success).toBe(true);
    expect(CommentThreadSchema.safeParse(thread({ updatedAt: 1_757_000_000_000 })).success).toBe(
      false,
    );
  });

  test('a thread may target a frontmatter property path', () => {
    expect(
      CommentThreadSchema.safeParse(
        thread({ target: { kind: 'property', key: 'owners', path: [0, 'name'] } }),
      ).success,
    ).toBe(true);
  });

  test('a thread carries replies after the root message', () => {
    const replied = thread({
      messages: [
        message(),
        message({ id: 'message-2', createdAt: 1_757_000_000_500, body: 'Yes, name it.' }),
      ],
    });
    expect(CommentThreadSchema.safeParse(replied).success).toBe(true);
  });

  test('a thread rejects messages served out of creation order', () => {
    const reversed = thread({
      messages: [
        message({ id: 'message-2', createdAt: 1_757_000_000_500 }),
        message({ id: 'message-1', createdAt: 1_757_000_000_000 }),
      ],
    });
    expect(CommentThreadSchema.safeParse(reversed).success).toBe(false);
  });

  test('same-millisecond replies preserve server order', () => {
    const tie = (first: string, second: string) =>
      thread({
        messages: [
          message({ id: first, createdAt: 1_757_000_000_000 }),
          message({ id: second, createdAt: 1_757_000_000_000 }),
        ],
      });
    expect(CommentThreadSchema.safeParse(tie('message-a', 'message-b')).success).toBe(true);
    expect(CommentThreadSchema.safeParse(tie('message-b', 'message-a')).success).toBe(true);
  });

  test('a thread rejects a message belonging to another thread', () => {
    const foreign = thread({ messages: [message({ threadId: 'thread-b' })] });
    expect(CommentThreadSchema.safeParse(foreign).success).toBe(false);
  });

  test.for(Object.entries(OMITTED_THREAD_FIELDS))(
    'a thread rejects the omitted field %s',
    ([field, value]) => {
      expect(CommentThreadSchema.safeParse(thread({ [field]: value })).success).toBe(false);
    },
  );

  test.for(Object.entries(OMITTED_MESSAGE_FIELDS))(
    'a message rejects the omitted field %s',
    ([field, value]) => {
      expect(CommentMessageSchema.safeParse(message({ [field]: value })).success).toBe(false);
    },
  );

  test('a thread read from a newer server keeps a visibility or status this build does not know', () => {
    const newer = thread({ visibility: 'team', status: 'archived' });
    expect(CommentThreadSchema.parse(newer)).toMatchObject({
      visibility: 'team',
      status: 'archived',
    });
  });

  test('a request still refuses a visibility or status this build does not know', () => {
    const create = { documentId: DOC_ID, body: 'Name the workspace here.' };
    expect(
      [
        CreateCommentThreadRequestSchema.safeParse({ ...create, visibility: 'shared' }),
        CreateCommentThreadRequestSchema.safeParse({ ...create, visibility: 'team' }),
        UpdateCommentThreadRequestSchema.safeParse({ status: 'resolved' }),
        UpdateCommentThreadRequestSchema.safeParse({ status: 'archived' }),
        ListCommentThreadsRequestSchema.safeParse({ status: 'resolved' }),
        ListCommentThreadsRequestSchema.safeParse({ status: 'archived' }),
      ].map((result) => result.success),
    ).toEqual([true, false, true, false, true, false]);
  });

  test.for([
    ['open', 'open'],
    ['resolved', 'resolved'],
    ['archived', 'open'],
  ] as const)('a thread whose status is %s reads as %s', ([status, read]) => {
    expect(commentThreadStatusOf({ status })).toBe(read);
  });
});

describe('agent requests on comment threads', () => {
  test('a thread keeps no agent session state, only the messages that ask an agent', () => {
    const asked = thread({
      messages: [
        message({ body: 'Tighten this <@a:codex-acp>' }),
        message({ id: 'message-2', createdAt: 1_757_000_000_500, body: 'Done.' }),
      ],
    });
    expect(CommentThreadSchema.safeParse(asked).success).toBe(true);
    expect(CommentThreadSchema.safeParse(thread({ agentSessions: [] })).success).toBe(false);
  });

  test('a message names agents only through the tokens in its body', () => {
    expect(
      CommentMessageSchema.safeParse(message({ agentMentions: [{ agentId: 'codex-acp' }] }))
        .success,
    ).toBe(false);
    const parsed = CommentMessageSchema.parse(
      message({
        resolvedMentions: [
          { id: 'codex-acp', name: 'Codex', image: null, email: '', agentId: 'codex-acp' },
        ],
      }),
    );
    expect(parsed.resolvedMentions[0]).not.toHaveProperty('agentId');
  });

  test('a person mention is the whole user, so a partial one is refused', () => {
    const user = { id: AUTHOR_ID, name: 'Ada', image: null, email: 'ada@example.com' };
    const mentioned = (person: unknown) =>
      CommentMessageSchema.safeParse(message({ resolvedMentions: [person] })).success;
    const { email: _email, ...withoutEmail } = user;
    expect([
      mentioned(user),
      mentioned(withoutEmail),
      mentioned({ userId: AUTHOR_ID, displayName: 'Ada', known: true, active: true }),
    ]).toEqual([true, false, false]);
  });

  test('a document mention has its current path or null when none matches', () => {
    const mentioned = (path: unknown) =>
      CommentMessageSchema.safeParse(message({ resolvedDocuments: [{ target: 'plan', path }] }))
        .success;
    expect([mentioned('notes/plan.md'), mentioned(null), mentioned(undefined)]).toEqual([
      true,
      true,
      false,
    ]);
  });
});

test('a new thread without a target is a comment on the whole document', () => {
  expect(
    CreateCommentThreadRequestSchema.parse({
      documentId: DOC_ID,
      visibility: 'shared',
      body: 'Hello',
    }).target,
  ).toEqual({ kind: 'document' });
});

test('comment writes reject legacy mention offsets', () => {
  const mentions = [{ userId: AUTHOR_ID, start: 0, end: 5 }];
  expect(
    CreateCommentThreadRequestSchema.safeParse({
      documentId: DOC_ID,
      target: { kind: 'document' },
      visibility: 'shared',
      body: 'Hello',
      mentions,
    }).success,
  ).toBe(false);
  expect(
    ReplyToCommentThreadRequestSchema.safeParse({ threadId: THREAD_ID, body: 'Hello', mentions })
      .success,
  ).toBe(false);
  expect(
    EditCommentMessageRequestSchema.safeParse({
      threadId: THREAD_ID,
      messageId: 'message-1',
      body: 'Hello',
      mentions,
    }).success,
  ).toBe(false);
});

const REQUESTS: Record<string, readonly [StandardSchema, Record<string, unknown>]> = {
  create: [
    CreateCommentThreadRequestSchema,
    {
      documentId: DOC_ID,
      target: { kind: 'text' },
      visibility: 'shared',
      body: 'Name the cloud workspace here.',
    },
  ],
  list: [ListCommentThreadsRequestSchema, { documentId: DOC_ID, status: 'open' }],
  read: [CommentThreadRefSchema, { threadId: THREAD_ID }],
  reply: [ReplyToCommentThreadRequestSchema, { threadId: THREAD_ID, body: 'Agreed.' }],
  'edit-message': [
    EditCommentMessageRequestSchema,
    { threadId: THREAD_ID, messageId: 'message-1', body: 'Agreed, renaming it.' },
  ],
  'delete-message': [CommentMessageRefSchema, { threadId: THREAD_ID, messageId: 'message-1' }],
  resolve: [CommentThreadRefSchema, { threadId: THREAD_ID }],
  reopen: [CommentThreadRefSchema, { threadId: THREAD_ID }],
  'delete-thread': [CommentThreadRefSchema, { threadId: THREAD_ID }],
};

const RESPONSES: Record<string, readonly [StandardSchema, Record<string, unknown>]> = {
  create: [CommentThreadAnswerSchema, thread()],
  list: [CommentThreadListResponseSchema, { threads: [thread()] }],
  read: [CommentThreadAnswerSchema, thread()],
  reply: [CommentMessageAnswerSchema, message()],
  'edit-message': [CommentMessageAnswerSchema, message()],
  'delete-message': [CommentMessageAnswerSchema, message()],
  resolve: [CommentThreadAnswerSchema, thread({ status: 'resolved' })],
  reopen: [CommentThreadAnswerSchema, thread()],
  'delete-thread': [CommentThreadAnswerSchema, thread()],
};

const CALLER_IDENTITY_FIELDS = {
  workspaceId: 'workspace-1',
  createdBy: AUTHOR_ID,
  authorId: AUTHOR_ID,
  principalId: AUTHOR_ID,
};

describe('comment operation payloads', () => {
  test.for(Object.entries(REQUESTS))('the %s request accepts its own fields', ([, entry]) => {
    const [schema, payload] = entry;
    expect(schema.safeParse(payload).success).toBe(true);
  });

  test.for(Object.entries(RESPONSES))('the %s response accepts its own fields', ([, entry]) => {
    const [schema, payload] = entry;
    expect(schema.safeParse(payload).success).toBe(true);
  });

  test.for(Object.entries(REQUESTS))(
    'the %s request rejects caller-supplied workspace and author identity',
    ([, entry]) => {
      const [schema, payload] = entry;
      for (const [field, value] of Object.entries(CALLER_IDENTITY_FIELDS)) {
        expect(schema.safeParse({ ...payload, [field]: value }).success).toBe(false);
      }
    },
  );

  test.for(Object.entries(RESPONSES))(
    'the %s response rejects a workspace identity it must not disclose',
    ([, entry]) => {
      const [schema, payload] = entry;
      expect(schema.safeParse({ ...payload, workspaceId: 'workspace-1' }).success).toBe(false);
    },
  );

  test('a create request cannot choose the thread or message identity', () => {
    const payload = {
      documentId: DOC_ID,
      target: { kind: 'text' },
      visibility: 'shared',
      body: 'Name it.',
    };
    expect(
      CreateCommentThreadRequestSchema.safeParse({ ...payload, threadId: THREAD_ID }).success,
    ).toBe(false);
    expect(
      CreateCommentThreadRequestSchema.safeParse({ ...payload, messageId: 'message-1' }).success,
    ).toBe(false);
  });

  test('a list request can select the whole project', () => {
    expect(ListCommentThreadsRequestSchema.safeParse({}).success).toBe(true);
    expect(ListCommentThreadsRequestSchema.safeParse({ status: 'open' }).success).toBe(true);
  });

  test('a message body must not be empty', () => {
    expect(
      CreateCommentThreadRequestSchema.safeParse({
        documentId: DOC_ID,
        target: { kind: 'text' },
        visibility: 'shared',
        body: '',
      }).success,
    ).toBe(false);
    expect(
      ReplyToCommentThreadRequestSchema.safeParse({ threadId: THREAD_ID, body: '' }).success,
    ).toBe(false);
  });
});

describe('commentDocName', () => {
  test.each(['guides/setup.md', 'notes/draft.mdx', 'config.yaml'])(
    'names the document of a thread on %s by its full path',
    (path) => {
      expect(commentDocName({ path })).toBe(path);
    },
  );

  test('a thread whose document is gone has no document name', () => {
    expect(commentDocName({ path: null })).toBeNull();
  });
});
