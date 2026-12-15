import { describe, expect, it } from 'vitest';
import { createPublicApiClient, type PublicApiClient } from '../public-api/client.ts';

const BRAIN_ID = 'brn_01m7p56r9wf3jtg6dpvx1etd70';
const DOCUMENT_ID = 'doc_01m7p56r9wf3jtg6dpvx1etd73';
const THREAD_ID = 'thr_01m7p56r9wf3jtg6dpvx1etd76';
const MESSAGE_ID = 'cmt_01m7p56r9wf3jtg6dpvx1etd77';
const AUTHOR = { userId: 'usr_01m7p56r9wf3jtg6dpvx1etd75', name: 'Ada', image: null, email: '' };

type Answer = Record<string, unknown>;

function answering(body: unknown): PublicApiClient {
  return createPublicApiClient({
    connection: { connectionType: 'cli' },
    validation: 'full',
    origin: 'https://cloud.test',
    fetch: async () => Response.json(body),
  });
}

const message = {
  id: MESSAGE_ID,
  brainId: BRAIN_ID,
  documentId: DOCUMENT_ID,
  threadId: THREAD_ID,
  createdBy: AUTHOR,
  actor: null,
  body: 'Should this paragraph name the workspace?',
  resolvedDocuments: [],
  resolvedMentions: [],
  createdAt: '1970-01-01T00:00:00.001Z',
  updatedAt: '1970-01-01T00:00:00.001Z',
};

const thread = {
  id: THREAD_ID,
  brainId: BRAIN_ID,
  documentId: DOCUMENT_ID,
  path: 'notes.md',
  passage: null,
  target: { kind: 'document' },
  visibility: 'shared',
  createdBy: AUTHOR,
  actor: null,
  status: 'open',
  createdAt: '1970-01-01T00:00:00.001Z',
  updatedAt: '1970-01-01T00:00:00.001Z',
  messages: [message],
};

function namedThread(record: Answer & { readonly messages: readonly Answer[] }): Answer {
  return {
    ...record,
    threadId: record.id,
    messages: record.messages.map((each) => ({ ...each, messageId: each.id })),
  };
}

function onlyNamedThread(record: Answer & { readonly messages: readonly Answer[] }): Answer {
  const { id, ...rest } = record;
  return {
    ...rest,
    threadId: id,
    messages: record.messages.map(({ id: messageId, ...each }) => ({ ...each, messageId })),
  };
}

const records: readonly {
  readonly name: string;
  readonly ownField: 'threadId' | 'messageId';
  readonly read: (api: PublicApiClient) => Promise<unknown>;
  readonly answer: (record: Answer) => unknown;
  readonly record: Answer;
  readonly named: (record: typeof thread) => Answer;
  readonly onlyNamed: (record: typeof thread) => Answer;
}[] = [
  {
    name: 'a listed comment thread',
    ownField: 'threadId',
    read: (api) => api.brains.comments.list({ brainId: BRAIN_ID }).then((page) => page.items[0]),
    answer: (record) => ({ items: [record], nextCursor: null }),
    record: thread,
    named: namedThread,
    onlyNamed: onlyNamedThread,
  },
  {
    name: 'a comment thread read by its id',
    ownField: 'threadId',
    read: (api) => api.brains.comments.get({ brainId: BRAIN_ID, threadId: THREAD_ID }),
    answer: (record) => record,
    record: thread,
    named: namedThread,
    onlyNamed: onlyNamedThread,
  },
  {
    name: 'a changed comment thread',
    ownField: 'threadId',
    read: (api) =>
      api.brains.comments.update({ brainId: BRAIN_ID, threadId: THREAD_ID, status: 'open' }),
    answer: (record) => record,
    record: thread,
    named: namedThread,
    onlyNamed: onlyNamedThread,
  },
  {
    name: 'a comment message',
    ownField: 'messageId',
    read: (api) =>
      api.brains.comments.messages.get({
        brainId: BRAIN_ID,
        threadId: THREAD_ID,
        messageId: MESSAGE_ID,
      }),
    answer: (record) => record,
    record: message,
    named: () => ({ ...message, messageId: MESSAGE_ID }),
    onlyNamed: () => {
      const { id, ...rest } = message;
      return { ...rest, messageId: id };
    },
  },
];

describe('a comment record read by its `id`', () => {
  it.each(records)('reads $name from a reply that leaves out `$ownField`', async (each) => {
    const answered = await each.read(answering(each.answer(each.record)));
    expect(answered).toEqual(each.record);
    expect(answered).not.toHaveProperty(each.ownField);
  });

  it.each(records)(
    'reads $name from a server that still sends `$ownField` beside `id`, without it',
    async (each) => {
      const answered = await each.read(answering(each.answer(each.named(thread))));
      expect(answered).toEqual(each.record);
      expect(answered).not.toHaveProperty(each.ownField);
    },
  );

  it.each(records)(
    'fills `id` on $name from a local server that sends only `$ownField`',
    async (each) => {
      const answered = await each.read(answering(each.answer(each.onlyNamed(thread))));
      expect(answered).toEqual(each.record);
      expect(answered).not.toHaveProperty(each.ownField);
    },
  );
});
