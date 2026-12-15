import {
  type AgentPresenceEntry,
  threadAgentSessionId,
} from '@inkeep/openknowledge-core/types/awareness';
import { expect, onTestFinished, test } from 'vitest';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import { followedAgentPresence } from './followed-agent-presence';

const THREAD = '5f0c9a8e-3b1d-4c55-9a6e-2d7b8c1f4e01';
const FOLLOWER = 'principal-follower';
const MEMBER = 'principal-member';
const NOW = 1_000_000;

function followAs(principalId: string): void {
  setBrowserBrainId('brain-followed-agent-presence');
  onTestFinished(() => setBrowserBrainId(null));
  bindBrowserBrainPrincipal(brainPrincipalFor('editor', principalId));
}

function writing(currentDoc: string, principalId?: string): AgentPresenceEntry {
  return {
    displayName: 'Claude',
    icon: 'claude',
    color: '#d97757',
    currentDoc,
    mode: 'writing',
    ts: NOW,
    ...(principalId === undefined ? {} : { principalId }),
  };
}

function awarenessWith(presence: Record<string, AgentPresenceEntry>) {
  return { getStates: () => new Map([[1, { agentPresence: presence }]]) };
}

test('an agent connected outside any chat, followed from its idle avatar, is still found once it writes', () => {
  followAs(FOLLOWER);
  const avatarKey = 'agent-mcp-standalone-7';

  const followed = followedAgentPresence(
    awarenessWith({ [avatarKey]: writing('notes/plan', FOLLOWER) }),
    avatarKey,
  );

  expect(followed?.writingDoc).toBe('notes/plan');
});

test('an agent followed from its idle avatar is found while it is idle', () => {
  followAs(FOLLOWER);
  const avatarKey = 'agent-mcp-standalone-7';

  const followed = followedAgentPresence(
    awarenessWith({
      [avatarKey]: {
        displayName: 'Claude',
        icon: 'claude',
        color: '#d97757',
        currentDoc: null,
        mode: 'idle',
        ts: NOW,
      },
    }),
    avatarKey,
  );

  expect(followed?.entry.mode).toBe('idle');
});

test.each([
  ["the chat's own connection", 'agent-mcp-caller-digest'],
  ['the bare thread connection', `agent-mcp-${THREAD}`],
])("a followed chat's own write through %s is found as that chat", (_route, key) => {
  followAs(FOLLOWER);

  const followed = followedAgentPresence(
    awarenessWith({ [key]: { ...writing('notes/chat', FOLLOWER), threadId: THREAD } }),
    `agent-${threadAgentSessionId(THREAD)}`,
  );

  expect(followed?.writingDoc).toBe('notes/chat');
});

test.each([
  ["another member's", MEMBER],
  ['an unattributed', undefined],
])(
  "%s write through the followed chat's connection is not found as that chat",
  (_who, principalId) => {
    followAs(FOLLOWER);

    const followed = followedAgentPresence(
      awarenessWith({
        [`agent-mcp-${THREAD}`]: { ...writing('notes/other', principalId), threadId: THREAD },
      }),
      `agent-${threadAgentSessionId(THREAD)}`,
    );

    expect(followed).toBeNull();
  },
);

test("a write under a key that looks like the chat's connection, with no published thread, is not found as that chat", () => {
  followAs(FOLLOWER);

  const followed = followedAgentPresence(
    awarenessWith({ [`agent-mcp-${THREAD}`]: writing('notes/other', FOLLOWER) }),
    `agent-${threadAgentSessionId(THREAD)}`,
  );

  expect(followed).toBeNull();
});

test("an incomplete entry from another participant does not stop the followed agent's write from being found", () => {
  followAs(FOLLOWER);
  const avatarKey = 'agent-mcp-standalone-7';
  const awareness = {
    getStates: () =>
      new Map<number, unknown>([
        [
          1,
          {
            agentPresence: {
              'agent-mcp-standalone-9': null,
              [avatarKey]: writing('notes/plan', FOLLOWER),
            },
          },
        ],
      ]),
  };

  const followed = followedAgentPresence(awareness, avatarKey);

  expect(followed?.writingDoc).toBe('notes/plan');
});

test.each([
  ['a presence time that is not a number', { ts: 'later' }],
  ['a document name that is not text', { currentDoc: 42, ts: NOW + 50 }],
])(
  "an entry for the followed agent with %s is ignored and the agent's write is still found",
  (_shape, fields) => {
    followAs(FOLLOWER);
    const avatarKey = 'agent-mcp-standalone-7';
    const awareness = {
      getStates: () =>
        new Map<number, unknown>([
          [1, { agentPresence: { [avatarKey]: { ...writing('notes/old', FOLLOWER), ...fields } } }],
          [2, { agentPresence: { [avatarKey]: writing('notes/plan', FOLLOWER) } }],
        ]),
    };

    const followed = followedAgentPresence(awareness, avatarKey);

    expect(followed?.writingDoc).toBe('notes/plan');
  },
);
