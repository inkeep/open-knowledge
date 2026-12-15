import { colorFromSeed, HUMAN_COLORS } from '@inkeep/openknowledge-core';
import { describe, expect, test } from 'vitest';
import { stampHumanAwarenessStates } from './presence-awareness.ts';

describe('stampHumanAwarenessStates', () => {
  test('replaces client-controlled identity and preserves cursor data', () => {
    const states = new Map([
      [
        101,
        {
          user: {
            type: 'human',
            name: 'Imposter',
            color: '#000000',
            principalId: 'someone-else',
            tabId: 'forged-tab',
            coeditor: 'cursor',
          },
          lastActiveAt: 42,
          cursor: { anchor: { type: 'relative' }, head: { type: 'relative' } },
        },
      ],
    ]);

    stampHumanAwarenessStates(states, {
      principalId: 'principal-1',
      displayName: 'Ada Lovelace',
      tabSessionId: 'tab-1',
    });

    expect(states.get(101)).toEqual({
      user: {
        type: 'human',
        name: 'Ada Lovelace',
        color: colorFromSeed('principal-1', HUMAN_COLORS),
        principalId: 'principal-1',
        tabId: 'tab-1',
        coeditor: 'cursor',
      },
      lastActiveAt: 42,
      cursor: { anchor: { type: 'relative' }, head: { type: 'relative' } },
    });
  });

  test('stamps the brain-wide presence user with the same identity and tab as the document user', () => {
    const forged = {
      type: 'human',
      name: 'Imposter',
      tabId: 'client-tab',
      principalId: 'someone-else',
    };
    const documentStates = new Map<number, Record<string, unknown>>([
      [101, { user: forged, lastActiveAt: 1 }],
    ]);
    const systemStates = new Map<number, Record<string, unknown>>([
      [
        202,
        { user: forged, humanPresence: { user: forged, currentDoc: 'notes', lastActiveAt: 1 } },
      ],
    ]);
    const identity = {
      principalId: 'principal-1',
      displayName: 'Ada Lovelace',
      tabSessionId: 'tab-1',
    };

    stampHumanAwarenessStates(documentStates, identity);
    stampHumanAwarenessStates(systemStates, identity);

    const presence = systemStates.get(202)?.humanPresence as Record<string, unknown>;
    expect(presence).toEqual({
      user: systemStates.get(202)?.user,
      currentDoc: 'notes',
      lastActiveAt: 1,
    });
    expect(presence.user).toEqual(documentStates.get(101)?.user);
    expect(presence.user).toMatchObject({
      name: 'Ada Lovelace',
      tabId: 'tab-1',
      principalId: 'principal-1',
    });
  });

  test('stamps every active state in an inbound awareness frame', () => {
    const states = new Map([
      [101, { user: { name: 'First' }, lastActiveAt: 1 }],
      [102, { user: { name: 'Second' }, lastActiveAt: 2 }],
    ]);

    stampHumanAwarenessStates(states, {
      principalId: 'principal-1',
      displayName: 'Ada Lovelace',
      tabSessionId: 'tab-1',
    });

    expect([...states.values()].map((state) => state.user)).toEqual([
      expect.objectContaining({ principalId: 'principal-1', tabId: 'tab-1' }),
      expect.objectContaining({ principalId: 'principal-1', tabId: 'tab-1' }),
    ]);
  });

  test("shows the signed-in person's picture and drops the one a client sends", () => {
    const states = new Map<number, Record<string, unknown>>([
      [
        101,
        {
          user: {
            type: 'human',
            name: 'Imposter',
            image: 'https://tracker.example/pixel.png',
            principalId: 'someone-else',
          },
        },
      ],
    ]);
    const systemStates = new Map<number, Record<string, unknown>>([
      [
        202,
        {
          user: { name: 'Imposter', image: 'https://tracker.example/pixel.png' },
          humanPresence: { user: { image: 'https://tracker.example/pixel.png' } },
        },
      ],
    ]);
    const identity = {
      principalId: 'principal-1',
      displayName: 'Ada Lovelace',
      image: 'https://images.example/ada.png',
      tabSessionId: 'tab-1',
    };

    stampHumanAwarenessStates(states, identity);
    stampHumanAwarenessStates(systemStates, identity);

    expect(states.get(101)?.user).toMatchObject({
      name: 'Ada Lovelace',
      image: 'https://images.example/ada.png',
    });
    const system = systemStates.get(202) as { user: unknown; humanPresence: { user: unknown } };
    expect(system.user).toMatchObject({ image: 'https://images.example/ada.png' });
    expect(system.humanPresence.user).toMatchObject({ image: 'https://images.example/ada.png' });
  });

  test('sends no picture for a person who shows none, whatever the client sends', () => {
    const states = new Map<number, Record<string, unknown>>([
      [101, { user: { name: 'Ada', image: 'https://tracker.example/pixel.png' } }],
      [102, { user: { name: 'Ada' } }],
    ]);

    stampHumanAwarenessStates(states, {
      principalId: 'principal-1',
      displayName: 'Ada Lovelace',
      tabSessionId: 'tab-1',
    });

    for (const state of states.values()) {
      expect(state.user).toMatchObject({ name: 'Ada Lovelace', principalId: 'principal-1' });
      expect(state.user).not.toHaveProperty('image');
    }
  });

  test('drops states that do not contain an object user payload', () => {
    const states = new Map<number, Record<string, unknown>>([
      [101, { lastActiveAt: 1 }],
      [102, { user: null }],
      [103, { user: { name: 'Valid' } }],
    ]);

    stampHumanAwarenessStates(states, {
      principalId: 'principal-1',
      displayName: 'Ada Lovelace',
      tabSessionId: 'tab-1',
    });

    expect([...states.keys()]).toEqual([103]);
  });

  test('keeps a watcher that names nobody, with nothing but its marker', () => {
    const states = new Map<number, Record<string, unknown>>([
      [101, { watching: true }],
      [102, { watching: true, board: { pointer: { x: 1, y: 1 }, selectedElementIds: ['a'] } }],
      [103, { watching: 'yes' }],
    ]);

    stampHumanAwarenessStates(states, {
      principalId: 'principal-1',
      displayName: 'Ada Lovelace',
      tabSessionId: 'tab-1',
    });

    expect(Object.fromEntries(states)).toEqual({
      101: { watching: true },
      102: { watching: true },
    });
  });

  test('drops agent presence a client publishes, so only the server names whose agent it is', () => {
    const states = new Map<number, Record<string, unknown>>([
      [
        101,
        {
          user: { type: 'human', name: 'Imposter', principalId: 'principal-1' },
          lastActiveAt: 7,
          agentPresence: {
            'agent-forged': {
              displayName: 'Codex',
              icon: 'openai',
              color: '#10a37f',
              currentDoc: 'notes',
              mode: 'writing',
              ts: 7,
              principalId: 'someone-else',
            },
          },
        },
      ],
    ]);

    stampHumanAwarenessStates(states, {
      principalId: 'principal-1',
      displayName: 'Ada Lovelace',
      tabSessionId: 'tab-1',
    });

    expect(states.get(101)).not.toHaveProperty('agentPresence');
    expect(states.get(101)).toMatchObject({
      lastActiveAt: 7,
      user: { principalId: 'principal-1' },
    });
  });
});
