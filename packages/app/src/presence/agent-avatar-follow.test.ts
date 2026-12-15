import {
  type AgentPresenceEntry,
  threadAgentSessionId,
} from '@inkeep/openknowledge-core/types/awareness';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import { brainPrincipalFor } from '@/lib/brain-role-principal.test-helper';
import { switchBrainScope } from '@/lib/brain-scope';
import { paneVisibilityStore } from '@/lib/pane-visibility-store';
import { isAgentAvatarFollowed, toggleAgentAvatarFollow } from './agent-avatar-follow';
import {
  type AgentFollowTarget,
  agentFlashFollowWriter,
  followAgentForMessage,
  isFollowingAgent,
  isFollowingAnyone,
  mayFollowAgentEdit,
  publishAgentFollow,
  releaseMessageStartedFollow,
  rememberStoppedAgentFollow,
  stopFollowingAgent,
  stopFollowingPerson,
  subscribeToAgentFollowRequests,
} from './follow-target-store';
import { followedAgentPresence } from './followed-agent-presence';
import type { AgentParticipant } from './participant-model.ts';

const THREAD = '5f0c9a8e-3b1d-4c55-9a6e-2d7b8c1f4e01';
const FOLLOWER = 'principal-follower';
const MEMBER = 'principal-member';
const OTHER_MEMBER = 'principal-other-member';
const CHAT = threadAgentSessionId(THREAD);
const CHAT_CONNECTION_KEY = `agent-mcp-${THREAD}`;
const NOW = 1_000_000;

let hosted: AgentFollowTarget | null = null;
let stopHosting: () => void = () => {};

beforeEach(() => {
  setBrowserBrainId('brain-agent-avatar-follow');
  bindBrowserBrainPrincipal(brainPrincipalFor('editor', FOLLOWER));
  vi.stubGlobal('localStorage', { getItem: () => null });
  const unsubscribe = subscribeToAgentFollowRequests((request) => {
    stopFollowingPerson();
    const target: AgentFollowTarget = {
      ...request,
      name: request.name ?? 'Claude',
      color: '#d97757',
      currentDoc: null,
    };
    hosted = target;
    publishAgentFollow({
      target,
      stop: (byUser) => {
        if (byUser) rememberStoppedAgentFollow(target.agentId, target.principalId);
        if (hosted === target) {
          hosted = null;
          publishAgentFollow(null);
        }
      },
    });
  });
  stopHosting = unsubscribe;
});

afterEach(() => {
  stopHosting();
  hosted = null;
  publishAgentFollow(null);
  switchBrainScope({ brainPath: null });
  setBrowserBrainId(null);
  vi.unstubAllGlobals();
});

function avatar(agentId: string, principalId?: string): AgentParticipant {
  return {
    kind: 'agent',
    agentId,
    presence: {
      displayName: 'Claude',
      icon: 'claude',
      color: '#d97757',
      currentDoc: 'notes/plan',
      mode: 'idle',
      ts: NOW,
      threadId: THREAD,
      ...(principalId === undefined ? {} : { principalId }),
    },
  };
}

function clickAvatar(participant: AgentParticipant): void {
  toggleAgentAvatarFollow(participant, 'Claude', hosted, FOLLOWER, () => {});
}

test('starting a follow from an avatar reveals the editor even on the active page', () => {
  const request = vi.fn();
  const unsubscribe = paneVisibilityStore.subscribeRequests(request);
  try {
    request.mockClear();
    const participant = avatar('agent-claude');
    clickAvatar(participant);
    expect(request).toHaveBeenCalledWith(expect.objectContaining({ pane: 'editor', open: true }));
    clickAvatar(participant);
    expect(request).toHaveBeenCalledTimes(1);
  } finally {
    unsubscribe();
  }
});

function avatarShownFollowed(participant: AgentParticipant): boolean {
  return isAgentAvatarFollowed(participant, hosted, FOLLOWER);
}

function editStartsOrKeepsFollow(principalId: string): boolean {
  const writer = agentFlashFollowWriter({
    agentId: CHAT_CONNECTION_KEY,
    threadId: THREAD,
    principalId,
    timestamp: NOW,
    type: 'insert',
  });
  return writer !== null && mayFollowAgentEdit(writer);
}

function pageOpenedForWriteBy(principalId: string): string | null {
  const writing: AgentPresenceEntry = {
    displayName: 'Claude',
    icon: 'claude',
    color: '#d97757',
    currentDoc: 'notes/page',
    mode: 'writing',
    ts: NOW,
    threadId: THREAD,
    principalId,
  };
  const awareness = {
    getStates: () => new Map([[7, { agentPresence: { [CHAT_CONNECTION_KEY]: writing } }]]),
  };
  return hosted === null
    ? null
    : (followedAgentPresence(awareness, hosted.agentId, hosted.principalId)?.writingDoc ?? null);
}

function sendMessageAndFinishReply(): void {
  followAgentForMessage({ agentId: CHAT, name: 'Claude' });
  releaseMessageStartedFollow(CHAT);
}

test("another member's edit under your chat's connection does not count as the agent you follow from its avatar", () => {
  clickAvatar(avatar(CHAT_CONNECTION_KEY, FOLLOWER));
  expect(isFollowingAnyone()).toBe(true);
  expect(editStartsOrKeepsFollow(FOLLOWER)).toBe(true);
  expect(pageOpenedForWriteBy(FOLLOWER)).toBe('notes/page');

  expect({
    scrollsToEdit: editStartsOrKeepsFollow(MEMBER),
    opensPage: pageOpenedForWriteBy(MEMBER),
  }).toEqual({ scrollsToEdit: false, opensPage: null });
});

test("another member's edit under a teammate's connection you follow from its avatar does not count as that teammate", () => {
  clickAvatar(avatar(CHAT_CONNECTION_KEY, MEMBER));
  expect(isFollowingAnyone()).toBe(true);
  expect(editStartsOrKeepsFollow(MEMBER)).toBe(true);
  expect(pageOpenedForWriteBy(MEMBER)).toBe('notes/page');

  expect({
    scrollsToEdit: editStartsOrKeepsFollow(OTHER_MEMBER),
    opensPage: pageOpenedForWriteBy(OTHER_MEMBER),
  }).toEqual({ scrollsToEdit: false, opensPage: null });
});

test("stopping a teammate's avatar under your chat's connection leaves your chat's next edit free to start following", () => {
  const teammate = avatar(CHAT_CONNECTION_KEY, MEMBER);
  clickAvatar(teammate);
  expect(avatarShownFollowed(teammate)).toBe(true);
  clickAvatar(teammate);
  expect(isFollowingAnyone()).toBe(false);
  expect(editStartsOrKeepsFollow(MEMBER)).toBe(false);

  expect(editStartsOrKeepsFollow(FOLLOWER)).toBe(true);
});

test('messaging the chat whose connection you follow from its avatar keeps following it after the reply', () => {
  clickAvatar(avatar(CHAT_CONNECTION_KEY, FOLLOWER));
  expect(isFollowingAnyone()).toBe(true);

  sendMessageAndFinishReply();

  expect(isFollowingAnyone()).toBe(true);
  expect(editStartsOrKeepsFollow(FOLLOWER)).toBe(true);
  expect(editStartsOrKeepsFollow(MEMBER)).toBe(false);
});

test('messaging the chat whose connection you stopped following from its avatar lets its later edits start following again', () => {
  const connection = avatar(CHAT_CONNECTION_KEY, FOLLOWER);
  clickAvatar(connection);
  clickAvatar(connection);
  expect(isFollowingAnyone()).toBe(false);
  expect(editStartsOrKeepsFollow(FOLLOWER)).toBe(false);

  sendMessageAndFinishReply();

  expect(isFollowingAnyone()).toBe(false);
  expect(editStartsOrKeepsFollow(FOLLOWER)).toBe(true);
});

test("your chat's connection avatar, shown followed while you follow the chat, follows the chat again when clicked off and on", () => {
  const connection = avatar(CHAT_CONNECTION_KEY, FOLLOWER);
  clickAvatar(avatar(`agent-${CHAT}`));
  const followedFromChat = {
    avatarShownFollowed: avatarShownFollowed(connection),
    chatPanelFollowing: isFollowingAgent(CHAT),
  };
  expect(followedFromChat).toEqual({ avatarShownFollowed: true, chatPanelFollowing: true });

  clickAvatar(connection);
  expect(isFollowingAnyone()).toBe(false);
  expect(avatarShownFollowed(connection)).toBe(false);

  clickAvatar(connection);

  expect({
    avatarShownFollowed: avatarShownFollowed(connection),
    chatPanelFollowing: isFollowingAgent(CHAT),
  }).toEqual(followedFromChat);
});

test("turning off the chat's Follow control stops following that chat's connection chosen from its avatar", () => {
  clickAvatar(avatar(CHAT_CONNECTION_KEY, FOLLOWER));
  expect(isFollowingAnyone()).toBe(true);

  stopFollowingAgent(CHAT);

  expect(isFollowingAnyone()).toBe(false);
});
