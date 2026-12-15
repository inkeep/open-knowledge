import type { ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { forgetAgentOffersForTests, getAgentOffer, rememberAgentOffer } from './agent-offers';

const STORAGE_KEY = 'ok-acp-agent-offers-v1';
const backing = new Map<string, string>();

beforeAll(() => {
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => backing.get(key) ?? null,
    setItem: (key: string, value: string) => void backing.set(key, value),
    removeItem: (key: string) => void backing.delete(key),
    clear: () => backing.clear(),
  });
});
afterAll(() => {
  vi.unstubAllGlobals();
});
beforeEach(() => {
  backing.clear();
  forgetAgentOffersForTests();
});
afterEach(() => {
  vi.restoreAllMocks();
});

const claudeChat = (overrides: Partial<ThreadInfo> = {}): ThreadInfo => ({
  threadId: 'chat-1',
  agent: { id: 'claude-acp', source: 'registry', name: 'Claude Agent' },
  title: 'Chat',
  status: 'ready',
  createdAt: 1,
  lastActivityAt: 1,
  lastSeq: -1,
  configOptions: [
    {
      id: 'effort',
      name: 'Effort',
      category: 'thought_level',
      type: 'select',
      currentValue: 'medium',
      options: [
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
      ],
    },
    {
      id: 'fast',
      name: 'Fast mode',
      category: 'model_config',
      type: 'boolean',
      currentValue: false,
    },
  ],
  ...overrides,
});

const OFFERED_CHOICES = [
  {
    id: 'effort',
    name: 'Effort',
    category: 'thought_level',
    type: 'select',
    options: [
      { value: 'medium', name: 'Medium' },
      { value: 'high', name: 'High' },
    ],
  },
  { id: 'fast', name: 'Fast mode', category: 'model_config', type: 'boolean' },
];

const OFFERED_FAST_ONLY = [
  { id: 'fast', name: 'Fast mode', category: 'model_config', type: 'boolean' },
];

function reload(): void {
  forgetAgentOffersForTests();
}

describe('the choices an agent offered in its last chat on this computer', () => {
  test('are saved per agent and read back after a reload', () => {
    const chat = claudeChat();
    rememberAgentOffer(chat);
    reload();

    expect(getAgentOffer('claude-acp')).toEqual({ configOptions: OFFERED_CHOICES });
    expect(getAgentOffer('codex-acp')).toBeNull();
  });

  test("a chat that reports other current values for the same choices does not rewrite storage or keep that chat's values", () => {
    rememberAgentOffer(claudeChat());
    const setItem = vi.spyOn(localStorage, 'setItem');

    rememberAgentOffer(
      claudeChat({
        threadId: 'chat-2',
        configOptions: (claudeChat().configOptions ?? []).map((option) =>
          option.type === 'boolean'
            ? { ...option, currentValue: true }
            : { ...option, currentValue: 'high' },
        ),
        modes: null,
      }),
    );
    reload();

    expect(setItem).not.toHaveBeenCalled();
    expect(getAgentOffer('claude-acp')).toEqual({ configOptions: OFFERED_CHOICES });
  });

  test('a chat whose only choices list no values is not saved and leaves the earlier offer', () => {
    rememberAgentOffer(claudeChat());
    rememberAgentOffer(
      claudeChat({
        configOptions: [
          {
            id: 'model',
            name: 'Model',
            category: 'model',
            type: 'select',
            currentValue: '',
            options: [],
          },
          {
            id: 'effort',
            name: 'Effort',
            type: 'select',
            currentValue: '',
            options: [{ group: 'all', name: 'All', options: [] }],
          },
        ],
      }),
    );
    reload();

    expect(getAgentOffer('claude-acp')).toEqual({ configOptions: OFFERED_CHOICES });
  });

  test('the latest chat replaces what an earlier one offered', () => {
    rememberAgentOffer(claudeChat());
    const later = claudeChat({
      configOptions: [
        {
          id: 'fast',
          name: 'Fast mode',
          category: 'model_config',
          type: 'boolean',
          currentValue: true,
        },
      ],
    });
    rememberAgentOffer(later);
    reload();

    expect(getAgentOffer('claude-acp')?.configOptions).toEqual(OFFERED_FAST_ONLY);
  });

  test('a chat that has not reported any choices yet is not saved', () => {
    rememberAgentOffer(claudeChat({ configOptions: undefined, status: 'spawning' }));
    reload();

    expect(getAgentOffer('claude-acp')).toBeNull();
    expect(backing.has(STORAGE_KEY)).toBe(false);
  });

  test('session modes alone count as choices', () => {
    const modes = {
      currentModeId: 'default',
      availableModes: [
        { id: 'default', name: 'Default' },
        { id: 'plan', name: 'Plan' },
      ],
    };
    rememberAgentOffer(claudeChat({ configOptions: [], modes }));
    reload();

    expect(getAgentOffer('claude-acp')?.modes).toEqual({ availableModes: modes.availableModes });
  });

  test.each([
    ['text that is not JSON', '{not json'],
    ['a list instead of a map', '[]'],
    ['a string', '"claude-acp"'],
  ])('%s in storage reads as nothing saved', (_name, stored) => {
    backing.set(STORAGE_KEY, stored);

    expect(getAgentOffer('claude-acp')).toBeNull();
  });

  test('a stored offer with no readable choice or mode is dropped and the others are kept', () => {
    const good = claudeChat();
    backing.set(
      STORAGE_KEY,
      JSON.stringify({
        'claude-acp': { configOptions: good.configOptions },
        'codex-acp': { configOptions: [1] },
        gemini: {
          configOptions: [{ id: 'model', name: 'Model', type: 'select', currentValue: 'a' }],
        },
        cursor: { modes: { currentModeId: 'x', availableModes: [{ id: 'x' }] } },
        opencode: {
          configOptions: [
            {
              id: 'model',
              name: 'Model',
              type: 'select',
              currentValue: 'a',
              options: [
                { value: 'a', name: 'A' },
                { group: 'more', name: 'More', options: [{ value: 'b', name: 'B' }] },
              ],
            },
          ],
        },
      }),
    );

    expect(getAgentOffer('claude-acp')?.configOptions).toEqual(OFFERED_CHOICES);
    expect(getAgentOffer('codex-acp')).toBeNull();
    expect(getAgentOffer('gemini')).toBeNull();
    expect(getAgentOffer('cursor')).toBeNull();
    expect(getAgentOffer('opencode')).toBeNull();
  });

  test('an offer keeps its readable choices and modes when the agent adds a choice this app cannot read', () => {
    const chat = claudeChat({
      modes: {
        currentModeId: 'default',
        availableModes: [
          { id: 'default', name: 'Default' },
          { id: 'plan', name: 'Plan' },
        ],
      },
    });
    const unreadable = JSON.parse(
      '{"id":"sandbox","name":"Sandbox","type":"_sandbox","currentValue":"strict"}',
    );
    rememberAgentOffer({ ...chat, configOptions: [...(chat.configOptions ?? []), unreadable] });
    reload();

    expect(getAgentOffer('claude-acp')).toEqual({
      configOptions: OFFERED_CHOICES,
      modes: {
        availableModes: [
          { id: 'default', name: 'Default' },
          { id: 'plan', name: 'Plan' },
        ],
      },
    });
  });

  test('saving one agent keeps an offer another window saved after this one first read', () => {
    expect(getAgentOffer('codex-acp')).toBeNull();
    const codex = { configOptions: claudeChat().configOptions };
    backing.set(STORAGE_KEY, JSON.stringify({ 'codex-acp': codex }));

    rememberAgentOffer(claudeChat());
    reload();

    expect(getAgentOffer('codex-acp')).toEqual({ configOptions: OFFERED_CHOICES });
    expect(getAgentOffer('claude-acp')?.configOptions).toEqual(OFFERED_CHOICES);
  });

  test('an offer another window saves while no gear is showing is read on the next look', () => {
    expect(getAgentOffer('codex-acp')).toBeNull();
    const codex = { configOptions: claudeChat().configOptions };
    backing.set(STORAGE_KEY, JSON.stringify({ 'codex-acp': codex }));

    expect(getAgentOffer('codex-acp')).toEqual({ configOptions: OFFERED_CHOICES });
  });

  test('an offer storage refused stays ahead of an older saved one when this window saves another agent', () => {
    const older = claudeChat();
    rememberAgentOffer(older);
    const newer = claudeChat({
      configOptions: [
        {
          id: 'fast',
          name: 'Fast mode',
          category: 'model_config',
          type: 'boolean',
          currentValue: true,
        },
      ],
    });
    vi.spyOn(localStorage, 'setItem').mockImplementationOnce(() => {
      throw new DOMException('full', 'QuotaExceededError');
    });
    rememberAgentOffer(newer);

    rememberAgentOffer(
      claudeChat({ agent: { id: 'codex-acp', source: 'registry', name: 'Codex' } }),
    );

    expect(getAgentOffer('claude-acp')?.configOptions).toEqual(OFFERED_FAST_ONLY);
    expect(getAgentOffer('codex-acp')).not.toBeNull();
  });

  test('an agent reporting the same choices again does not rewrite storage', () => {
    const chat = claudeChat({ modes: null });
    rememberAgentOffer(chat);
    const setItem = vi.spyOn(localStorage, 'setItem');

    rememberAgentOffer(chat);

    expect(setItem).not.toHaveBeenCalled();
  });

  test('a stored offer whose only readable choice is a single mode is dropped', () => {
    backing.set(
      STORAGE_KEY,
      JSON.stringify({
        cursor: {
          configOptions: [{ id: 'sandbox', name: 'Sandbox', type: '_sandbox', currentValue: 'x' }],
          modes: { currentModeId: 'x', availableModes: [{ id: 'x', name: 'X' }] },
        },
      }),
    );

    expect(getAgentOffer('cursor')).toBeNull();
  });

  test('storage that refuses writes still keeps the offer for this session', () => {
    vi.spyOn(localStorage, 'setItem').mockImplementation(() => {
      throw new DOMException('full', 'QuotaExceededError');
    });

    rememberAgentOffer(claudeChat());

    expect(getAgentOffer('claude-acp')).not.toBeNull();
  });
});
