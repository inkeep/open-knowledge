import type { SessionUpdate, ThreadEvent } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { describe, expect, test } from 'vitest';
import { buildThreadRenderModel, ThreadRenderModelBuilder } from './thread-event-model';

function makeRng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

function generateEvents(rng: () => number, count: number): ThreadEvent[] {
  const events: ThreadEvent[] = [];
  const toolCallIds: string[] = [];
  const permissionIds: string[] = [];
  const userMessageSeqs: number[] = [];
  let ts = 1;
  const su = (update: SessionUpdate): ThreadEvent => ({
    kind: 'session_update',
    update,
    ts: ts++,
  });
  for (let i = 0; i < count; i++) {
    const roll = rng();
    if (roll < 0.35) {
      const role = rng() < 0.7 ? 'agent' : rng() < 0.5 ? 'thought' : 'user';
      const update = {
        sessionUpdate: `${role}_message_chunk`,
        content: { type: 'text', text: `chunk${i} ` },
        ...(rng() < 0.3 ? { messageId: `m${Math.floor(rng() * 3)}` } : {}),
      } as unknown as SessionUpdate;
      events.push(su(update));
    } else if (roll < 0.5) {
      const id = `tool-${toolCallIds.length}`;
      toolCallIds.push(id);
      events.push(
        su({
          sessionUpdate: 'tool_call',
          toolCallId: id,
          title: `Tool ${id}`,
          kind: 'edit',
          status: 'pending',
          content: [{ type: 'content', content: { type: 'text', text: `start ${id}` } }],
          locations: [{ path: `docs/${id}.md` }],
        } as unknown as SessionUpdate),
      );
    } else if (roll < 0.65 && toolCallIds.length > 0) {
      const id = toolCallIds[Math.floor(rng() * toolCallIds.length)];
      events.push(
        su({
          sessionUpdate: 'tool_call_update',
          toolCallId: id,
          status: rng() < 0.5 ? 'in_progress' : 'completed',
          ...(rng() < 0.4
            ? {
                content: [{ type: 'diff', path: `docs/${id}.md`, oldText: 'a', newText: `b${i}` }],
              }
            : {}),
          ...(rng() < 0.3 ? { rawInput: { arguments: { doc: `d${i}` } } } : {}),
        } as unknown as SessionUpdate),
      );
    } else if (roll < 0.72) {
      const id = `perm-${permissionIds.length}`;
      permissionIds.push(id);
      events.push({
        kind: 'permission_request',
        requestId: id,
        toolCall: { toolCallId: `tool-x${i}`, title: `Allow ${i}?`, kind: 'edit' },
        options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
        ts: ts++,
      } as unknown as ThreadEvent);
    } else if (roll < 0.78 && permissionIds.length > 0) {
      const id = permissionIds[Math.floor(rng() * permissionIds.length)];
      events.push({
        kind: 'permission_resolved',
        requestId: id,
        optionId: rng() < 0.5 ? 'allow' : null,
        auto: rng() < 0.5,
        ts: ts++,
      });
    } else if (roll < 0.85) {
      const resendOfSeq =
        userMessageSeqs.length > 0 && rng() < 0.3
          ? userMessageSeqs[Math.floor(rng() * userMessageSeqs.length)]
          : undefined;
      userMessageSeqs.push(events.length);
      events.push({
        kind: 'user_message',
        content: `ask ${i}`,
        ...(resendOfSeq === undefined ? {} : { resendOfSeq }),
        ts: ts++,
      });
      events.push({ kind: 'turn_started', ts: ts++ });
    } else if (roll < 0.9) {
      events.push({
        kind: 'turn_ended',
        stopReason: rng() < 0.5 ? 'end_turn' : 'cancelled',
        ts: ts++,
      });
    } else if (roll < 0.95) {
      events.push(
        su({
          sessionUpdate: 'plan',
          entries: [
            { content: `step ${i}`, status: 'pending' },
            { content: `step ${i + 1}`, status: 'completed' },
          ],
        } as unknown as SessionUpdate),
      );
    } else {
      const pick = rng();
      if (pick < 0.25) {
        events.push({
          kind: 'status',
          status: 'error',
          detail: `prompt failed: ${i}`,
          failure: { reason: 'prompt', agentMessage: `overloaded ${i}` },
          ts: ts++,
        });
      } else if (pick < 0.5) {
        events.push({
          kind: 'status',
          status: 'exited',
          ...(rng() < 0.5 ? { failure: { reason: 'exited' as const } } : {}),
          ts: ts++,
        });
      } else {
        events.push({
          kind: 'status',
          status: rng() < 0.5 ? 'ready' : 'running',
          detail: `detail ${i}`,
          ts: ts++,
        });
      }
    }
  }
  return events;
}

describe('incremental fold equivalence', () => {
  test('arbitrary batch splits produce the one-shot fold result', () => {
    const outcomes = new Set<string>();
    let resendsReplacedTurns = false;
    for (let seed = 1; seed <= 20; seed++) {
      const rng = makeRng(seed * 7919);
      const events = generateEvents(rng, 120);
      const expected = buildThreadRenderModel(events, null);

      const builder = new ThreadRenderModelBuilder(null);
      let applied = 0;
      let model = builder.sync([]);
      while (applied < events.length) {
        const step = 1 + Math.floor(rng() * 7);
        applied = Math.min(applied + step, events.length);
        model = builder.sync(events.slice(0, applied));
      }
      expect(model).toEqual(expected);
      const oneAtATime = new ThreadRenderModelBuilder(null);
      for (let count = 1; count <= events.length; count++) {
        model = oneAtATime.sync(events.slice(0, count));
      }
      expect(model).toEqual(expected);
      for (const turn of expected.turns) outcomes.add(turn.outcome ?? 'running');
      const withoutResends = events.map((event) => {
        if (event.kind !== 'user_message') return event;
        const { resendOfSeq: _resent, ...sent } = event;
        return sent;
      });
      if (buildThreadRenderModel(withoutResends, null).turns.length > expected.turns.length) {
        resendsReplacedTurns = true;
      }
    }
    expect([...outcomes].sort()).toEqual(['completed', 'failed', 'running', 'stopped']);
    expect(resendsReplacedTurns).toBe(true);
  });

  test('snapshot is referentially stable when no new events arrive', () => {
    const events = generateEvents(makeRng(42), 50);
    const builder = new ThreadRenderModelBuilder(null);
    const first = builder.sync(events);
    expect(builder.sync(events)).toBe(first);
    expect(builder.sync(events)).toBe(first);
  });

  test('untouched rows keep object identity across snapshots (copy-on-write)', () => {
    const builder = new ThreadRenderModelBuilder(null);
    const base: ThreadEvent[] = [
      { kind: 'user_message', content: 'hi', ts: 1 },
      {
        kind: 'session_update',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 't1',
          title: 'Read',
          kind: 'read',
          status: 'pending',
        } as unknown as SessionUpdate,
        ts: 2,
      },
    ];
    const before = builder.sync(base);
    const after = builder.sync([
      ...base,
      {
        kind: 'session_update',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'done' },
        } as unknown as SessionUpdate,
        ts: 3,
      },
    ]);
    expect(after).not.toBe(before);
    expect(after.items[0]).toBe(before.items[0]);
    expect(after.items[1]).toBe(before.items[1]);
    expect(after.items).toHaveLength(3);
  });

  test('a shorter log than previously seen resets the builder', () => {
    const events = generateEvents(makeRng(7), 40);
    const builder = new ThreadRenderModelBuilder(null);
    builder.sync(events);
    const shorter = events.slice(0, 5);
    expect(builder.sync(shorter)).toEqual(buildThreadRenderModel(shorter, null));
  });

  test('a shorter log rebuilds turn timing from scratch', () => {
    const shorter: ThreadEvent[] = [
      { kind: 'user_message', content: 'Run the grid', ts: 100 },
      { kind: 'turn_started', ts: 200 },
    ];
    const longer: ThreadEvent[] = [
      ...shorter,
      { kind: 'turn_ended', stopReason: 'cancelled', ts: 900 },
      { kind: 'status', status: 'ready', ts: 901 },
      { kind: 'user_message', content: 'Again', ts: 1000 },
      { kind: 'turn_started', ts: 1100 },
      { kind: 'turn_ended', stopReason: 'end_turn', ts: 1500 },
    ];
    const builder = new ThreadRenderModelBuilder(null);
    expect(builder.sync(longer).turns).toEqual([
      { startedAt: 200, endedAt: 900, outcome: 'stopped', itemsBefore: 1 },
      { startedAt: 1100, endedAt: 1500, outcome: 'completed', itemsBefore: 2 },
    ]);

    const rebuilt = builder.sync(shorter);
    expect(rebuilt.turns).toEqual([{ startedAt: 200 }]);
    expect(rebuilt.turnActive).toBe(true);
  });

  test("a log stored with a turn's last updates after its end folds the same one event at a time", () => {
    const update = (body: Record<string, unknown>, ts: number): ThreadEvent => ({
      kind: 'session_update',
      update: body as unknown as SessionUpdate,
      ts,
    });
    const events: ThreadEvent[] = [
      { kind: 'user_message', content: 'Tool then reply', ts: 100 },
      { kind: 'turn_started', ts: 200 },
      { kind: 'status', status: 'running', ts: 201 },
      update(
        {
          sessionUpdate: 'tool_call',
          toolCallId: 'quick',
          title: 'quick',
          kind: 'execute',
          status: 'in_progress',
        },
        300,
      ),
      { kind: 'turn_ended', stopReason: 'end_turn', ts: 400 },
      { kind: 'status', status: 'ready', ts: 401 },
      update({ sessionUpdate: 'tool_call_update', toolCallId: 'quick', status: 'completed' }, 402),
      update(
        {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Tool then reply answered.' },
        },
        403,
      ),
      { kind: 'user_message', content: 'Next', ts: 500 },
    ];
    const ended = { startedAt: 200, endedAt: 400, outcome: 'completed', itemsBefore: 3 };

    const oneAtATime = new ThreadRenderModelBuilder(null);
    for (let count = 1; count <= events.length; count++) {
      const prefix = events.slice(0, count);
      expect(oneAtATime.sync(prefix)).toEqual(buildThreadRenderModel(prefix, null));
    }
    expect(oneAtATime.sync(events.slice(0, 8)).turns).toEqual([ended]);
    expect(oneAtATime.sync(events).turns).toEqual([ended]);
    expect(buildThreadRenderModel(events, null).turns).toEqual([ended]);
  });
});
