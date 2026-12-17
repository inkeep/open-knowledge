import type { StoredCommentThread } from '@inkeep/openknowledge-core/comments-api';
import type { CommentEvent } from '@inkeep/openknowledge-server/comments-api';
import { setRuntimeLoggerFactory } from '@inkeep/openknowledge-server/storage-runtime';
import { expect, onTestFinished, test, vi } from 'vitest';
import { createAgentReplyAnnouncer } from './agent-reply-announcer.ts';

const PERSON = { id: 'person-1', name: 'Ada', image: null, email: '' };

const thread: StoredCommentThread = {
  id: 'thread-1',
  documentId: 'doc-1',
  path: 'notes/plan.md',
  target: { kind: 'document' },
  visibility: 'shared',
  createdBy: 'person-1',
  credit: { createdBy: PERSON, actor: null },
  status: 'open',
  createdAt: new Date(1).toISOString(),
  updatedAt: new Date(2).toISOString(),
  messages: [
    {
      id: 'opener',
      threadId: 'thread-1',
      createdBy: 'person-1',
      credit: { createdBy: PERSON, actor: null },
      body: 'why?',
      resolvedDocuments: [],
      resolvedMentions: [],
      createdAt: new Date(1).toISOString(),
      updatedAt: null,
    },
    {
      id: 'agent-reply',
      threadId: 'thread-1',
      createdBy: 'agent-1',
      credit: { createdBy: null, actor: { name: 'Helper' } },
      body: 'because',
      resolvedDocuments: [],
      resolvedMentions: [],
      createdAt: new Date(2).toISOString(),
      updatedAt: null,
    },
  ],
};

const replied = (messageId: string): CommentEvent => ({
  action: 'replied',
  thread: {
    threadId: 'thread-1',
    docId: 'doc-1',
    documentPath: 'notes/plan',
    visibility: 'shared',
  },
  messageId,
  actor: { kind: 'agent', principalId: 'agent-1', requesterId: 'person-1' },
  recipients: [{ principalId: 'person-1', type: 'comment.reply' }],
});

test('a replayed agent reply is announced to the person once', async () => {
  const emitAgentReply = vi.fn();
  const announce = createAgentReplyAnnouncer({
    store: { read: async () => ({ ok: true, thread }) },
    broadcaster: { emitAgentReply },
  });

  announce(replied('agent-reply'));
  await vi.waitFor(() => expect(emitAgentReply).toHaveBeenCalledOnce());
  announce(replied('agent-reply'));
  announce(replied('a-later-agent-reply'));
  await vi.waitFor(() => expect(emitAgentReply).toHaveBeenCalledTimes(2));

  expect(emitAgentReply.mock.calls.map(([payload]) => payload)).toEqual([
    { threadId: 'thread-1', title: 'plan', agentName: 'Helper' },
    { threadId: 'thread-1', title: 'plan', agentName: null },
  ]);
});

test('a reply whose first announcement could not read the thread is announced on its replay', async () => {
  const emitAgentReply = vi.fn();
  const read = vi
    .fn<() => Promise<{ ok: true; thread: StoredCommentThread }>>()
    .mockRejectedValueOnce(new Error('database busy'))
    .mockResolvedValue({ ok: true, thread });
  const warnings: string[] = [];
  const previous = setRuntimeLoggerFactory(() => ({
    error: () => undefined,
    warn: (_data, message) => warnings.push(message),
    info: () => undefined,
    debug: () => undefined,
  }));
  onTestFinished(() => {
    setRuntimeLoggerFactory(previous);
  });
  const announce = createAgentReplyAnnouncer({ store: { read }, broadcaster: { emitAgentReply } });

  announce(replied('agent-reply'));
  await vi.waitFor(() => expect(warnings).toEqual(['Agent reply announcement failed']));
  expect(emitAgentReply).not.toHaveBeenCalled();
  announce(replied('agent-reply'));

  await vi.waitFor(() => expect(emitAgentReply).toHaveBeenCalledOnce());
  expect(emitAgentReply.mock.calls[0]?.[0]).toEqual({
    threadId: 'thread-1',
    title: 'plan',
    agentName: 'Helper',
  });
});

test('a reply whose first announcement found the thread unreadable is announced on its replay', async () => {
  const emitAgentReply = vi.fn();
  const read = vi
    .fn<
      () => Promise<
        | { ok: true; thread: StoredCommentThread }
        | { ok: false; reason: 'authority-unavailable'; cause: unknown }
      >
    >()
    .mockResolvedValueOnce({ ok: false, reason: 'authority-unavailable', cause: undefined })
    .mockResolvedValue({ ok: true, thread });
  const announce = createAgentReplyAnnouncer({ store: { read }, broadcaster: { emitAgentReply } });

  announce(replied('agent-reply'));
  await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
  await vi.waitFor(() => {
    announce(replied('agent-reply'));
    expect(emitAgentReply).toHaveBeenCalledOnce();
  });
  expect(read).toHaveBeenCalledTimes(2);
});

test('the same reply reported again while its first announcement is reading raises one banner', async () => {
  const emitAgentReply = vi.fn();
  const pending = Promise.withResolvers<{ ok: true; thread: StoredCommentThread }>();
  const read = vi.fn(() => pending.promise);
  const announce = createAgentReplyAnnouncer({ store: { read }, broadcaster: { emitAgentReply } });

  announce(replied('agent-reply'));
  announce(replied('agent-reply'));
  pending.resolve({ ok: true, thread });

  await vi.waitFor(() => expect(emitAgentReply).toHaveBeenCalledOnce());
  announce(replied('agent-reply'));
  expect(read).toHaveBeenCalledOnce();
  expect(emitAgentReply).toHaveBeenCalledOnce();
});
