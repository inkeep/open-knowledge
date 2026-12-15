import { describe, expect, test } from 'vitest';
import type { AwarenessUser } from './identity.ts';
import { type FollowTarget, selectFollowConnection } from './use-collaborator-follow.ts';

function user(tabId: string, principalId = 'principal-sam'): AwarenessUser {
  return {
    type: 'human',
    name: 'Sam Rivera',
    color: '#2563eb',
    tabId,
    principalId,
  };
}

function target(): FollowTarget {
  return {
    clientId: 1,
    user: user('tab-a'),
    currentDoc: 'one.md',
    lastActiveAt: 100,
  };
}

describe('selectFollowConnection', () => {
  test('selects the most recently active tab for the followed person', () => {
    const states = new Map<number, Record<string, unknown>>([
      [
        10,
        {
          humanPresence: {
            user: user('tab-a'),
            currentDoc: 'one.md',
            lastActiveAt: 100,
          },
        },
      ],
      [
        20,
        {
          humanPresence: {
            user: user('tab-b'),
            currentDoc: 'two.md',
            lastActiveAt: 200,
          },
        },
      ],
    ]);

    expect(selectFollowConnection(states, target())).toMatchObject({
      clientId: 20,
      currentDoc: 'two.md',
      lastActiveAt: 200,
      user: { tabId: 'tab-b' },
    });
  });

  test('does not switch to another principal', () => {
    const states = new Map<number, Record<string, unknown>>([
      [
        20,
        {
          humanPresence: {
            user: user('tab-other', 'principal-alex'),
            currentDoc: 'other.md',
            lastActiveAt: 999,
          },
        },
      ],
    ]);

    expect(selectFollowConnection(states, target())).toBeNull();
  });

  test('uses client id as a stable tie-break for equal activity timestamps', () => {
    const states = new Map<number, Record<string, unknown>>([
      [
        20,
        {
          humanPresence: {
            user: user('tab-b'),
            currentDoc: 'two.md',
            lastActiveAt: 200,
          },
        },
      ],
      [
        10,
        {
          humanPresence: {
            user: user('tab-a'),
            currentDoc: 'one.md',
            lastActiveAt: 200,
          },
        },
      ],
    ]);

    expect(selectFollowConnection(states, target())?.clientId).toBe(10);
  });
});
