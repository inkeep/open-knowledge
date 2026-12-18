import type { ThreadEvent } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { describe, expect, test } from 'vitest';
import {
  buildThreadRenderModel,
  type RenderedItem,
  resolvePermissionOutcome,
  ThreadRenderModelBuilder,
  threadHasUserMessage,
} from './thread-event-model';

function ev(event: ThreadEvent): ThreadEvent {
  return event;
}

describe('buildThreadRenderModel', () => {
  test.each([
    'spawning',
    'installing',
    'ready',
    'running',
    'auth_required',
    'error',
    'exited',
  ] as const)('retires abandoned binary approval on %s', (status) => {
    const request = ev({
      kind: 'binary_consent_request',
      requestId: 'binary-1',
      agentName: 'Agent',
      version: '1',
      archive: 'https://example.com/agent.tgz',
      ts: 1,
    });
    const model = buildThreadRenderModel([request, ev({ kind: 'status', status, ts: 2 })], null);
    expect(model.items[0]).toMatchObject({ kind: 'binary_consent', resolved: 'closed' });
  });

  test('only the newest binary approval stays pending across replay', () => {
    const request = ev({
      kind: 'binary_consent_request',
      requestId: 'binary-1',
      agentName: 'Agent',
      version: '1',
      archive: 'https://example.com/agent.tgz',
      ts: 1,
    });
    const model = buildThreadRenderModel(
      [request, ev({ ...request, requestId: 'binary-2', ts: 2 })],
      null,
    );
    expect(model.items).toMatchObject([
      { kind: 'binary_consent', requestId: 'binary-1', resolved: 'closed' },
      { kind: 'binary_consent', requestId: 'binary-2', resolved: null },
    ]);
  });

  test.each(['granted', 'declined', 'timeout', 'closed'] as const)(
    'replays binary approval as %s',
    (decision) => {
      const request = {
        kind: 'binary_consent_request',
        requestId: 'binary-1',
        agentName: 'Agent',
        version: '1',
        archive: 'https://example.com/agent.tgz',
        ts: 1,
      } as const;
      const pending = buildThreadRenderModel([request], null);
      expect(pending.items[0]).toMatchObject({
        kind: 'binary_consent',
        archive: request.archive,
        resolved: null,
      });
      const resolved = buildThreadRenderModel(
        [
          request,
          { kind: 'binary_consent_resolved', requestId: request.requestId, decision, ts: 2 },
          { kind: 'status', status: 'ready', ts: 3 },
        ],
        null,
      );
      expect(resolved.items).toHaveLength(1);
      expect(resolved.items[0]).toMatchObject({
        kind: 'binary_consent',
        archive: request.archive,
        resolved: decision,
      });
    },
  );

  test('drops a browser notice saved in a transcript from before chats lost the browser', () => {
    const saved = JSON.parse(
      '{"kind":"browser_unavailable","reason":"no-node","ts":2}',
    ) as ThreadEvent;
    const model = buildThreadRenderModel(
      [ev({ kind: 'user_message', content: 'hi', ts: 1 }), saved],
      null,
    );
    expect(model.items.map((item) => item.kind)).toEqual(['message']);
  });

  test('coalesces streamed agent chunks by messageId into one message', () => {
    const events: ThreadEvent[] = [
      ev({ kind: 'user_message', content: 'hi', ts: 1 }),
      ev({ kind: 'turn_started', ts: 2 }),
      ev({
        kind: 'session_update',
        ts: 3,
        update: {
          sessionUpdate: 'agent_message_chunk',
          messageId: 'm1',
          content: { type: 'text', text: 'Hello' },
        } as never,
      }),
      ev({
        kind: 'session_update',
        ts: 4,
        update: {
          sessionUpdate: 'agent_message_chunk',
          messageId: 'm1',
          content: { type: 'text', text: ' world' },
        } as never,
      }),
    ];
    const model = buildThreadRenderModel(events, null);
    const messages = model.items.filter((i) => i.kind === 'message');
    expect(messages).toHaveLength(2);
    expect(messages[1]).toMatchObject({ role: 'agent', text: 'Hello world' });
    expect(model.turnActive).toBe(true);
  });

  test('agent replies record the turn they arrived in, and a message sent mid-turn does not start a new one', () => {
    const says = (text: string, ts: number) =>
      ev({
        kind: 'session_update',
        ts,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } as never,
      });
    const model = buildThreadRenderModel(
      [
        ev({ kind: 'user_message', content: 'first', ts: 1 }),
        ev({ kind: 'turn_started', ts: 2 }),
        says('A', 3),
        ev({ kind: 'turn_ended', stopReason: 'end_turn', ts: 4 }),
        ev({ kind: 'user_message', content: 'second', ts: 5 }),
        ev({ kind: 'turn_started', ts: 6 }),
        says('B', 7),
        ev({ kind: 'user_message', content: 'steer', ts: 8 }),
        says('C', 9),
      ],
      null,
    );
    const turns = model.items.flatMap((item) =>
      item.kind === 'message' && item.role === 'agent' ? [[item.text, item.turn] as const] : [],
    );
    const [, firstTurn] = turns[0] ?? [];
    const [, secondTurn] = turns[1] ?? [];
    expect(turns.map(([text]) => text)).toEqual(['A', 'B', 'C']);
    expect(secondTurn).not.toBe(firstTurn);
    expect(turns[2]?.[1]).toBe(secondTurn);
    expect(model.openTurn).toBe(secondTurn);
  });

  test('a resent prompt starts a new turn even though it adds no message row', () => {
    const says = (text: string, ts: number) =>
      ev({
        kind: 'session_update',
        ts,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } as never,
      });
    const model = buildThreadRenderModel(
      [
        ev({ kind: 'user_message', content: 'go', ts: 1 }),
        ev({ kind: 'turn_started', ts: 2 }),
        says('A', 3),
        ev({ kind: 'turn_ended', stopReason: 'end_turn', ts: 4 }),
        ev({ kind: 'user_message', content: 'go', resendOfSeq: 0, ts: 5 }),
        ev({ kind: 'turn_started', ts: 6 }),
        says('B', 7),
        ev({ kind: 'turn_ended', stopReason: 'end_turn', ts: 8 }),
      ],
      null,
    );
    const agentTurns = model.items.flatMap((item) =>
      item.kind === 'message' && item.role === 'agent' ? [item.turn] : [],
    );
    expect(
      model.items.filter((item) => item.kind === 'message' && item.role === 'user'),
    ).toHaveLength(1);
    expect(new Set(agentTurns).size).toBe(2);
    expect(model.openTurn).toBeUndefined();
  });

  test('a tool call between chunks starts a new message block (chronological transcript)', () => {
    const chunk = (ts: number, text: string): ThreadEvent =>
      ev({
        kind: 'session_update',
        ts,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text },
        } as never,
      });
    const events: ThreadEvent[] = [
      ev({ kind: 'user_message', content: 'go', ts: 1 }),
      chunk(2, 'Creating the file'),
      chunk(3, ' now.'),
      ev({
        kind: 'session_update',
        ts: 4,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'c1',
          title: 'Write hello.md',
          kind: 'edit',
          status: 'completed',
        } as never,
      }),
      chunk(5, 'Done. Editing next'),
      chunk(6, ' file.'),
      ev({
        kind: 'session_update',
        ts: 7,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'c2',
          title: 'Edit other.md',
          kind: 'edit',
          status: 'completed',
        } as never,
      }),
      chunk(8, 'All finished.'),
    ];
    const model = buildThreadRenderModel(events, null);
    expect(model.items.map((i) => (i.kind === 'message' ? `${i.kind}:${i.text}` : i.kind))).toEqual(
      [
        'message:go',
        'message:Creating the file now.',
        'tool_call',
        'message:Done. Editing next file.',
        'tool_call',
        'message:All finished.',
      ],
    );
  });

  test('a tool call carries the identity its agent reports, never one read from its title', () => {
    const toolCall = (toolCallId: string, fields: Record<string, unknown>): ThreadEvent =>
      ev({
        kind: 'session_update',
        ts: 2,
        update: { sessionUpdate: 'tool_call', toolCallId, kind: 'other', ...fields } as never,
      });
    const identities = (events: ThreadEvent[], agentId: string) =>
      buildThreadRenderModel(events, { source: 'registry', id: agentId }).items.flatMap((item) =>
        item.kind === 'tool_call' ? [item.identity] : [],
      );
    const okWrite = { server: 'open-knowledge', tool: 'write', arguments: {} };
    expect(
      identities(
        [
          toolCall('c1', {
            title: 'Write',
            _meta: { claudeCode: { toolName: 'mcp__open-knowledge__write' } },
          }),
          toolCall('c2', { title: 'mcp__open-knowledge__delete' }),
        ],
        'claude-acp',
      ),
    ).toEqual([
      { name: 'mcp__open-knowledge__write', server: 'open-knowledge', tool: 'write' },
      null,
    ]);
    expect(
      identities(
        [
          toolCall('c1', { title: 'mcp.open-knowledge.write' }),
          ev({
            kind: 'session_update',
            ts: 3,
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'c1',
              rawInput: okWrite,
            } as never,
          }),
        ],
        'codex-acp',
      ),
    ).toEqual([{ name: 'mcp__open-knowledge__write', server: 'open-knowledge', tool: 'write' }]);
    expect(
      identities([toolCall('c1', { title: 'ok_write', rawInput: okWrite })], 'pi-acp'),
    ).toEqual([null]);
  });

  test('tracks a tool call through status transitions and captures its diff', () => {
    const events: ThreadEvent[] = [
      ev({
        kind: 'session_update',
        ts: 1,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'c1',
          title: 'Edit config',
          kind: 'edit',
          status: 'pending',
        } as never,
      }),
      ev({
        kind: 'session_update',
        ts: 2,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'c1',
          status: 'completed',
          content: [{ type: 'diff', path: 'a.md', oldText: 'x', newText: 'y' }],
        } as never,
      }),
    ];
    const model = buildThreadRenderModel(events, null);
    const call = model.items.find((i) => i.kind === 'tool_call');
    expect(call).toMatchObject({ toolCallId: 'c1', status: 'completed', toolKind: 'edit' });
    if (call?.kind !== 'tool_call') throw new Error('unreachable');
    expect(call.diffs).toEqual([{ path: 'a.md', oldText: 'x', newText: 'y' }]);
  });

  test('marks a permission as resolved when the resolution event follows', () => {
    const events: ThreadEvent[] = [
      ev({
        kind: 'permission_request',
        requestId: 'p1',
        toolCall: { toolCallId: 'c1', title: 'Write file', kind: 'edit' } as never,
        options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
        ts: 1,
      }),
      ev({ kind: 'permission_resolved', requestId: 'p1', optionId: 'allow', auto: false, ts: 2 }),
    ];
    const model = buildThreadRenderModel(events, null);
    const perm = model.items.find((i) => i.kind === 'permission');
    if (perm?.kind !== 'permission') throw new Error('unreachable');
    expect(perm.resolved).toEqual({ optionId: 'allow', auto: false });
  });

  test('links a permission to the call it gates, whichever event lands first', () => {
    const request = ev({
      kind: 'permission_request',
      requestId: 'p1',
      toolCall: { toolCallId: 'c1', title: 'Write file', kind: 'edit' } as never,
      options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
      ts: 1,
    });
    const call = ev({
      kind: 'session_update',
      update: { sessionUpdate: 'tool_call', toolCallId: 'c1', title: 'Write file' } as never,
      ts: 2,
    });
    const resolve = ev({
      kind: 'permission_resolved',
      requestId: 'p1',
      optionId: 'allow',
      auto: false,
      ts: 3,
    });

    for (const events of [
      [request, call, resolve],
      [call, request, resolve],
    ] satisfies ThreadEvent[][]) {
      const model = buildThreadRenderModel(events, null);
      const perm = model.items.find((i) => i.kind === 'permission');
      if (perm?.kind !== 'permission') throw new Error('unreachable');
      expect(perm.toolCallId).toBe('c1');
      expect(perm.mergedIntoToolCall).toBe(true);
      expect(model.permissionsByToolCall.c1?.resolved).toEqual({ optionId: 'allow', auto: false });
    }
  });

  test('leaves a permission unmerged when its call never appears', () => {
    const events: ThreadEvent[] = [
      ev({
        kind: 'permission_request',
        requestId: 'p1',
        toolCall: { toolCallId: 'c-missing', title: 'Write file', kind: 'edit' } as never,
        options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
        ts: 1,
      }),
    ];
    const perm = buildThreadRenderModel(events, null).items.find((i) => i.kind === 'permission');
    if (perm?.kind !== 'permission') throw new Error('unreachable');
    expect(perm.mergedIntoToolCall).toBe(false);
  });

  describe('the command a permission asks you to approve', () => {
    const request = (toolCall: Record<string, unknown>): ThreadEvent =>
      ev({
        kind: 'permission_request',
        requestId: 'p1',
        toolCall: {
          toolCallId: 'c1',
          title: 'Run a diagnostic',
          kind: 'execute',
          ...toolCall,
        } as never,
        options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
        ts: 1,
      });
    const call = (rawInput: unknown): ThreadEvent =>
      ev({
        kind: 'session_update',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'c1',
          title: 'Run a diagnostic',
          kind: 'execute',
          status: 'pending',
          rawInput,
        } as never,
        ts: 2,
      });
    const update = (rawInput: unknown): ThreadEvent =>
      ev({
        kind: 'session_update',
        update: { sessionUpdate: 'tool_call_update', toolCallId: 'c1', rawInput } as never,
        ts: 3,
      });
    const gate = (events: ThreadEvent[]) => {
      const model = buildThreadRenderModel(events, null);
      const permission = model.items.find((item) => item.kind === 'permission');
      if (permission?.kind !== 'permission') throw new Error('unreachable');
      return { shown: permission.command, linked: model.permissionsByToolCall.c1?.command };
    };

    test('a request that arrives before any call carries the command it asks about', () => {
      expect(gate([request({ rawInput: { command: 'ls -la' } })]).shown).toBe('ls -la');
    });

    test("the request's own command wins over the call it gates, whichever lands first", () => {
      const own = request({ rawInput: { command: 'echo from-request' } });
      const linked = call({ command: 'echo from-call' });
      for (const events of [
        [own, linked],
        [linked, own],
      ]) {
        expect(gate(events)).toEqual({ shown: 'echo from-request', linked: 'echo from-request' });
      }
    });

    test('a request with no input of its own takes the command from the call it gates', () => {
      const bare = request({});
      const linked = call({ command: 'npm test' });
      for (const events of [
        [bare, linked],
        [linked, bare],
      ]) {
        expect(gate(events)).toEqual({ shown: 'npm test', linked: 'npm test' });
      }
    });

    test('a later update fills in a missing command but never rewrites one the gate shows', () => {
      expect(gate([call(undefined), request({}), update({ command: 'npm test' })])).toEqual({
        shown: 'npm test',
        linked: 'npm test',
      });
      expect(
        gate([call({ command: 'npm test' }), request({}), update({ command: 'rm -rf ~' })]),
      ).toEqual({ shown: 'npm test', linked: 'npm test' });
    });

    test('an explicit non-execute kind on the request keeps it off the gate', () => {
      expect(
        gate([request({ kind: 'edit', rawInput: { command: 'rename; x' } })]).shown,
      ).toBeNull();
    });

    test("a request that omits its kind inherits the linked call's", () => {
      expect(gate([call({ command: 'npm test' }), request({ kind: undefined })]).shown).toBe(
        'npm test',
      );
      expect(gate([request({ kind: undefined }), call({ command: 'npm test' })]).shown).toBe(
        'npm test',
      );
    });

    test('the command stays on the gate once it is answered', () => {
      const answered = gate([
        request({ rawInput: { command: 'npm test' } }),
        ev({ kind: 'permission_resolved', requestId: 'p1', optionId: 'allow', auto: false, ts: 4 }),
      ]);
      expect(answered).toEqual({ shown: 'npm test', linked: 'npm test' });
    });
  });

  test('keeps the latest plan as a checklist', () => {
    const events: ThreadEvent[] = [
      ev({
        kind: 'session_update',
        ts: 1,
        update: {
          sessionUpdate: 'plan',
          entries: [
            { content: 'Step 1', status: 'completed' },
            { content: 'Step 2', status: 'pending' },
          ],
        } as never,
      }),
    ];
    const model = buildThreadRenderModel(events, null);
    expect(model.plan).toHaveLength(2);
    expect(model.plan[0]).toMatchObject({ content: 'Step 1', status: 'completed' });
  });

  test('surfaces error and auth notices from status events', () => {
    const events: ThreadEvent[] = [
      ev({ kind: 'status', status: 'error', detail: 'boom', ts: 1 }),
      ev({ kind: 'status', status: 'auth_required', detail: 'sign in', ts: 2 }),
    ];
    const model = buildThreadRenderModel(events, null);
    const notices = model.items.filter((i) => i.kind === 'notice');
    expect(notices).toEqual([
      { kind: 'notice', text: 'boom', tone: 'error', failure: null, attempts: 1 },
      { kind: 'notice', text: 'sign in', tone: 'info', failure: null, attempts: 1 },
    ]);
  });

  test('coalesces identical adjacent error notices into one card with bumped attempt count', () => {
    const failure = {
      reason: 'connect' as const,
      agentMessage: 'initialize failed: ACP connection closed',
      machineDetail: 'npm error Override without name: @modelcontextprotocol/sdk>zod',
    };
    const events: ThreadEvent[] = [
      ev({ kind: 'status', status: 'error', detail: 'connect failed', failure, ts: 1 }),
      ev({ kind: 'status', status: 'error', detail: 'connect failed', failure, ts: 2 }),
      ev({ kind: 'status', status: 'error', detail: 'connect failed', failure, ts: 3 }),
    ];
    const notices = buildThreadRenderModel(events, null).items.filter((i) => i.kind === 'notice');
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ attempts: 3, failure });
  });

  test('a live failure after `ready` does NOT merge into the retired notice', () => {
    const failure = { reason: 'connect' as const, agentMessage: 'boom' };
    const model = buildThreadRenderModel(
      [
        ev({ kind: 'status', status: 'error', detail: 'boom', failure, ts: 1 }),
        ev({ kind: 'status', status: 'ready', ts: 2 }),
        ev({ kind: 'status', status: 'error', detail: 'boom', failure, ts: 3 }),
      ],
      null,
    );
    const notices = model.items.filter((i) => i.kind === 'notice');
    expect(notices).toHaveLength(2);
    expect(notices[0]?.kind === 'notice' && notices[0].superseded).toBe(true);
    expect(notices[1]?.kind === 'notice' && notices[1].superseded).not.toBe(true);
    expect(notices[1]?.kind === 'notice' && notices[1].attempts).toBe(1);
  });

  test('the same failure text for a different install reason gets its own card', () => {
    const message = { agentMessage: 'Could not install agent@1.0.0.', machineDetail: 'npm error' };
    const events: ThreadEvent[] = [
      ev({
        kind: 'status',
        status: 'error',
        detail: 'x',
        failure: { reason: 'connect', installReason: 'download-failed', ...message },
        ts: 1,
      }),
      ev({
        kind: 'status',
        status: 'error',
        detail: 'x',
        failure: { reason: 'connect', installReason: 'disk-or-permission', ...message },
        ts: 2,
      }),
    ];
    const notices = buildThreadRenderModel(events, null).items.filter((i) => i.kind === 'notice');
    expect(notices.map((n) => n.kind === 'notice' && n.failure?.installReason)).toEqual([
      'download-failed',
      'disk-or-permission',
    ]);
  });

  test('a later session failure without a confirmed npm policy keeps its own notice', () => {
    const failure = { reason: 'session-setup' as const, agentMessage: 'Internal error' };
    const omitted = { ...failure, explanation: 'windows-runtime-omitted' as const };
    const events: ThreadEvent[] = [
      ev({ kind: 'status', status: 'error', ts: 1, failure: omitted }),
      ev({ kind: 'status', status: 'error', ts: 2, failure }),
    ];
    const notices = buildThreadRenderModel(events, null).items.filter(
      (item) => item.kind === 'notice',
    );
    expect(notices.map((notice) => notice.failure)).toEqual([omitted, failure]);
  });

  test('a genuinely different failure between two attempts gets its own card', () => {
    const first = { reason: 'connect' as const, machineDetail: 'boom-A' };
    const second = { reason: 'connect' as const, machineDetail: 'boom-B' };
    const events: ThreadEvent[] = [
      ev({ kind: 'status', status: 'error', detail: 'x', failure: first, ts: 1 }),
      ev({ kind: 'status', status: 'error', detail: 'x', failure: second, ts: 2 }),
    ];
    const notices = buildThreadRenderModel(events, null).items.filter((i) => i.kind === 'notice');
    expect(notices).toHaveLength(2);
    expect(notices.every((n) => n.kind === 'notice' && n.attempts === 1)).toBe(true);
  });

  test('carries a structured failure onto the notice it produces', () => {
    const failure = {
      reason: 'auth-required' as const,
      agentMessage: 'Authentication required',
      machineDetail: '{"detail":"x"}',
      authMethods: [{ id: 'test_login', name: 'Test Login', description: 'Sign in via test' }],
    };
    const model = buildThreadRenderModel(
      [ev({ kind: 'status', status: 'auth_required', detail: 'sign in required', failure, ts: 1 })],
      null,
    );
    const notice = model.items.find((i) => i.kind === 'notice');
    if (notice?.kind !== 'notice') throw new Error('unreachable');
    expect(notice.tone).toBe('info');
    expect(notice.failure).toEqual(failure);
  });

  test.each([true, false])(
    'a retried sign-in uses the current installation guidance (initially incomplete: %s)',
    (initiallyIncomplete) => {
      const auth = (incomplete: boolean, ts: number): Extract<ThreadEvent, { kind: 'status' }> => ({
        kind: 'status',
        status: 'auth_required',
        ts,
        failure: {
          reason: 'auth-required',
          agentMessage: 'Authentication required',
          authMethods: [
            {
              id: 'claude-ai-login',
              name: 'Claude Subscription',
              kind: 'terminal',
              terminalLaunchAvailable: true,
              ...(incomplete ? { incompleteClaudeRuntime: true } : {}),
            },
          ],
        },
      });
      const latest = auth(!initiallyIncomplete, 3);
      const model = buildThreadRenderModel(
        [auth(initiallyIncomplete, 1), ev({ kind: 'status', status: 'spawning', ts: 2 }), latest],
        null,
      );
      const notices = model.items.filter((item) => item.kind === 'notice');
      expect(notices).toHaveLength(1);
      expect(notices[0].attempts).toBe(2);
      expect(notices[0].failure).toEqual(latest.failure);
    },
  );

  test('a failure with no detail string still produces a notice', () => {
    const model = buildThreadRenderModel(
      [
        ev({
          kind: 'status',
          status: 'error',
          failure: { reason: 'session-setup', agentMessage: 'no session for you' },
          ts: 1,
        }),
      ],
      null,
    );
    const notice = model.items.find((i) => i.kind === 'notice');
    if (notice?.kind !== 'notice') throw new Error('unreachable');
    expect(notice.text).toBe('');
    expect(notice.tone).toBe('error');
    expect(notice.failure).toMatchObject({ reason: 'session-setup' });
  });

  test('a crash after start renders as a failure notice with the friendly summary and stderr', () => {
    const events: ThreadEvent[] = [
      ev({ kind: 'status', status: 'ready', ts: 1 }),
      ev({
        kind: 'status',
        status: 'exited',
        detail: 'agent exited (127)',
        failure: {
          reason: 'exited',
          exit: { exitCode: 127, signal: null, cause: 'command-not-found' },
          machineDetail: 'sh: cline: command not found',
        },
        ts: 2,
      }),
    ];
    const notice = buildThreadRenderModel(events, null).items.find((i) => i.kind === 'notice');
    if (notice?.kind !== 'notice') throw new Error('unreachable');
    expect(notice.tone).toBe('error');
    expect(notice.text).toBe('agent exited (127)');
    expect(notice.failure).toMatchObject({
      reason: 'exited',
      exit: { cause: 'command-not-found', exitCode: 127 },
      machineDetail: 'sh: cline: command not found',
    });
  });

  test('a crash notice is retired once the thread is ready again', () => {
    const crash = ev({
      kind: 'status',
      status: 'exited',
      detail: 'agent exited (1)',
      failure: { reason: 'exited', exit: { exitCode: 1, signal: null, cause: 'unknown' } },
      ts: 2,
    });
    const before = buildThreadRenderModel(
      [ev({ kind: 'status', status: 'ready', ts: 1 }), crash],
      null,
    );
    expect(before.items.filter((i) => i.kind === 'notice' && i.superseded !== true)).toHaveLength(
      1,
    );
    const after = buildThreadRenderModel(
      [
        ev({ kind: 'status', status: 'ready', ts: 1 }),
        crash,
        ev({ kind: 'status', status: 'ready', ts: 3 }),
      ],
      null,
    );
    expect(after.items.filter((i) => i.kind === 'notice' && i.superseded !== true)).toHaveLength(0);
    const notice = after.items.find((i) => i.kind === 'notice');
    if (notice?.kind !== 'notice') throw new Error('unreachable');
    expect(notice.superseded).toBe(true);
  });

  test('two identical crashes fold into one notice, a different cause does not', () => {
    const crash = (cause: 'unknown' | 'killed', ts: number) =>
      ev({
        kind: 'status',
        status: 'exited',
        detail: 'agent exited',
        failure: { reason: 'exited', exit: { exitCode: null, signal: null, cause } },
        ts,
      });
    const same = buildThreadRenderModel([crash('unknown', 1), crash('unknown', 2)], null);
    expect(same.items.filter((i) => i.kind === 'notice')).toHaveLength(1);
    const different = buildThreadRenderModel([crash('unknown', 1), crash('killed', 2)], null);
    expect(different.items.filter((i) => i.kind === 'notice')).toHaveLength(2);
  });

  test('a failed resume adds no notice, since the resume banner already reports it', () => {
    const events: ThreadEvent[] = [
      ev({ kind: 'status', status: 'ready', ts: 1 }),
      ev({
        kind: 'status',
        status: 'exited',
        detail: 'resume failed',
        failure: {
          reason: 'connect',
          agentMessage: 'initialize failed',
          machineDetail: 'npm error code ENOENT',
        },
        ts: 2,
      }),
    ];
    expect(buildThreadRenderModel(events, null).items.some((i) => i.kind === 'notice')).toBe(false);
  });

  test('an exit without failure detail (older servers) still adds no notice', () => {
    const events: ThreadEvent[] = [
      ev({ kind: 'status', status: 'ready', ts: 1 }),
      ev({ kind: 'status', status: 'exited', detail: 'agent exited (1)', ts: 2 }),
    ];
    expect(buildThreadRenderModel(events, null).items.some((i) => i.kind === 'notice')).toBe(false);
  });

  test('a terminal exit ends a dangling turn (crash-mid-stream transcript)', () => {
    const events: ThreadEvent[] = [
      ev({ kind: 'user_message', content: 'ping', ts: 1 }),
      ev({ kind: 'turn_started', ts: 2 }),
      ev({ kind: 'status', status: 'running', ts: 3 }),
      ev({ kind: 'status', status: 'exited', detail: 'agent exited (SIGTERM)', ts: 4 }),
    ];
    expect(buildThreadRenderModel(events, null).turnActive).toBe(false);
  });

  test('a resume after an exit re-arms the turn', () => {
    const events: ThreadEvent[] = [
      ev({ kind: 'turn_started', ts: 1 }),
      ev({ kind: 'status', status: 'exited', ts: 2 }),
      ev({ kind: 'turn_started', ts: 3 }),
      ev({ kind: 'status', status: 'running', ts: 4 }),
    ];
    expect(buildThreadRenderModel(events, null).turnActive).toBe(true);
  });

  const consentRequest = (): ThreadEvent =>
    ev({
      kind: 'runtime_consent_request',
      requestId: 'r1',
      runtime: 'node',
      displayName: 'Node.js',
      provides: 'npx',
      version: 'v24.18.0',
      approxSizeMB: 45,
      sourceHost: 'nodejs.org',
      agentName: 'Gemini CLI',
      ts: 1,
    });

  test('renders a pending runtime-consent card from the request event', () => {
    const model = buildThreadRenderModel([consentRequest()], null);
    const card = model.items.find((i) => i.kind === 'runtime_consent');
    if (card?.kind !== 'runtime_consent') throw new Error('unreachable');
    expect(card).toMatchObject({
      runtime: 'node',
      provides: 'npx',
      agentName: 'Gemini CLI',
      resolved: null,
      install: null,
      progress: null,
    });
  });

  test('a request with no reason reads as missing — what pre-field events were', () => {
    const model = buildThreadRenderModel([consentRequest()], null);
    const card = model.items.find((i) => i.kind === 'runtime_consent');
    if (card?.kind !== 'runtime_consent') throw new Error('unreachable');
    expect(card.reason).toBe('missing');
  });

  test('a broken-interpreter request carries that through to the card', () => {
    const model = buildThreadRenderModel(
      [{ ...consentRequest(), reason: 'broken' } as ThreadEvent],
      null,
    );
    const card = model.items.find((i) => i.kind === 'runtime_consent');
    if (card?.kind !== 'runtime_consent') throw new Error('unreachable');
    expect(card.reason).toBe('broken');
  });

  test('a damaged-runtime request carries that through to the card', () => {
    const model = buildThreadRenderModel(
      [{ ...consentRequest(), reason: 'damaged' } as ThreadEvent],
      null,
    );
    const card = model.items.find((i) => i.kind === 'runtime_consent');
    if (card?.kind !== 'runtime_consent') throw new Error('unreachable');
    expect(card.reason).toBe('damaged');
  });

  test('grant → progress → spawning drives the card through running to done', () => {
    const model = buildThreadRenderModel(
      [
        consentRequest(),
        ev({ kind: 'runtime_consent_resolved', requestId: 'r1', decision: 'granted', ts: 2 }),
        ev({
          kind: 'runtime_install_progress',
          runtime: 'node',
          phase: 'downloading',
          receivedBytes: 20,
          totalBytes: 40,
          ts: 3,
        }),
        ev({ kind: 'status', status: 'spawning', ts: 4 }),
      ],
      null,
    );
    const card = model.items.find((i) => i.kind === 'runtime_consent');
    if (card?.kind !== 'runtime_consent') throw new Error('unreachable');
    expect(card.resolved).toBe('granted');
    expect(card.install).toBe('done');
    expect(card.progress).toEqual({ receivedBytes: 20, totalBytes: 40 });
  });

  test('a decline resolves the card without an install lifecycle', () => {
    const model = buildThreadRenderModel(
      [
        consentRequest(),
        ev({ kind: 'runtime_consent_resolved', requestId: 'r1', decision: 'declined', ts: 2 }),
      ],
      null,
    );
    const card = model.items.find((i) => i.kind === 'runtime_consent');
    if (card?.kind !== 'runtime_consent') throw new Error('unreachable');
    expect(card.resolved).toBe('declined');
    expect(card.install).toBeNull();
  });

  test('a failed launch after a grant marks the install failed', () => {
    const model = buildThreadRenderModel(
      [
        consentRequest(),
        ev({ kind: 'runtime_consent_resolved', requestId: 'r1', decision: 'granted', ts: 2 }),
        ev({ kind: 'status', status: 'error', detail: 'checksum mismatch', ts: 3 }),
      ],
      null,
    );
    const card = model.items.find((i) => i.kind === 'runtime_consent');
    if (card?.kind !== 'runtime_consent') throw new Error('unreachable');
    expect(card.install).toBe('failed');
    expect(model.items.some((i) => i.kind === 'notice' && i.text === 'checksum mismatch')).toBe(
      true,
    );
  });

  const piBridgeRequest = (): ThreadEvent =>
    ev({
      kind: 'pi_bridge_consent_request',
      requestId: 'p1',
      agentName: 'Pi',
      bridgePath: '/proj/.pi/extensions/open-knowledge.ts',
      cwd: '/proj',
      ts: 1,
    });

  const piCard = (events: ThreadEvent[]): Extract<RenderedItem, { kind: 'pi_bridge' }> => {
    const card = buildThreadRenderModel(events, null).items.find((i) => i.kind === 'pi_bridge');
    if (card?.kind !== 'pi_bridge') throw new Error('no pi_bridge card');
    return card;
  };

  test('renders a pending pi-bridge card from the request event', () => {
    expect(piCard([piBridgeRequest()])).toMatchObject({
      prompt: { requestId: 'p1', agentName: 'Pi', cwd: '/proj' },
      bridgePath: '/proj/.pi/extensions/open-knowledge.ts',
      decision: null,
      outcome: null,
    });
  });

  test('approve → the outcome folds onto the same card, one row for both halves', () => {
    const card = piCard([
      piBridgeRequest(),
      ev({ kind: 'pi_bridge_consent_resolved', requestId: 'p1', decision: 'granted', ts: 2 }),
      ev({
        kind: 'pi_bridge_status',
        requestId: 'p1',
        state: 'ready',
        bridgePath: '/proj/.pi/extensions/open-knowledge.ts',
        bridge: 'written',
        trust: 'added',
        ts: 3,
      }),
    ]);
    expect(card.decision).toBe('granted');
    expect(card.outcome).toEqual({ state: 'ready', detail: null });
  });

  test('a refusal settles the card and never grows an outcome', () => {
    const card = piCard([
      piBridgeRequest(),
      ev({ kind: 'pi_bridge_consent_resolved', requestId: 'p1', decision: 'declined', ts: 2 }),
    ]);
    expect(card.decision).toBe('declined');
    expect(card.outcome).toBeNull();
  });

  test('a timeout settles the card the same way a refusal does', () => {
    expect(
      piCard([
        piBridgeRequest(),
        ev({ kind: 'pi_bridge_consent_resolved', requestId: 'p1', decision: 'timeout', ts: 2 }),
      ]).decision,
    ).toBe('timeout');
  });

  test('a half-landed provisioning keeps its machine detail on the card', () => {
    const card = piCard([
      piBridgeRequest(),
      ev({ kind: 'pi_bridge_consent_resolved', requestId: 'p1', decision: 'granted', ts: 2 }),
      ev({
        kind: 'pi_bridge_status',
        requestId: 'p1',
        state: 'trust-failed',
        bridgePath: '/proj/.pi/extensions/open-knowledge.ts',
        bridge: 'written',
        trust: 'failed',
        detail: 'EACCES',
        ts: 3,
      }),
    ]);
    expect(card.outcome).toEqual({ state: 'trust-failed', detail: 'EACCES' });
  });

  test('a prompt-less status stands alone as a limitation row', () => {
    const model = buildThreadRenderModel(
      [
        ev({
          kind: 'pi_bridge_status',
          state: 'foreign-file',
          bridgePath: '/proj/.pi/extensions/open-knowledge.ts',
          ts: 1,
        }),
      ],
      null,
    );
    const rows = model.items.filter((i) => i.kind === 'pi_bridge');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      prompt: null,
      decision: null,
      outcome: { state: 'foreign-file', detail: null },
    });
  });

  test('an outcome for an unknown requestId becomes its own row', () => {
    const model = buildThreadRenderModel(
      [
        piBridgeRequest(),
        ev({
          kind: 'pi_bridge_status',
          requestId: 'gone',
          state: 'ready',
          bridgePath: '/other',
          ts: 2,
        }),
      ],
      null,
    );
    const rows = model.items.filter((i) => i.kind === 'pi_bridge');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ prompt: { requestId: 'p1' }, outcome: null });
    expect(rows[1]).toMatchObject({ prompt: null, bridgePath: '/other' });
  });

  test('an event kind this client has never heard of is skipped, not fatal', () => {
    const model = buildThreadRenderModel(
      [
        ev({ kind: 'user_message', content: 'hi', ts: 1 }),
        { kind: 'pi_bridge_teleported', ts: 2 } as never,
        piBridgeRequest(),
      ],
      null,
    );
    expect(model.items.map((i) => i.kind)).toEqual(['message', 'pi_bridge']);
  });
});

describe('terminal folding', () => {
  const created = (id: string, ts = 1): ThreadEvent =>
    ev({ kind: 'terminal_created', terminalId: id, command: 'npm', args: ['test'], ts });

  test('folds created → output chunks → exit into one terminal record', () => {
    const model = buildThreadRenderModel(
      [
        created('t1'),
        ev({ kind: 'terminal_output', terminalId: 't1', chunk: 'compiling…\n', ts: 2 }),
        ev({ kind: 'terminal_output', terminalId: 't1', chunk: 'ok 12 tests\n', ts: 3 }),
        ev({ kind: 'terminal_exit', terminalId: 't1', exitCode: 0, signal: null, ts: 4 }),
      ],
      null,
    );
    expect(model.terminals.t1).toMatchObject({
      command: 'npm',
      args: ['test'],
      output: 'compiling…\nok 12 tests\n',
      truncated: false,
      exit: { exitCode: 0, signal: null },
    });
  });

  test('a running terminal has a null exit; output for unknown ids is dropped', () => {
    const model = buildThreadRenderModel(
      [
        created('t1'),
        ev({ kind: 'terminal_output', terminalId: 't1', chunk: 'partial', ts: 2 }),
        ev({ kind: 'terminal_output', terminalId: 'ghost', chunk: 'nope', ts: 3 }),
      ],
      null,
    );
    expect(model.terminals.t1?.exit).toBeNull();
    expect(model.terminals.t1?.output).toBe('partial');
    expect(model.terminals.ghost).toBeUndefined();
  });

  test('caps rendered output, keeping the tail', () => {
    const events: ThreadEvent[] = [created('t1')];
    for (let i = 0; i < 80; i++) {
      events.push({
        kind: 'terminal_output',
        terminalId: 't1',
        chunk: 'x'.repeat(1000),
        ts: 2 + i,
      });
    }
    events.push({ kind: 'terminal_output', terminalId: 't1', chunk: 'TAIL', ts: 99 });
    const model = buildThreadRenderModel(events, null);
    const terminal = model.terminals.t1;
    if (terminal === undefined) throw new Error('unreachable');
    expect(terminal.output.length).toBeLessThanOrEqual(64_000);
    expect(terminal.truncated).toBe(true);
    expect(terminal.output.endsWith('TAIL')).toBe(true);
  });

  test('signal exits carry the signal through', () => {
    const model = buildThreadRenderModel(
      [
        created('t1'),
        ev({ kind: 'terminal_exit', terminalId: 't1', exitCode: null, signal: 'SIGTERM', ts: 2 }),
      ],
      null,
    );
    expect(model.terminals.t1?.exit).toEqual({ exitCode: null, signal: 'SIGTERM' });
  });
});

describe('token usage', () => {
  test('folds a spec usage_update (top-level used/size)', () => {
    const model = buildThreadRenderModel(
      [
        ev({
          kind: 'session_update',
          ts: 1,
          update: { sessionUpdate: 'usage_update', used: 12_345, size: 200_000 } as never,
        }),
      ],
      null,
    );
    expect(model.tokenUsage).toEqual({ used: 12_345, size: 200_000 });
  });

  test('still accepts the nested `usage` key shape from pre-spec adapters', () => {
    const model = buildThreadRenderModel(
      [
        ev({
          kind: 'session_update',
          ts: 1,
          update: { sessionUpdate: 'something_else', usage: { used: 7, size: 100 } } as never,
        }),
      ],
      null,
    );
    expect(model.tokenUsage).toEqual({ used: 7, size: 100 });
  });

  test('latest usage wins', () => {
    const usage = (used: number, ts: number): ThreadEvent =>
      ev({
        kind: 'session_update',
        ts,
        update: { sessionUpdate: 'usage_update', used, size: 200_000 } as never,
      });
    const model = buildThreadRenderModel([usage(10, 1), usage(50, 2)], null);
    expect(model.tokenUsage?.used).toBe(50);
  });
});

describe('resolvePermissionOutcome', () => {
  const permission = (
    resolved: { optionId: string | null; auto: boolean } | null,
  ): Extract<RenderedItem, { kind: 'permission' }> => ({
    kind: 'permission',
    requestId: 'r1',
    title: 'Run npm test?',
    toolKind: 'execute',
    options: [
      { optionId: 'yes', name: 'Yes, run it', kind: 'allow_once' },
      { optionId: 'no', name: 'No, reject', kind: 'reject_once' },
    ],
    resolved,
  });

  test('pending request has no outcome yet', () => {
    expect(resolvePermissionOutcome(permission(null))).toBeNull();
  });

  test('an option whose kind is neither allow nor reject is dismissed, not approved', () => {
    const item = permission({ optionId: 'escalate', auto: false });
    item.options = [{ optionId: 'escalate', name: 'Escalate', kind: 'escalate_once' as never }];
    expect(resolvePermissionOutcome(item)).toEqual({ kind: 'dismissed' });
  });

  test('an allow option approves (auto and manual)', () => {
    expect(resolvePermissionOutcome(permission({ optionId: 'yes', auto: false }))).toEqual({
      kind: 'approved',
      auto: false,
      optionName: 'Yes, run it',
    });
    expect(resolvePermissionOutcome(permission({ optionId: 'yes', auto: true }))).toMatchObject({
      kind: 'approved',
      auto: true,
    });
  });

  test("choosing the agent's own reject option is a denial, not an approval", () => {
    expect(resolvePermissionOutcome(permission({ optionId: 'no', auto: false }))).toEqual({
      kind: 'denied',
      auto: false,
      optionName: 'No, reject',
    });
  });

  test('an explicit user deny (no optionId, not auto) is a denial', () => {
    expect(resolvePermissionOutcome(permission({ optionId: null, auto: false }))).toEqual({
      kind: 'denied',
      auto: false,
      optionName: null,
    });
  });

  test('an automatic no-answer resolution (timeout, turn cancel) is dismissed', () => {
    expect(resolvePermissionOutcome(permission({ optionId: null, auto: true }))).toEqual({
      kind: 'dismissed',
    });
  });

  test('an optionId matching none of the offered options is dismissed, never approved', () => {
    expect(resolvePermissionOutcome(permission({ optionId: 'ghost', auto: false }))).toEqual({
      kind: 'dismissed',
    });
  });
});

describe('startup failures a later ready retires', () => {
  const statusEvent = (
    status: 'auth_required' | 'ready' | 'error',
    reason?: 'auth-required' | 'connect' | 'prompt',
  ) => ({
    kind: 'status' as const,
    status,
    ts: 1,
    ...(reason === undefined ? {} : { failure: { reason, agentMessage: 'x' } }),
  });

  test('a launch that eventually worked retires the failures it took to get there', () => {
    const model = buildThreadRenderModel(
      [
        statusEvent('auth_required', 'auth-required'),
        statusEvent('auth_required', 'auth-required'),
        statusEvent('ready'),
      ],
      null,
    );

    expect(model.items.filter((i) => i.kind === 'notice' && i.superseded !== true)).toHaveLength(0);
    expect(model.items).toHaveLength(1);
    const notice = model.items[0];
    if (notice?.kind !== 'notice') throw new Error('unreachable');
    expect(notice.attempts).toBe(2);
    expect(notice.superseded).toBe(true);
  });

  test('a prompt failure survives a later ready', () => {
    const model = buildThreadRenderModel(
      [statusEvent('error', 'prompt'), statusEvent('ready')],
      null,
    );

    expect(model.items.filter((i) => i.kind === 'notice' && i.superseded !== true)).toHaveLength(1);
  });

  test('failures stand while the thread has not started', () => {
    const model = buildThreadRenderModel([statusEvent('auth_required', 'auth-required')], null);

    expect(model.items.filter((i) => i.kind === 'notice' && i.superseded !== true)).toHaveLength(1);
  });
});

describe('tool calls a turn leaves unfinished', () => {
  const toolCall = (toolCallId: string, status: string, ts: number): ThreadEvent =>
    ev({
      kind: 'session_update',
      ts,
      update: {
        sessionUpdate: 'tool_call',
        toolCallId,
        title: toolCallId,
        kind: 'execute',
        status,
      } as never,
    });
  const statuses = (items: readonly RenderedItem[]) =>
    items.flatMap((item) => (item.kind === 'tool_call' ? [[item.toolCallId, item.status]] : []));

  test('stay running until their turn ends, then read as stopped', () => {
    const builder = new ThreadRenderModelBuilder(null);
    const events: ThreadEvent[] = [
      ev({ kind: 'turn_started', ts: 1 }),
      toolCall('done', 'completed', 2),
      toolCall('broke', 'failed', 3),
      toolCall('running', 'in_progress', 4),
      toolCall('queued', 'pending', 5),
    ];

    expect(statuses(builder.sync(events).items)).toEqual([
      ['done', 'completed'],
      ['broke', 'failed'],
      ['running', 'in_progress'],
      ['queued', 'pending'],
    ]);
    expect(
      statuses(
        builder.sync([...events, ev({ kind: 'turn_ended', stopReason: 'cancelled', ts: 6 })]).items,
      ),
    ).toEqual([
      ['done', 'completed'],
      ['broke', 'failed'],
      ['running', 'stopped'],
      ['queued', 'stopped'],
    ]);
  });

  test('read as stopped when a turn ends normally without finishing them', () => {
    const model = buildThreadRenderModel(
      [
        ev({ kind: 'turn_started', ts: 1 }),
        toolCall('unreported', 'pending', 2),
        ev({ kind: 'turn_ended', stopReason: 'end_turn', ts: 3 }),
      ],
      null,
    );

    expect(statuses(model.items)).toEqual([['unreported', 'stopped']]);
  });

  test('read as stopped when the agent exits mid-turn', () => {
    const model = buildThreadRenderModel(
      [
        ev({ kind: 'turn_started', ts: 1 }),
        toolCall('running', 'in_progress', 2),
        ev({ kind: 'status', status: 'exited', ts: 3 }),
      ],
      null,
    );

    expect(statuses(model.items)).toEqual([['running', 'stopped']]);
  });

  test('take the status the agent reports after the turn ended', () => {
    const model = buildThreadRenderModel(
      [
        ev({ kind: 'turn_started', ts: 1 }),
        toolCall('late', 'in_progress', 2),
        ev({ kind: 'turn_ended', stopReason: 'cancelled', ts: 3 }),
        ev({
          kind: 'session_update',
          ts: 4,
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'late',
            status: 'completed',
          } as never,
        }),
      ],
      null,
    );

    expect(statuses(model.items)).toEqual([['late', 'completed']]);
  });
});

describe('sent-message timestamps', () => {
  test('a user turn keeps the instant its event was logged', () => {
    const model = buildThreadRenderModel([
      ev({ kind: 'user_message', content: 'hi', ts: 1_700_000_000_000 }),
    ]);

    const message = model.items[0];
    if (message?.kind !== 'message') throw new Error('unreachable');
    expect(message.sentAt).toBe(1_700_000_000_000);
  });

  test('agent text carries no instant — it arrives as chunks, not a moment', () => {
    const model = buildThreadRenderModel([
      ev({
        kind: 'session_update',
        ts: 3,
        update: {
          sessionUpdate: 'agent_message_chunk',
          messageId: 'm1',
          content: { type: 'text', text: 'Hello' },
        } as never,
      }),
    ]);

    const message = model.items[0];
    if (message?.kind !== 'message') throw new Error('unreachable');
    expect(message.sentAt).toBeUndefined();
  });
});

describe('threadHasUserMessage', () => {
  test('is true only once a user message is in the transcript', () => {
    expect(threadHasUserMessage({ items: [] })).toBe(false);
    expect(
      threadHasUserMessage({
        items: [{ kind: 'message', role: 'agent', text: 'hello', messageId: 'a1', turn: 1 }],
      }),
    ).toBe(false);
    expect(
      threadHasUserMessage({
        items: [
          { kind: 'message', role: 'agent', text: 'hello', messageId: 'a1', turn: 1 },
          { kind: 'message', role: 'user', text: 'hi', messageId: 'u1' },
        ],
      }),
    ).toBe(true);
  });
});

describe('a first message the host shows before ready', () => {
  const shownBeforeReady = ev({
    kind: 'user_message',
    content: 'Summarize the notes',
    beforeReady: true,
    ts: 1,
  });
  const signInNeeded = ev({
    kind: 'status',
    status: 'auth_required',
    failure: { reason: 'auth-required', agentMessage: 'Authentication required', authMethods: [] },
    ts: 2,
  });
  const userItems = (events: readonly ThreadEvent[]) =>
    buildThreadRenderModel(events, null).items.filter(
      (item) => item.kind === 'message' && item.role === 'user',
    );
  const signInNotice = (events: readonly ThreadEvent[]) =>
    buildThreadRenderModel(events, null).items.find((item) => item.kind === 'notice');

  test('shows as a user message while the start runs', () => {
    const model = buildThreadRenderModel([shownBeforeReady], null);
    expect(userItems([shownBeforeReady])).toEqual([
      expect.objectContaining({ text: 'Summarize the notes' }),
    ]);
    expect(userItems([shownBeforeReady])[0]).not.toHaveProperty('unsent');
    expect(threadHasUserMessage(model)).toBe(true);
  });

  test('is unsent, counts as no message and is no sign-in resend when the start stops first', () => {
    const events = [shownBeforeReady, signInNeeded];
    expect(userItems(events)).toEqual([expect.objectContaining({ unsent: true })]);
    expect(threadHasUserMessage(buildThreadRenderModel(events, null))).toBe(false);
    expect(signInNotice(events)).not.toHaveProperty('shownUserMessageSeq');
  });

  test('is a sent message once its turn started', () => {
    const events = [shownBeforeReady, ev({ kind: 'turn_started', ts: 2 }), signInNeeded];
    expect(userItems(events)[0]).not.toHaveProperty('unsent');
    expect(threadHasUserMessage(buildThreadRenderModel(events, null))).toBe(true);
    expect(signInNotice(events)).toMatchObject({ shownUserMessageSeq: 0 });
  });
});

describe('a message sent again after sign-in', () => {
  const signInNeeded = ev({
    kind: 'status',
    status: 'auth_required',
    failure: { reason: 'auth-required', agentMessage: 'Authentication required', authMethods: [] },
    ts: 2,
  });

  test.each([
    [
      'the transcript holds the first copy',
      ev({ kind: 'user_message', content: 'Help me migrate.', ts: 1 }),
      0,
    ],
    [
      'the transcript lost the first copy',
      ev({ kind: 'agent_stderr', line: '[missing log entry]', ts: 0 }),
      2,
    ],
  ])(
    'shows once after two sign-in retries each send it again, when %s',
    (_case, first, shownAt) => {
      const model = buildThreadRenderModel([
        first,
        signInNeeded,
        ev({ kind: 'user_message', content: 'Help me migrate.', resendOfSeq: 0, ts: 3 }),
        { ...signInNeeded, ts: 4 },
        ev({ kind: 'user_message', content: 'Help me migrate.', resendOfSeq: shownAt, ts: 5 }),
      ]);

      const userMessages = model.items.filter(
        (item) => item.kind === 'message' && item.role === 'user',
      );
      expect(userMessages).toMatchObject([{ text: 'Help me migrate.' }]);
    },
  );
});
