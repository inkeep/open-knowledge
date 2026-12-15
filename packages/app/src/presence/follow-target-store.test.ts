import {
  type AgentFlashEntry,
  threadAgentSessionId,
} from '@inkeep/openknowledge-core/types/awareness';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import { switchBrainScope } from '@/lib/brain-scope';
import {
  agentFlashFollowWriter,
  isFollowDrivenByChat,
  isFollowingAgent,
  mayFollowAgentEdit,
  publishAgentFollow,
  registerChatDrivenFollow,
  rememberStoppedAgentFollow,
} from './follow-target-store';

const FOLLOWER = 'principal-follower';
const MEMBER = 'principal-member';

afterEach(() => {
  publishAgentFollow(null);
});

function followAs(principalId: string): void {
  setBrowserBrainId('brain-follow-target');
  onTestFinished(() => setBrowserBrainId(null));
  bindBrowserBrainPrincipal(brainPrincipalFor('editor', principalId));
}

function followAvatar(agentId: string): void {
  publishAgentFollow({
    target: { agentId, name: 'Claude', color: '#d97757', currentDoc: 'notes' },
    stop: () => {},
  });
}

test("an edit made under an agent's session id counts as the agent whose avatar you follow", () => {
  followAvatar('agent-acp-thread-1');

  expect(isFollowingAgent('acp-thread-1')).toBe(true);
  expect(isFollowingAgent('agent-acp-thread-1')).toBe(true);
  expect(isFollowingAgent('acp-thread-2')).toBe(false);
});

test('no agent counts as followed while you follow none', () => {
  expect(isFollowingAgent('acp-thread-1')).toBe(false);
});

test("an edit through a chat's own connection counts as that chat's agent only when you made it", () => {
  followAs(FOLLOWER);
  followAvatar(`agent-${threadAgentSessionId('thread-1')}`);
  const doorKey = `agent-mcp-${'thread-1'}`;

  expect(
    isFollowingAgent(
      agentFlashFollowWriter({ agentId: doorKey, threadId: 'thread-1', principalId: FOLLOWER }),
    ),
  ).toBe(true);
  expect(
    isFollowingAgent(
      agentFlashFollowWriter({ agentId: doorKey, threadId: 'thread-1', principalId: MEMBER }),
    ),
  ).toBe(false);
  expect(
    isFollowingAgent(agentFlashFollowWriter({ agentId: doorKey, principalId: FOLLOWER })),
  ).toBe(false);
  expect(isFollowingAgent(doorKey)).toBe(false);
  expect(
    isFollowingAgent(
      agentFlashFollowWriter({
        agentId: `agent-mcp-${'thread-2'}`,
        threadId: 'thread-2',
        principalId: FOLLOWER,
      }),
    ),
  ).toBe(false);
});

test("a chat's edit through the brain's MCP counts as that chat while you follow it", () => {
  followAs(FOLLOWER);
  followAvatar(`agent-${threadAgentSessionId('thread-1')}`);

  const writer = agentFlashFollowWriter({
    agentId: 'agent-api-caller-a1',
    threadId: 'thread-1',
    principalId: FOLLOWER,
  });

  expect(isFollowingAgent(writer)).toBe(true);
});

test("another member's edit that names the chat you follow does not count as that chat", () => {
  followAs(FOLLOWER);
  followAvatar(`agent-${threadAgentSessionId('thread-1')}`);

  const writer = agentFlashFollowWriter({
    agentId: 'agent-api-caller-c3',
    threadId: 'thread-1',
    principalId: MEMBER,
  });

  expect(isFollowingAgent(writer)).toBe(false);
});

test('an unattributed edit that names the chat you follow does not count as that chat', () => {
  followAs(FOLLOWER);
  followAvatar(`agent-${threadAgentSessionId('thread-1')}`);

  const writer = agentFlashFollowWriter({ agentId: 'agent-api-caller-d4', threadId: 'thread-1' });

  expect(isFollowingAgent(writer)).toBe(false);
});

test('a writer followed from its avatar keeps counting as followed when its edit names one of your chats', () => {
  followAs(FOLLOWER);
  followAvatar('agent-api-caller-a1');

  const writer = agentFlashFollowWriter({
    agentId: 'agent-api-caller-a1',
    threadId: 'thread-1',
    principalId: FOLLOWER,
  });

  expect(isFollowingAgent(writer)).toBe(true);
});

test('a writer you stopped following from its avatar does not start following again when its edit names one of your chats', () => {
  followAs(FOLLOWER);
  onTestFinished(() => switchBrainScope({ brainPath: null }));
  vi.stubGlobal('localStorage', { getItem: () => null });
  onTestFinished(() => vi.unstubAllGlobals());
  const edit = { agentId: 'agent-api-caller-a1', threadId: 'thread-1', principalId: FOLLOWER };
  expect(mayFollowAgentEdit(agentFlashFollowWriter(edit))).toBe(true);

  rememberStoppedAgentFollow('agent-api-caller-a1');

  expect(mayFollowAgentEdit(agentFlashFollowWriter(edit))).toBe(false);
});

test("another chat's edit through the brain's MCP does not count as the chat you follow", () => {
  followAs(FOLLOWER);
  followAvatar(`agent-${threadAgentSessionId('thread-1')}`);

  const writer = agentFlashFollowWriter({
    agentId: 'agent-api-caller-b2',
    threadId: 'thread-2',
    principalId: FOLLOWER,
  });

  expect(isFollowingAgent(writer)).toBe(false);
});

test("a chat's edit through the brain's MCP is that chat's while you follow no one, and another member's stays theirs", () => {
  followAs(FOLLOWER);

  expect(
    agentFlashFollowWriter({
      agentId: 'agent-api-caller-a1',
      threadId: 'thread-1',
      principalId: FOLLOWER,
    }),
  ).toBe(threadAgentSessionId('thread-1'));
  expect(
    agentFlashFollowWriter({
      agentId: 'agent-api-caller-c3',
      threadId: 'thread-1',
      principalId: MEMBER,
    }),
  ).toBe('agent-api-caller-c3');
});

test.each([
  [
    'without a writer',
    { threadId: 'thread-1', principalId: FOLLOWER, timestamp: 1, type: 'insert' },
  ],
  [
    'whose writer is not text',
    { agentId: 7, threadId: 'thread-1', principalId: FOLLOWER, timestamp: 1, type: 'insert' },
  ],
])('an edit record %s has an unknown writer, and a complete one still counts', (_shape, record) => {
  followAs(FOLLOWER);
  followAvatar(`agent-${threadAgentSessionId('thread-1')}`);

  expect(agentFlashFollowWriter(record as unknown as AgentFlashEntry)).toBeNull();
  expect(
    isFollowingAgent(
      agentFlashFollowWriter({
        agentId: `agent-mcp-${'thread-1'}`,
        threadId: 'thread-1',
        principalId: FOLLOWER,
      }),
    ),
  ).toBe(true);
});

test('switching to another brain forgets the chats that drive following', () => {
  onTestFinished(() => switchBrainScope({ brainPath: null }));
  registerChatDrivenFollow('thread-1');
  expect(isFollowDrivenByChat(threadAgentSessionId('thread-1'))).toBe(true);

  switchBrainScope({ brainPath: '/workspace/other' });

  expect(isFollowDrivenByChat(threadAgentSessionId('thread-1'))).toBe(false);
});
