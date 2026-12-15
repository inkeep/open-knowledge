import type { AgentPresenceEntry } from '@inkeep/openknowledge-core';
import { presentCredit, writeGroupKey } from '@inkeep/openknowledge-core/utils/identity';
import { describe, expect, test, vi } from 'vitest';
import { isPresenceEligibleAgentId } from '../../../agent-id.ts';
import { resolveActor, type WriterActor } from '../../../identity/resolve-actor.ts';
import { brainCaller } from './caller.ts';
import {
  type AgentPresenceWriter,
  agentWritePresence,
  callerPresenceKey,
  callerSessionIdentity,
  callerWriteFlash,
  callerWritePresence,
} from './presence.ts';

function recordingWriter() {
  const calls: (
    | { kind: 'set'; agentId: string; entry: AgentPresenceEntry }
    | { kind: 'mode'; agentId: string; mode: AgentPresenceEntry['mode'] }
  )[] = [];
  const writer: AgentPresenceWriter = {
    setPresence: (agentId, entry) => calls.push({ kind: 'set', agentId, entry }),
    touchMode: (agentId, mode) => calls.push({ kind: 'mode', agentId, mode }),
  };
  return { writer, calls };
}

describe('callerWritePresence', () => {
  test('a named MCP client writes as its brand on the document, then settles to idle', () => {
    const { writer, calls } = recordingWriter();
    const caller = brainCaller('usr_7km2xp9qa4ls', { 'openknowledge-session-id': 'laptop' });
    const presence = callerWritePresence(writer, caller, 'claude-code');

    presence.writing('notes/plan');
    presence.settled();

    expect(calls).toEqual([
      {
        kind: 'set',
        agentId: 'agent-mcp-laptop',
        entry: {
          displayName: 'Claude',
          icon: 'claude',
          color: '#D97757',
          currentDoc: 'notes/plan',
          mode: 'writing',
          ts: expect.any(Number),
          docTs: expect.any(Number),
          principalId: 'usr_7km2xp9qa4ls',
        },
      },
      { kind: 'mode', agentId: 'agent-mcp-laptop', mode: 'idle' },
    ]);
  });

  test('a write stamps the time the document was written so Follow can pick it up', () => {
    vi.useFakeTimers({ now: 1_700_000_000_000 });
    try {
      const { writer, calls } = recordingWriter();
      callerWritePresence(writer, brainCaller('usr_7km2xp9qa4ls', undefined), undefined).writing(
        'notes/plan',
      );
      expect(calls[0]).toMatchObject({
        kind: 'set',
        entry: { currentDoc: 'notes/plan', docTs: 1_700_000_000_000 },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  test('without a client name the agent-name header labels the agent', () => {
    const { writer, calls } = recordingWriter();
    const caller = brainCaller('usr_7km2xp9qa4ls', { 'openknowledge-session-name': 'cursor' });

    callerWritePresence(writer, caller, undefined).writing('a');

    expect(calls[0]).toMatchObject({
      kind: 'set',
      entry: { displayName: 'Cursor', icon: 'cursor', currentDoc: 'a' },
    });
  });

  test('an unlabelled caller with no client name shows as a generic agent', () => {
    const { writer, calls } = recordingWriter();
    const caller = brainCaller('usr_7km2xp9qa4ls', undefined);

    callerWritePresence(writer, caller, undefined).writing('a');

    expect(calls[0]).toMatchObject({
      kind: 'set',
      entry: { displayName: 'Agent', icon: 'bot' },
    });
  });
});

describe('writes that share one avatar', () => {
  test('the avatar stays writing until the last of its writes settles', () => {
    const { writer, calls } = recordingWriter();
    const agent = { displayName: 'Codex', clientName: 'codex' };
    const first = agentWritePresence(writer, 'agent-writer-shared', agent, 'usr_7km2xp9qa4ls');
    const second = agentWritePresence(writer, 'agent-writer-shared', agent, 'usr_7km2xp9qa4ls');

    first.writing('notes/a');
    second.writing('notes/b');
    first.settled();

    expect(calls.filter((call) => call.kind === 'mode')).toEqual([]);

    second.settled();

    expect(calls.filter((call) => call.kind === 'mode')).toEqual([
      { kind: 'mode', agentId: 'agent-writer-shared', mode: 'idle' },
    ]);
  });

  test('when one write settles first, the avatar shows the page a write is still on', () => {
    const { writer, calls } = recordingWriter();
    const agent = { displayName: 'Codex', clientName: 'codex' };
    const onA = agentWritePresence(writer, 'agent-writer-shared', agent, 'usr_7km2xp9qa4ls');
    const onB = agentWritePresence(writer, 'agent-writer-shared', agent, 'usr_7km2xp9qa4ls');

    onA.writing('notes/a');
    onB.writing('notes/b');
    onB.settled();

    expect(calls.at(-1)).toMatchObject({
      kind: 'set',
      entry: { currentDoc: 'notes/a', mode: 'writing' },
    });

    onA.settled();

    expect(calls.at(-1)).toEqual({ kind: 'mode', agentId: 'agent-writer-shared', mode: 'idle' });
  });
});

describe('callerWriteFlash', () => {
  test("an exec write's flash names the connection's presence and the caller's principal", () => {
    const caller = brainCaller('usr_7km2xp9qa4ls', { 'openknowledge-session-id': 'laptop' });

    expect(callerWriteFlash(caller)).toEqual({
      agentId: 'agent-mcp-laptop',
      principalId: 'usr_7km2xp9qa4ls',
    });
  });
});

describe('callerPresenceKey', () => {
  test('without a connection ID each member gets a stable key of their own', () => {
    const alice = callerPresenceKey(brainCaller('usr_7km2xp9qa4ls', undefined));
    const bob = callerPresenceKey(brainCaller('Q9rT2mWx8LpZ', undefined));
    expect(alice).toBe(callerPresenceKey(brainCaller('usr_7km2xp9qa4ls', undefined)));
    expect(alice).not.toBe(bob);
  });

  test.each([{ 'openknowledge-session-id': 'laptop' }, undefined])(
    'the key is never mistaken for a human principal (%o)',
    (headers) => {
      expect(
        isPresenceEligibleAgentId(callerPresenceKey(brainCaller('usr_7km2xp9qa4ls', headers))),
      ).toBe(true);
    },
  );
});

describe('callerSessionIdentity', () => {
  test('a client name with control characters and runs of spaces is recorded as one clean line', () => {
    const caller = brainCaller('usr_7km2xp9qa4ls', { 'openknowledge-session-id': 'laptop' });

    expect(callerSessionIdentity(caller, '  my\nclient\u0007  tool\t').clientName).toBe(
      'my client tool',
    );
  });

  test('a client name made only of control characters falls back to the caller identity', () => {
    const caller = brainCaller('usr_7km2xp9qa4ls', { 'openknowledge-session-id': 'laptop' });

    expect(callerSessionIdentity(caller, '\n\t').clientName).toBe(
      callerSessionIdentity(caller, undefined).clientName,
    );
  });
});

describe('the chat a write names', () => {
  const writer = (connectionType: 'desktop_acp_mcp' | 'local_mcp' | null) => ({
    ...brainCaller('person-1', { 'openknowledge-session-id': 'thread-7f3a' }),
    writer: {
      principalId: 'person-1',
      clientId: null,
      connectionType,
      sessionId: 'thread-7f3a',
      sessionName: 'Claude Code',
    },
  });

  test('a Desktop chat write carries its thread in the flash', () => {
    expect(callerWriteFlash(writer('desktop_acp_mcp'))).toMatchObject({ threadId: 'thread-7f3a' });
  });

  test.each([['local_mcp' as const], [null]])(
    'a %s write names no chat, whatever its session ID',
    (type) => {
      expect(callerWriteFlash(writer(type))).not.toHaveProperty('threadId');
    },
  );
});

describe('presence groups agents the way history groups contributors', () => {
  const omar = 'usr_7km2xp9qa4ls';
  const robert = 'usr_q9rt2mwx8lpz';

  function hostedRequest(
    principalId: string,
    signInSession: string,
    headers: Record<string, string> = {},
    mcpClientName = 'Claude Code',
  ) {
    const client = {
      id: 'claude-ai',
      via: 'cloud_mcp',
      mcpClientName,
      signIn: { resource: 'https://app.openknowledge.example/mcp', sessionId: signInSession },
    } as const;
    const resolved = resolveActor({ principalId, client, headers });
    if (resolved.kind !== 'actor') throw new Error(resolved.detail);
    return {
      ...brainCaller(principalId, headers, 'Omar', client, 'mcp', 'brain-1'),
      writer: resolved.actor,
    };
  }

  function stored(writer: WriterActor) {
    return {
      principalId: writer.principalId,
      actorClientId: writer.clientId,
      actorConnectionType: writer.connectionType,
      actorSessionId: writer.sessionId,
      actorSessionName: writer.sessionName,
    };
  }

  const historyContributor = (writer: WriterActor) => writeGroupKey(stored(writer));
  const historyAgentName = (writer: WriterActor) =>
    presentCredit({ kind: 'attributed', write: stored(writer) }, { personOf: () => undefined })
      .actor?.name;

  test("one person's agent signed in on two machines with no session ID is one avatar, as history credits one contributor", () => {
    const laptop = hostedRequest(omar, 'sign-in-laptop');
    const desktop = hostedRequest(omar, 'sign-in-desktop');

    expect(historyContributor(laptop.writer)).toBe(historyContributor(desktop.writer));
    expect(callerPresenceKey(laptop)).toBe(callerPresenceKey(desktop));
  });

  test.each([
    {
      case: 'two sign-ins with no session ID',
      a: hostedRequest(omar, 'sign-in-1'),
      b: hostedRequest(omar, 'sign-in-2'),
      together: true,
    },
    {
      case: 'one session ID under two agent names',
      a: hostedRequest(omar, 'sign-in-1', {
        'openknowledge-session-id': 'chat-1',
        'openknowledge-session-name': 'Claude Code',
      }),
      b: hostedRequest(omar, 'sign-in-2', {
        'openknowledge-session-id': 'chat-1',
        'openknowledge-session-name': 'Claude',
      }),
      together: true,
    },
    {
      case: 'two session IDs',
      a: hostedRequest(omar, 'sign-in-1', { 'openknowledge-session-id': 'chat-1' }),
      b: hostedRequest(omar, 'sign-in-1', { 'openknowledge-session-id': 'chat-2' }),
      together: false,
    },
    {
      case: 'two people sending one session ID',
      a: hostedRequest(omar, 'sign-in-1', { 'openknowledge-session-id': 'chat-1' }),
      b: hostedRequest(robert, 'sign-in-1', { 'openknowledge-session-id': 'chat-1' }),
      together: false,
    },
    {
      case: 'two agents with no session ID',
      a: hostedRequest(omar, 'sign-in-1', {}, 'Claude Code'),
      b: hostedRequest(omar, 'sign-in-1', {}, 'Codex'),
      together: false,
    },
  ])('$case: presence and history agree whether it is one agent', ({ a, b, together }) => {
    expect(historyContributor(a.writer) === historyContributor(b.writer)).toBe(together);
    expect(callerPresenceKey(a) === callerPresenceKey(b)).toBe(together);
  });

  test('a session name the request sends names the agent, as history names it, over the MCP client name', () => {
    const request = hostedRequest(omar, 'sign-in-1', {
      'openknowledge-session-name': 'Claude Code',
    });

    expect(historyAgentName(request.writer)).toBe('Claude Code');
    expect(callerSessionIdentity(request, 'codex-mcp-client').clientName).toBe('Claude Code');
  });

  test('with no session name the agent is named by its MCP client, as history names it', () => {
    const request = hostedRequest(omar, 'sign-in-1', {}, 'Codex');

    expect(historyAgentName(request.writer)).toBe('Codex');
    expect(callerSessionIdentity(request, undefined).clientName).toBe('Codex');
  });

  test("a write's flash, presence and avatar color share the avatar key", () => {
    const { writer, calls } = recordingWriter();
    const request = hostedRequest(omar, 'sign-in-1', { 'openknowledge-session-id': 'chat-1' });

    callerWritePresence(writer, request, undefined).writing('notes/plan');

    expect(calls[0]).toMatchObject({ kind: 'set', agentId: callerPresenceKey(request) });
    expect(callerWriteFlash(request).agentId).toBe(callerPresenceKey(request));
    expect(callerSessionIdentity(request, undefined).colorSeed).toBe(callerPresenceKey(request));
  });
});
