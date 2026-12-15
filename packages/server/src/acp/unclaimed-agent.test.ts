import type { ResolvedNewChatSettings } from '@inkeep/openknowledge-core/acp/new-chat-settings';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { getLogger } from '../logger.ts';
import {
  type AgentIntent,
  canClaim,
  EarlyAgent,
  type EarlyAgentClaim,
  type UnclaimedStopReason,
} from './unclaimed-agent.ts';

const AGENT: AgentIntent = { agent: { source: 'registry', id: 'claude-acp' } };
const OTHER: AgentIntent = { agent: { source: 'registry', id: 'codex-acp' } };
const LIFETIME_MS = 1_000;
const FAILS = 'fails';

interface HeldRecord {
  readonly name: string;
  closed: boolean;
}

function earlyAgent(opts: { readonly places?: number } = {}) {
  const stopped: Array<[string, UnclaimedStopReason]> = [];
  const settings: Array<[string, ResolvedNewChatSettings]> = [];
  const names: string[] = [];
  let opens = 0;
  let chats = 0;
  const early: EarlyAgent<HeldRecord> = new EarlyAgent<HeldRecord>({
    lifetimeMs: LIFETIME_MS,
    host: {
      open: async (_intent, _threadId, opened) => {
        opens += 1;
        const record = { name: names.shift() ?? `agent-${opens}`, closed: false };
        if (record.name === FAILS) throw new Error('this early start fails');
        opened(record);
        return record;
      },
      discard: async (record, reason, placeFreed) => {
        record.closed = true;
        stopped.push([record.name, reason]);
        placeFreed();
      },
      applySettings: async (record, wanted) => {
        settings.push([record.name, wanted]);
      },
      live: (record) => !record.closed,
      outdated: () => false,
      placeFree: (excluding) => early.placesHeld(excluding) + chats < (opts.places ?? 8),
      roomChanged: () => {},
      log: getLogger('early-agent-test'),
    },
  });
  const offer = async (intent: AgentIntent, owner: object, name?: string): Promise<void> => {
    if (name !== undefined) names.push(name);
    early.offer(intent, owner);
    await vi.advanceTimersByTimeAsync(0);
  };
  const claimed = async (intent: AgentIntent, owner?: object): Promise<string | null> => {
    const claim: EarlyAgentClaim<HeldRecord> = await early.claim(intent, owner);
    await vi.advanceTimersByTimeAsync(0);
    return claim.kind === 'claimed' ? claim.record.name : null;
  };
  const openChat = (): void => {
    chats += 1;
  };
  return { early, stopped, settings, offer, claimed, openChat, opens: () => opens };
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

test('an agent that nobody claims stops when its lifetime ends', async () => {
  const { stopped, offer, claimed } = earlyAgent();
  await offer(AGENT, {}, 'first');

  await vi.advanceTimersByTimeAsync(LIFETIME_MS - 1);
  expect(stopped).toEqual([]);

  await vi.advanceTimersByTimeAsync(1);
  expect(stopped).toEqual([['first', 'expired']]);
  expect(await claimed(AGENT)).toBeNull();
});

test('a repeated intent keeps the same agent and starts its lifetime again', async () => {
  const { stopped, offer, claimed, opens } = earlyAgent();
  await offer(AGENT, {}, 'first');
  await vi.advanceTimersByTimeAsync(LIFETIME_MS - 1);

  await offer(AGENT, {});
  await vi.advanceTimersByTimeAsync(LIFETIME_MS - 1);

  expect(stopped).toEqual([]);
  expect(opens()).toBe(1);
  expect(await claimed(AGENT)).toBe('first');
});

test('a claimed agent is not stopped when the lifetime of its slot ends', async () => {
  const { early, stopped, offer, claimed } = earlyAgent();
  await offer(AGENT, {}, 'first');

  expect(await claimed(AGENT)).toBe('first');
  await vi.advanceTimersByTimeAsync(LIFETIME_MS * 2);

  expect(stopped).toEqual([]);
  expect(early.placesHeld()).toBe(1);
  expect(await claimed(AGENT)).toBeNull();
});

test('the place of a claimed agent ends when the claim takes it over', async () => {
  const { early, offer } = earlyAgent();
  await offer(AGENT, {});

  const claim = await early.claim(AGENT, undefined);
  expect(early.placesHeld()).toBe(1);

  expect(claim.kind === 'claimed' && claim.adopt()).toBe(true);
  expect(early.placesHeld()).toBe(0);
});

test('a claimed agent that stopped before its adoption is not adopted, and its place ends with its stop', async () => {
  const { early, stopped, offer } = earlyAgent();
  await offer(AGENT, {}, 'first');

  const claim = await early.claim(AGENT, undefined);
  if (claim.kind === 'claimed') claim.record.closed = true;

  expect(claim.kind === 'claimed' && claim.adopt()).toBe(false);
  await vi.advanceTimersByTimeAsync(0);
  expect(stopped).toEqual([['first', 'shutdown']]);
  expect(early.placesHeld()).toBe(0);
});

test('an intent for another agent replaces the held agent, so only one is held', async () => {
  const { stopped, offer, claimed } = earlyAgent();
  await offer(AGENT, {}, 'first');

  await offer(OTHER, {}, 'second');

  expect(stopped).toEqual([['first', 'replaced']]);
  expect(await claimed(AGENT)).toBeNull();
  expect(stopped).toEqual([
    ['first', 'replaced'],
    ['second', 'missed'],
  ]);
});

test('an intent at the chat limit stops the held agent and starts none', async () => {
  const { stopped, offer, openChat, opens } = earlyAgent({ places: 1 });
  await offer(AGENT, {}, 'first');
  openChat();

  await offer(OTHER, {});

  expect(stopped).toEqual([['first', 'capacity']]);
  expect(opens()).toBe(1);
});

test('only the owner that sent the latest intent stops the agent', async () => {
  const { early, stopped, offer } = earlyAgent();
  const first = {};
  const second = {};
  await offer(AGENT, first, 'agent');
  await offer(AGENT, second);

  early.withdraw(first, 'owner-gone');
  await vi.advanceTimersByTimeAsync(0);
  expect(stopped).toEqual([]);

  early.withdraw(second, 'owner-gone');
  await vi.advanceTimersByTimeAsync(0);
  expect(stopped).toEqual([['agent', 'owner-gone']]);
});

test('an intent whose early start failed starts no agent again until its lifetime passes, though a create for another agent came', async () => {
  const { offer, claimed, opens } = earlyAgent();
  await offer(AGENT, {}, FAILS);

  await offer(AGENT, {});
  await vi.advanceTimersByTimeAsync(LIFETIME_MS - 1);
  expect(await claimed(OTHER)).toBeNull();
  await offer(AGENT, {});
  expect(opens()).toBe(1);

  await vi.advanceTimersByTimeAsync(1);
  await offer(AGENT, {}, 'after the pause');
  expect(await claimed(AGENT)).toBe('after the pause');
});

test('a create for the same agent ends the pause after a failed early start', async () => {
  const { offer, claimed } = earlyAgent();
  await offer(AGENT, {}, FAILS);

  expect(await claimed(AGENT)).toBeNull();
  await offer(AGENT, {}, 'after a create');

  expect(await claimed(AGENT)).toBe('after a create');
});

test('an intent for another agent ends the pause after a failed early start', async () => {
  const { offer, claimed } = earlyAgent();
  await offer(AGENT, {}, FAILS);

  await offer(OTHER, {}, 'other');
  await offer(AGENT, {}, 'after another intent');

  expect(await claimed(AGENT)).toBe('after another intent');
});

test.for([
  [
    'the lifetime ends',
    (_early: EarlyAgent<HeldRecord>) => vi.advanceTimersByTimeAsync(LIFETIME_MS),
  ],
  [
    'the owner withdraws',
    (early: EarlyAgent<HeldRecord>, owner: object) => early.withdraw(owner, 'withdrawn'),
  ],
  [
    'the owner goes',
    (early: EarlyAgent<HeldRecord>, owner: object) => early.withdraw(owner, 'owner-gone'),
  ],
  ['another chat needs the place', (early: EarlyAgent<HeldRecord>) => early.yieldPlace()],
  ['the host shuts down', (early: EarlyAgent<HeldRecord>) => early.shutdown()],
] as const)(
  'a stop because %s leaves no pause, so the same intent starts an agent again',
  async ([, stop]) => {
    const { early, offer, claimed } = earlyAgent();
    const owner = {};
    await offer(AGENT, owner, 'first');
    await stop(early, owner);
    await vi.advanceTimersByTimeAsync(0);

    await offer(AGENT, owner, 'second');

    expect(await claimed(AGENT)).toBe('second');
  },
);

test('a miss reports the stop of its owner with its age, and no stop older than the lifetime', async () => {
  const { early, offer } = earlyAgent();
  const owner = {};
  await offer(AGENT, owner);
  early.withdraw(owner, 'withdrawn');
  await vi.advanceTimersByTimeAsync(300);

  expect(await early.claim(AGENT, owner)).toEqual({
    kind: 'missed',
    miss: { reason: 'withdrawn', ageMs: 300 },
  });

  await offer(AGENT, owner);
  early.withdraw(owner, 'withdrawn');
  await vi.advanceTimersByTimeAsync(LIFETIME_MS);

  expect(await early.claim(AGENT, owner)).toEqual({ kind: 'missed' });
});

test('a repeated intent with other settings applies them to the held agent once, and the claim applies nothing more', async () => {
  const { settings, offer, claimed } = earlyAgent();
  const large = { configOptions: { model: 'large' } };
  await offer(AGENT, {}, 'first');

  await offer({ ...AGENT, newChatSettings: large }, {});
  await offer({ ...AGENT, newChatSettings: large }, {});

  expect(settings).toEqual([['first', large]]);
  expect(await claimed({ ...AGENT, newChatSettings: large })).toBe('first');
  expect(settings).toEqual([['first', large]]);
});

test('a claim with settings that the held agent lacks applies them before it returns', async () => {
  const { settings, offer, claimed } = earlyAgent();
  const small = { configOptions: { model: 'small' } };
  await offer(AGENT, {}, 'first');

  expect(await claimed({ ...AGENT, newChatSettings: small })).toBe('first');

  expect(settings).toEqual([['first', small]]);
});

test.for([
  [
    'the same agent with no settings and with empty settings',
    AGENT,
    { ...AGENT, newChatSettings: { configOptions: {} } },
    true,
  ],
  [
    'config options in another order',
    { ...AGENT, newChatSettings: { configOptions: { model: 'large', effort: 'high' } } },
    { ...AGENT, newChatSettings: { configOptions: { effort: 'high', model: 'large' } } },
    true,
  ],
  [
    'another config option value, which the claim applies',
    { ...AGENT, newChatSettings: { configOptions: { model: 'large' } } },
    { ...AGENT, newChatSettings: { configOptions: { model: 'small' } } },
    true,
  ],
  [
    'another mode, which the claim applies',
    { ...AGENT, newChatSettings: { configOptions: {}, mode: 'plan' } },
    { ...AGENT, newChatSettings: { configOptions: {}, mode: 'default' } },
    true,
  ],
  [
    'a config option that only the claim has',
    AGENT,
    { ...AGENT, newChatSettings: { configOptions: { model: 'small' } } },
    true,
  ],
  [
    'a config option that the claim no longer has',
    { ...AGENT, newChatSettings: { configOptions: { model: 'large' } } },
    { ...AGENT, newChatSettings: { configOptions: {} } },
    false,
  ],
  [
    'a mode that the claim no longer has',
    { ...AGENT, newChatSettings: { configOptions: {}, mode: 'plan' } },
    AGENT,
    false,
  ],
  [
    'another context window choice',
    { ...AGENT, newChatSettings: { configOptions: {}, contextWindow: 'largest' } },
    AGENT,
    false,
  ],
  [
    'another attachment folder',
    { ...AGENT, attachmentDraftId: '11111111-1111-4111-8111-111111111111' },
    { ...AGENT, attachmentDraftId: '22222222-2222-4222-8222-222222222222' },
    false,
  ],
  ['another agent source', AGENT, { agent: { source: 'custom', id: 'claude-acp' } }, false],
] as const)('an intent and a create match: %s', ([, held, wanted, matches]) => {
  expect(canClaim(held, wanted)).toBe(matches);
});
