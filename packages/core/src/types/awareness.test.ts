import { describe, expect, test } from 'vitest';
import {
  AGENT_THREAD_SENTINEL_DOC,
  CONNECTED_SENTINEL_DOC,
  followedAgentId,
  isPresenceSentinelDocName,
  isPublishedAsAgent,
  isSameAgent,
  threadAgentSessionId,
} from './awareness.ts';

describe('isPresenceSentinelDocName', () => {
  test('matches the presence sentinels', () => {
    expect(isPresenceSentinelDocName(CONNECTED_SENTINEL_DOC)).toBe(true);
    expect(isPresenceSentinelDocName(AGENT_THREAD_SENTINEL_DOC)).toBe(true);
  });

  test('null / undefined are not sentinels', () => {
    expect(isPresenceSentinelDocName(null)).toBe(false);
    expect(isPresenceSentinelDocName(undefined)).toBe(false);
  });

  test('exact match only — real parenthesised docNames are not sentinels', () => {
    expect(isPresenceSentinelDocName('(WIP) draft')).toBe(false);
    expect(isPresenceSentinelDocName('(2026-05-13) standup')).toBe(false);
    expect(isPresenceSentinelDocName('articles/tea/terroir')).toBe(false);
  });
});

describe('followedAgentId', () => {
  const thread = '5f0c9a8e-3b1d-4c55-9a6e-2d7b8c1f4e01';
  const otherThread = 'b2e4d6f8-1a3c-4e5f-8a9b-0c1d2e3f4a5b';
  const follower = 'usr_follower';
  const member = 'usr_member';
  const chat = threadAgentSessionId(thread);

  test("a chat's file writes name the chat whoever stamped them", () => {
    expect(followedAgentId({ agentId: `agent-${chat}` }, follower)).toBe(chat);
    expect(followedAgentId({ agentId: `agent-${chat}` }, null)).toBe(chat);
  });

  test.each([
    ['the project OK MCP door', { agentId: 'agent-mcp-caller-digest', threadId: thread }],
    [
      'OK tools that read its connection id from the environment',
      { agentId: `agent-mcp-${thread}`, threadId: thread },
    ],
    ['the document API naming the chat', { agentId: 'agent-api-caller-digest', threadId: thread }],
  ])('a write through %s names the chat only when the follower made it', (_route, published) => {
    expect(followedAgentId({ ...published, principalId: follower }, follower)).toBe(chat);
    expect(followedAgentId({ ...published, principalId: member }, follower)).toBe(
      published.agentId,
    );
    expect(followedAgentId(published, follower)).toBe(published.agentId);
    expect(followedAgentId({ ...published, principalId: follower }, null)).toBe(published.agentId);
  });

  test('a write never names another chat or a chat it does not claim', () => {
    expect(
      followedAgentId(
        { agentId: 'agent-mcp-caller-digest', threadId: otherThread, principalId: follower },
        follower,
      ),
    ).toBe(threadAgentSessionId(otherThread));
    expect(
      followedAgentId({ agentId: 'agent-claude-code-4f1e', principalId: follower }, follower),
    ).toBe('agent-claude-code-4f1e');
    expect(followedAgentId({ agentId: `agent-${thread}`, principalId: follower }, follower)).toBe(
      `agent-${thread}`,
    );
  });

  test('a key that looks like a chat connection names no chat without a published thread', () => {
    for (const agentId of [`agent-mcp-${thread}`, `agent-mcp-${chat}`])
      expect(followedAgentId({ agentId, principalId: follower }, follower)).toBe(agentId);
  });
});

describe('isPublishedAsAgent', () => {
  const thread = '5f0c9a8e-3b1d-4c55-9a6e-2d7b8c1f4e01';
  const follower = 'usr_follower';
  const member = 'usr_member';
  const chat = threadAgentSessionId(thread);

  test.each([
    ['a connection outside any chat', { agentId: `agent-mcp-${thread}` }],
    ['a document API writer naming a chat', { agentId: 'agent-api-caller-a1', threadId: thread }],
  ])('%s stays the writer selected by its own key', (_writer, published) => {
    for (const principalId of [follower, member, undefined]) {
      expect(isPublishedAsAgent({ ...published, principalId }, published.agentId, follower)).toBe(
        true,
      );
    }
  });

  test.each([
    ["the chat's own connection", { agentId: 'agent-mcp-caller-digest', threadId: thread }],
    ['the bare thread connection', { agentId: `agent-mcp-${thread}`, threadId: thread }],
    ['the document API naming the chat', { agentId: 'agent-api-caller-a1', threadId: thread }],
  ])(
    'a write through %s is the selected chat only when the follower made it',
    (_route, published) => {
      expect(isPublishedAsAgent({ ...published, principalId: follower }, chat, follower)).toBe(
        true,
      );
      expect(isPublishedAsAgent({ ...published, principalId: member }, chat, follower)).toBe(false);
      expect(isPublishedAsAgent(published, chat, follower)).toBe(false);
      expect(
        isPublishedAsAgent(
          { ...published, principalId: follower },
          'agent-claude-code-4f1e',
          follower,
        ),
      ).toBe(false);
    },
  );
});

describe('isSameAgent', () => {
  const thread = '5f0c9a8e-3b1d-4c55-9a6e-2d7b8c1f4e01';

  test('an agent is the same agent with or without the presence prefix', () => {
    expect(isSameAgent(threadAgentSessionId(thread), `agent-${threadAgentSessionId(thread)}`)).toBe(
      true,
    );
  });

  test("a chat's agent is not the agent of a key that only names the chat", () => {
    expect(isSameAgent(threadAgentSessionId(thread), `agent-mcp-${thread}`)).toBe(false);
    expect(isSameAgent(threadAgentSessionId(thread), `agent-mcp-${thread}`)).toBe(false);
  });
});
