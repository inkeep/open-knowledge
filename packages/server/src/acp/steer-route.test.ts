import type { InitializeResponse } from '@agentclientprotocol/sdk';
import { describe, expect, test } from 'vitest';
import { agentCapabilities } from './new-chat-settings/agent-capabilities/index.ts';
import { requestSteering, steerModeOf, steerRouteFor } from './steer-route.ts';

const init = (meta?: unknown): InitializeResponse =>
  ({ protocolVersion: 1, agentCapabilities: {}, _meta: meta }) as InitializeResponse;

describe('steer route', () => {
  test('an agent that advertises steering takes the extension, whatever its table entry says', () => {
    const advertised = init({ steering: { supported: true } });
    expect(steerRouteFor(advertised, undefined)).toBe('steering-extension');
    expect(steerRouteFor(advertised, 'concurrent-prompt')).toBe('steering-extension');
  });

  test.each([
    ['@agentclientprotocol/codex-acp', '2.3.0'],
    ['@agentclientprotocol/claude-agent-acp', '0.63.0'],
    ['@agentclientprotocol/claude-agent-acp', '0.64.2'],
  ])(
    '%s %s advertises steering from a release older than the steering lifecycle the extension needs, so it is stopped and re-sent',
    (name, version) => {
      const legacy: InitializeResponse = {
        ...init({ steering: { supported: true } }),
        agentInfo: { name, version },
      };
      expect(steerRouteFor(legacy, undefined)).toBe('cancel-and-resend');
    },
  );

  test.each([
    ['@agentclientprotocol/codex-acp', '2.4.0'],
    ['@agentclientprotocol/claude-agent-acp', '0.65.0'],
    ['@agentclientprotocol/claude-agent-acp', '0.118.0'],
    ['some-other-acp', '0.0.1'],
  ])('%s %s advertises steering and takes the extension', (name, version) => {
    const current: InitializeResponse = {
      ...init({ steering: { supported: true } }),
      agentInfo: { name, version },
    };
    expect(steerRouteFor(current, undefined)).toBe('steering-extension');
  });

  test('an agent declared in the capability table takes a concurrent prompt', () => {
    expect(steerRouteFor(init(), 'concurrent-prompt')).toBe('concurrent-prompt');
    expect(steerRouteFor(init(), agentCapabilities('antigravity-acp').steering)).toBe(
      'concurrent-prompt',
    );
  });

  test('an agent that neither advertises nor is declared is stopped and re-sent', () => {
    expect(steerRouteFor(init(), undefined)).toBe('cancel-and-resend');
    expect(steerRouteFor(init(), agentCapabilities('claude-acp').steering)).toBe(
      'cancel-and-resend',
    );
    expect(steerRouteFor(init(), agentCapabilities('codex-acp').steering)).toBe(
      'cancel-and-resend',
    );
  });

  test.each([
    ['a null meta', null],
    ['a string meta', 'steering'],
    ['an array meta', [{ steering: { supported: true } }]],
    ['steering as a boolean', { steering: true }],
    ['steering as null', { steering: null }],
    ['supported as a string', { steering: { supported: 'true' } }],
    ['supported false', { steering: { supported: false } }],
    ['another key', { other: { supported: true } }],
  ])('%s does not advertise steering', (_name, meta) => {
    expect(steerRouteFor(init(meta), undefined)).toBe('cancel-and-resend');
  });

  test('with no live agent the route is stop and re-send, even for a declared agent', () => {
    expect(steerRouteFor(null, 'concurrent-prompt')).toBe('cancel-and-resend');
  });

  test('only the stop-and-re-send route is labelled as stopping the run', () => {
    expect(steerModeOf('steering-extension')).toBe('into-turn');
    expect(steerModeOf('concurrent-prompt')).toBe('into-turn');
    expect(steerModeOf('cancel-and-resend')).toBe('stop-and-send');
  });
});

describe('requestSteering', () => {
  const answering = (answer: () => Promise<unknown>) => {
    const calls: { method: string; params: unknown }[] = [];
    return {
      calls,
      agent: {
        request<Res, Params>(method: string, params: Params): Promise<Res> {
          calls.push({ method, params });
          return answer() as Promise<Res>;
        },
      },
    };
  };
  const prompt = [
    { type: 'text' as const, text: 'look at this' },
    { type: 'resource_link' as const, uri: 'file:///notes.md', name: 'notes.md' },
  ];

  test('sends the prompt to the session with the prompt-required opt-in', async () => {
    const { agent, calls } = answering(async () => ({ outcome: 'injected' }));
    await requestSteering(agent, 'sess-7', prompt);
    expect(calls).toEqual([
      {
        method: '_session/steering',
        params: {
          sessionId: 'sess-7',
          prompt,
          _meta: { steering: { idleBehavior: 'promptRequired' } },
        },
      },
    ]);
  });

  test.each([
    [{ outcome: 'injected' }, { kind: 'delivered' }],
    [{ outcome: 'startedNewTurn' }, { kind: 'delivered' }],
    [
      { outcome: 'promptRequired', reason: 'noRunningTurn' },
      { kind: 'returned', why: 'prompt-required' },
    ],
    [{ outcome: 'failed' }, { kind: 'returned', why: 'failed' }],
    [{}, { kind: 'returned', why: 'unrecognised' }],
    [null, { kind: 'returned', why: 'unrecognised' }],
    [{ outcome: 'queued' }, { kind: 'returned', why: 'unrecognised' }],
  ])('reads %j as %j', async (result, expected) => {
    const { agent } = answering(async () => result);
    expect(await requestSteering(agent, 'sess-7', prompt)).toEqual(expected);
  });

  test('a rejected request is returned with the agent message, not thrown', async () => {
    const { agent } = answering(async () => {
      throw new Error('images are not supported by this model');
    });
    expect(await requestSteering(agent, 'sess-7', prompt)).toEqual({
      kind: 'returned',
      why: 'rejected',
      detail: 'images are not supported by this model',
    });
  });

  test('a request that throws before it is sent is returned, not thrown', async () => {
    const agent = {
      request<Res>(): Promise<Res> {
        throw new Error('connection closed');
      },
    };
    expect(await requestSteering(agent, 'sess-7', prompt)).toEqual({
      kind: 'returned',
      why: 'rejected',
      detail: 'connection closed',
    });
  });
});
