import type { AgentPresenceEntry } from '@inkeep/openknowledge-core/types/awareness';
import { describe, expect, test } from 'vitest';
import {
  type AgentParticipant,
  type HumanParticipant,
  orderPresenceGroups,
  type Participant,
  participantsEqual,
  sortParticipantsByStableIdentity,
} from './participant-model.ts';

function human(clientId: number, name: string, principalId?: string): HumanParticipant {
  return {
    kind: 'human',
    clientId,
    user: {
      type: 'human',
      name,
      color: '#123456',
      tabId: `tab-${clientId}`,
      ...(principalId !== undefined ? { principalId } : {}),
    },
    tabCount: 1,
    currentDoc: 'doc.md',
    lastActiveAt: 0,
  };
}

function agent(agentId: string, displayName: string, icon = 'bot'): AgentParticipant {
  return {
    kind: 'agent',
    agentId,
    presence: {
      displayName,
      icon,
      color: '#654321',
      currentDoc: 'doc.md',
      mode: 'idle',
      ts: 0,
    },
  };
}

function agentFromPeerPayload(agentId: string, payload: string): AgentParticipant {
  const presence: AgentPresenceEntry = JSON.parse(payload);
  return { kind: 'agent', agentId, presence };
}

function identities(participants: Participant[]): string[] {
  return participants.map((p) =>
    p.kind === 'human' ? `human:${p.clientId}` : `agent:${p.agentId}`,
  );
}

describe('sortParticipantsByStableIdentity', () => {
  test('places every human before every agent, whatever their names', () => {
    const sorted = sortParticipantsByStableIdentity([
      agent('agent-claude', 'Claude'),
      human(20, 'Sam'),
      agent('agent-aria', 'Aria'),
      human(10, 'Zoe'),
    ]);

    expect(sorted.map((p) => p.kind)).toEqual(['human', 'human', 'agent', 'agent']);
  });

  test("keeps each human's position when an agent enters or leaves the group", () => {
    const humans = [human(10, 'Alex'), human(20, 'Sam')];
    const withoutAgent = identities(sortParticipantsByStableIdentity(humans));
    const withAgent = identities(
      sortParticipantsByStableIdentity([...humans, agent('agent-bea', 'Bea')]),
    );

    expect(withAgent.slice(0, withoutAgent.length)).toEqual(withoutAgent);
  });

  test('orders an agent with an empty display name by the label its avatar shows', () => {
    const sorted = sortParticipantsByStableIdentity([
      agent('agent-delta', 'Delta'),
      agent('agent-unnamed-claude', '', 'claude'),
      agent('agent-bravo', 'Bravo'),
    ]);

    expect(identities(sorted)).toEqual([
      'agent:agent-bravo',
      'agent:agent-unnamed-claude',
      'agent:agent-delta',
    ]);
  });

  test.each([
    ['missing', '{"icon":"claude","color":"#000000","currentDoc":"doc.md","mode":"idle","ts":0}'],
    [
      'not a string',
      '{"displayName":42,"icon":"claude","color":"#000000","currentDoc":"doc.md","mode":"idle","ts":0}',
    ],
  ])('orders a peer agent entry whose display name is %s without throwing', (_case, payload) => {
    const participants: Participant[] = [
      human(10, 'Alex'),
      agent('agent-bravo', 'Bravo'),
      agentFromPeerPayload('agent-peer', payload),
    ];

    expect(identities(sortParticipantsByStableIdentity(participants)).sort()).toEqual([
      'agent:agent-bravo',
      'agent:agent-peer',
      'human:10',
    ]);
  });

  test('gives same-name humans with an empty principal id one order regardless of insertion order', () => {
    const first = human(10, 'Alex', '');
    const second = human(20, 'Alex', '');

    expect(identities(sortParticipantsByStableIdentity([first, second]))).toEqual(
      identities(sortParticipantsByStableIdentity([second, first])),
    );
  });

  test('orders a peer agent entry whose icon names an object prototype key by the fallback label', () => {
    const sorted = sortParticipantsByStableIdentity([
      agent('agent-bravo', 'Bravo'),
      agentFromPeerPayload(
        'agent-peer',
        '{"icon":"constructor","color":"#000000","currentDoc":"doc.md","mode":"idle","ts":0}',
      ),
      human(10, 'Alex'),
    ]);

    expect(identities(sorted)).toEqual(['human:10', 'agent:agent-peer', 'agent:agent-bravo']);
  });

  test('yields the same order for identical membership under opposite insertion orders', () => {
    const members: Participant[] = [
      human(30, 'Sam', 'principal-sam'),
      human(40, 'Alex', 'principal-alex'),
      human(50, 'alex', 'principal-alex-2'),
      agent('agent-claude', 'Claude', 'claude'),
      agent('agent-codex', 'Codex', 'openai'),
      agent('agent-claude-2', 'Claude', 'claude'),
    ];

    expect(identities(sortParticipantsByStableIdentity(members))).toEqual(
      identities(sortParticipantsByStableIdentity([...members].reverse())),
    );
  });
});

describe('orderPresenceGroups', () => {
  const currentMembers: Participant[] = [
    agent('agent-codex', 'Codex', 'openai'),
    human(30, 'Sam', 'principal-sam'),
    agent('agent-claude', '', 'claude'),
    human(40, 'Alex', 'principal-alex'),
  ];
  const crossDocMembers: Participant[] = [
    agent('agent-cursor', 'Cursor', 'cursor'),
    human(50, 'Riley', 'principal-riley'),
    agent('agent-bravo', 'Bravo'),
  ];

  test('gives the current group one order for identical membership under opposite insertion orders', () => {
    const forward = orderPresenceGroups({ current: currentMembers, crossDoc: [] });
    const reversed = orderPresenceGroups({ current: [...currentMembers].reverse(), crossDoc: [] });

    const expected = ['human:40', 'human:30', 'agent:agent-claude', 'agent:agent-codex'];
    expect(identities(forward.current)).toEqual(expected);
    expect(identities(reversed.current)).toEqual(expected);
  });

  test('gives the cross-document group one order for identical membership under opposite insertion orders', () => {
    const forward = orderPresenceGroups({ current: [], crossDoc: crossDocMembers });
    const reversed = orderPresenceGroups({
      current: [],
      crossDoc: [...crossDocMembers].reverse(),
    });

    const expected = ['human:50', 'agent:agent-bravo', 'agent:agent-cursor'];
    expect(identities(forward.crossDoc)).toEqual(expected);
    expect(identities(reversed.crossDoc)).toEqual(expected);
  });
});

describe('participantsEqual', () => {
  const stamped = (principalId: string): AgentParticipant => {
    const base = agent('agent-mcp-writer', 'Claude');
    return { ...base, presence: { ...base.presence, principalId } };
  };

  test('an agent with the same principal is the same participant', () => {
    expect(participantsEqual([stamped('principal-a')], [stamped('principal-a')])).toBe(true);
  });

  test('an agent whose writer changed under the same key is a different participant', () => {
    expect(participantsEqual([stamped('principal-a')], [stamped('principal-b')])).toBe(false);
  });
});
