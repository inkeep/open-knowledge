import { expect, test } from 'vitest';
import { commentWriterOf, storedCommentCreditOf } from './comment-schema.ts';

const row = (actorConnectionType: string | null) => ({
  principalId: 'usr_owner',
  actorClientId: 'client_chatgpt',
  actorConnectionType,
  actorSessionId: null,
  actorSessionName: null,
});

test.each([
  { stored: 'hosted_mcp', read: 'cloud_mcp' },
  { stored: 'cloud_mcp', read: 'cloud_mcp' },
  { stored: 'browser', read: 'browser' },
  { stored: 'made-up', read: null },
  { stored: null, read: null },
])('a comment writer stored as $stored reads back as $read', ({ stored, read }) => {
  expect(commentWriterOf(row(stored))).toEqual({
    principalId: 'usr_owner',
    clientId: 'client_chatgpt',
    connectionType: read,
    sessionId: null,
    sessionName: null,
  });
});

const NO_WRITER = {
  principalId: null,
  actorClientId: null,
  actorConnectionType: null,
  actorSessionId: null,
  actorSessionName: null,
};

test('a comment that recorded no writer is credited to the author it is stored under, so its owner keeps it', () => {
  expect(storedCommentCreditOf({ createdBy: 'usr_ada000000001', ...NO_WRITER })).toEqual({
    kind: 'attributed',
    write: {
      principalId: 'usr_ada000000001',
      actorClientId: null,
      actorConnectionType: null,
      actorSessionName: null,
    },
  });
});

test('a comment is credited from its recorded writer when it has one', () => {
  expect(
    storedCommentCreditOf({
      createdBy: 'usr_ada000000001',
      ...NO_WRITER,
      principalId: 'usr_ada000000001',
      actorConnectionType: 'local_mcp',
      actorSessionName: 'Claude Code',
    }),
  ).toEqual({
    kind: 'attributed',
    write: {
      principalId: 'usr_ada000000001',
      actorClientId: null,
      actorConnectionType: 'local_mcp',
      actorSessionName: 'Claude Code',
    },
  });
});
