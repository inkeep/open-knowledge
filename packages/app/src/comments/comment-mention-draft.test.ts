import type { CommentMessage } from '@inkeep/openknowledge-core/comments-api';
import { i18n } from '@lingui/core';
import { afterEach, expect, test, vi } from 'vitest';
import { FIXTURE_BRAIN_ID } from '@/test-utils/file-items.test-helper';
import { draftFromCommentMessage } from './comment-mention-draft';

i18n.load('en', {});
i18n.activate('en');

afterEach(() => {
  vi.unstubAllGlobals();
});

function openCloudBrainPage() {
  vi.stubGlobal('window', { location: { pathname: '/brains/brn_shared' } });
}

test('hydrates the current name and editable range from a stored user token', () => {
  const userId = 'usr_7km2xp9qa4ls';
  const message: CommentMessage = {
    brainId: FIXTURE_BRAIN_ID,
    documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
    id: 'message',
    threadId: 'thread',
    createdBy: { userId: 'author', name: '', image: null, email: '' },
    actor: null,
    resolvedDocuments: [],
    body: `Hi <@${userId}>!`,
    resolvedMentions: [{ userId, name: 'Alex', image: null, email: '' }],
    createdAt: new Date(1).toISOString(),
    updatedAt: null,
  };
  expect(draftFromCommentMessage(message)).toEqual({
    body: 'Hi Alex!',
    mentions: [{ userId, start: 3, end: 7 }],
  });
});

test('hydrates Markdown file ranges and preserves labels and anchors on save', async () => {
  const { serializeCommentDraft } = await import('@inkeep/openknowledge-core/comments-api');
  const message: CommentMessage = {
    brainId: FIXTURE_BRAIN_ID,
    documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
    id: 'message',
    threadId: 'thread',
    createdBy: { userId: 'author', name: '', image: null, email: '' },
    actor: null,
    resolvedMentions: [],
    createdAt: new Date(1).toISOString(),
    updatedAt: null,
    body: 'Read [Next steps](/notes/plan.mdx#next) please',
    resolvedDocuments: [{ target: 'notes/plan.mdx', path: 'notes/plan.mdx' }],
  };
  const draft = draftFromCommentMessage(message);
  expect(draft.body).toBe('Read Next steps please');
  expect(draft.mentions).toEqual([
    {
      kind: 'file',
      target: 'notes/plan.mdx',
      anchor: 'next',
      alias: 'Next steps',
      start: 5,
      end: 15,
    },
  ]);
  expect(serializeCommentDraft(draft.body, draft.mentions)).toBe(message.body);
});

test('in a Cloud brain, an agent mention reads as the local agent’s name only when given, and stays stored by id', async () => {
  openCloudBrainPage();
  const { serializeCommentDraft } = await import('@inkeep/openknowledge-core/comments-api');
  const request: CommentMessage = {
    brainId: FIXTURE_BRAIN_ID,
    documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
    id: 'message',
    threadId: 'thread',
    createdBy: { userId: 'principal-shelby', name: 'Shelby', image: null, email: '' },
    actor: null,
    resolvedDocuments: [],
    resolvedMentions: [],
    body: '<@a:codex-acp> tighten this',
    createdAt: new Date(1).toISOString(),
    updatedAt: null,
  };

  const local = draftFromCommentMessage(request, [{ id: 'codex-acp', name: 'Codex' }]);
  expect(local).toEqual({
    body: 'Codex tighten this',
    mentions: [{ kind: 'agent', agentId: 'codex-acp', start: 0, end: 5 }],
  });
  expect(serializeCommentDraft(local.body, local.mentions)).toBe(request.body);

  expect(draftFromCommentMessage(request, [{ id: 'claude-acp', name: 'Claude' }]).body).toBe(
    "Shelby's Codex tighten this",
  );
  expect(
    draftFromCommentMessage({
      ...request,
      createdBy: { userId: 'principal-shelby', name: ' ', image: null, email: '' },
    }).body,
  ).toBe("principal-shelby's Codex tighten this");
  expect(draftFromCommentMessage({ ...request, actor: { name: 'Agent' } }).body).toBe(
    "Shelby's Codex tighten this",
  );
  expect(draftFromCommentMessage({ ...request, actor: { name: 'Claude' } }).body).toBe(
    "Shelby's Codex tighten this",
  );
  expect(
    draftFromCommentMessage({ ...request, createdBy: null, actor: { name: 'Agent' } }).body,
  ).toBe('Codex tighten this');
  expect(draftFromCommentMessage({ ...request, createdBy: null, actor: { name: ' ' } }).body).toBe(
    'Codex tighten this',
  );
  expect(
    draftFromCommentMessage({ ...request, createdBy: null, actor: { name: 'Claude Code' } }).body,
  ).toBe('Codex tighten this');
});

test('in a local brain, an agent mention that is not one of your agents reads as the agent alone', () => {
  const request: CommentMessage = {
    brainId: FIXTURE_BRAIN_ID,
    documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
    id: 'message',
    threadId: 'thread',
    createdBy: { userId: 'local-me', name: 'Local User', image: null, email: '' },
    actor: null,
    resolvedDocuments: [],
    resolvedMentions: [],
    body: '<@a:codex-acp> tighten this',
    createdAt: new Date(1).toISOString(),
    updatedAt: null,
  };

  expect(draftFromCommentMessage(request, [{ id: 'claude-acp', name: 'Claude' }]).body).toBe(
    'Codex tighten this',
  );
});
