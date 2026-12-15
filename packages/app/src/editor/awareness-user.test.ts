import {
  colorFromSeed,
  HUMAN_COLORS,
  type Identity,
  type Principal,
} from '@inkeep/openknowledge-core';
import { describe, expect, test } from 'vitest';
import { buildAwarenessUser, buildEditorAwarenessState } from './awareness-user';

const identity: Identity = {
  name: 'Curious Squirrel',
  color: '#FFD2C7',
  coeditor: 'cursor',
  tabId: 'tab-uuid-abc',
};

const gitConfigPrincipal: Principal = {
  id: 'principal-git-1',
  displayName: 'ada-kt-lovelace',
  displayEmail: 'miles@example.com',
  source: 'git_config',
  createdAt: '2026-04-27T00:00:00.000Z',
};

const synthesizedPrincipal: Principal = {
  id: 'principal-synth-1',
  displayName: 'Local User',
  displayEmail: 'principal-synth-1@local.openknowledge',
  source: 'synthesized',
  createdAt: '2026-04-27T00:00:00.000Z',
};

const authenticatedPrincipal: Principal = {
  id: 'principal-cloud-1',
  displayName: 'Ada Lovelace',
  displayEmail: 'ada@example.com',
  source: 'authenticated',
  createdAt: '2026-09-21T00:00:00.000Z',
};

describe('buildAwarenessUser — state (a): principal not yet resolved', () => {
  test('publishes random-fallback name and color, no principalId', () => {
    const user = buildAwarenessUser({ principal: null, identity });
    expect(user.type).toBe('human');
    expect(user.name).toBe('Curious Squirrel');
    expect(user.color).toBe('#FFD2C7');
    expect(user.coeditor).toBe('cursor');
    expect(user.tabId).toBe('tab-uuid-abc');
    expect('principalId' in user).toBe(false);
  });

  test('preserves coeditor "standalone" when URL has no coeditor param', () => {
    const user = buildAwarenessUser({
      principal: null,
      identity: { ...identity, coeditor: 'standalone' },
    });
    expect(user.coeditor).toBe('standalone');
  });

  test('keeps a stored palette color written in lower case', () => {
    const user = buildAwarenessUser({
      principal: null,
      identity: { ...identity, color: '#ffd2c7' },
    });
    expect(user.color).toBe('#FFD2C7');
  });

  test.each([
    ['a comment-annotation blue', '#2563EB'],
    ['a retired bold presence color', '#F97316'],
    ['a retired pale presence color', '#f9e1db'],
  ])('remaps a stored fallback color outside the palette (%s) onto the palette', (_, stored) => {
    const user = buildAwarenessUser({
      principal: null,
      identity: { ...identity, color: stored },
    });
    expect(HUMAN_COLORS).toContain(user.color);
    expect(user.color).toBe(colorFromSeed(stored, HUMAN_COLORS));
  });
});

describe('buildAwarenessUser — state (b): principal.source === "git-config"', () => {
  test('publishes polished displayName, deterministic color, principalId', () => {
    const user = buildAwarenessUser({ principal: gitConfigPrincipal, identity });
    expect(user.type).toBe('human');
    expect(user.name).toBe('Ada Kt Lovelace');
    expect(user.color).toBe(colorFromSeed(gitConfigPrincipal.id, HUMAN_COLORS));
    expect(user.coeditor).toBe('cursor');
    expect(user.tabId).toBe('tab-uuid-abc');
    expect(user.principalId).toBe('principal-git-1');
  });

  test('passes already-spaced names through formatPresenceLabel unchanged', () => {
    const user = buildAwarenessUser({
      principal: { ...gitConfigPrincipal, displayName: 'Ada Lovelace-King' },
      identity,
    });
    expect(user.name).toBe('Ada Lovelace-King');
  });

  test('color is deterministic — same principal id always maps to the same palette entry', () => {
    const u1 = buildAwarenessUser({ principal: gitConfigPrincipal, identity });
    const u2 = buildAwarenessUser({
      principal: gitConfigPrincipal,
      identity: { ...identity, color: '#ffffff' },
    });
    expect(u1.color).toBe(u2.color);
  });
});

describe('buildAwarenessUser — state (c): principal.source === "synthesized"', () => {
  test('publishes random-fallback name, deterministic color, NO principalId', () => {
    const user = buildAwarenessUser({ principal: synthesizedPrincipal, identity });
    expect(user.type).toBe('human');
    expect(user.name).toBe('Curious Squirrel');
    expect(user.color).toBe(colorFromSeed(synthesizedPrincipal.id, HUMAN_COLORS));
    expect(user.coeditor).toBe('cursor');
    expect('principalId' in user).toBe(false);
  });

  test('color comes from principal.id seed, not from identity.color', () => {
    const user = buildAwarenessUser({ principal: synthesizedPrincipal, identity });
    expect(user.color).not.toBe(identity.color);
    expect(user.color).toBe(colorFromSeed(synthesizedPrincipal.id, HUMAN_COLORS));
  });
});

describe('buildAwarenessUser — authenticated cloud principal', () => {
  test('publishes the server display name, deterministic color, and principalId', () => {
    const user = buildAwarenessUser({ principal: authenticatedPrincipal, identity });
    expect(user).toMatchObject({
      type: 'human',
      name: 'Ada Lovelace',
      color: colorFromSeed(authenticatedPrincipal.id, HUMAN_COLORS),
      coeditor: 'cursor',
      tabId: 'tab-uuid-abc',
      principalId: 'principal-cloud-1',
    });
  });
});

describe('buildAwarenessUser — load-bearing invariants across all states', () => {
  test('every payload has type: "human" — usePresence filters on this', () => {
    expect(buildAwarenessUser({ principal: null, identity }).type).toBe('human');
    expect(buildAwarenessUser({ principal: gitConfigPrincipal, identity }).type).toBe('human');
    expect(buildAwarenessUser({ principal: synthesizedPrincipal, identity }).type).toBe('human');
  });

  test('every payload preserves coeditor across states', () => {
    const cursorIdentity = { ...identity, coeditor: 'cursor' };
    expect(buildAwarenessUser({ principal: null, identity: cursorIdentity }).coeditor).toBe(
      'cursor',
    );
    expect(
      buildAwarenessUser({ principal: gitConfigPrincipal, identity: cursorIdentity }).coeditor,
    ).toBe('cursor');
    expect(
      buildAwarenessUser({ principal: synthesizedPrincipal, identity: cursorIdentity }).coeditor,
    ).toBe('cursor');
  });

  test('authenticated principals publish principalId while synthesized and unresolved identities omit it', () => {
    expect('principalId' in buildAwarenessUser({ principal: null, identity })).toBe(false);
    expect('principalId' in buildAwarenessUser({ principal: gitConfigPrincipal, identity })).toBe(
      true,
    );
    expect('principalId' in buildAwarenessUser({ principal: synthesizedPrincipal, identity })).toBe(
      false,
    );
    expect(
      'principalId' in buildAwarenessUser({ principal: authenticatedPrincipal, identity }),
    ).toBe(true);
  });
});

describe('buildEditorAwarenessState', () => {
  const user = buildAwarenessUser({ principal: authenticatedPrincipal, identity });

  test('publishes WYSIWYG collaborators to document awareness', () => {
    expect(buildEditorAwarenessState(user, false, 123)).toEqual({
      user,
      lastActiveAt: 123,
    });
  });

  test('does not publish source-mode editor presence', () => {
    expect(buildEditorAwarenessState(user, true, 123)).toBeNull();
  });
});
