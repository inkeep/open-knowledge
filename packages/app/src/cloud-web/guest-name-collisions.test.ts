import { describe, expect, test } from 'vitest';
import { guestNameCollisions } from './guest-name-collisions';
import type { GuestWorkspace } from './shared-files';

const guest = (workspaceId: string, name: string): GuestWorkspace => ({
  workspaceId,
  alias: workspaceId,
  name,
  files: [],
});

describe('guestNameCollisions', () => {
  test('a remembered current guest no longer listed still shares its name with a listed guest of the same name', () => {
    const remembered = guest('ws-cedar-2', 'Cedar');
    const listed = [guest('ws-cedar-3', 'Cedar'), guest('ws-birch', 'Birch')];

    const collisions = guestNameCollisions(listed, remembered);

    expect.soft(collisions.currentSharesName).toBe(true);
    expect.soft(collisions.sharingIds).toContain('ws-cedar-3');
  });

  test('a lone remembered current guest with no same-named peer shows only its name', () => {
    const remembered = guest('ws-cedar-2', 'Cedar');
    const listed = [guest('ws-birch', 'Birch')];

    const collisions = guestNameCollisions(listed, remembered);

    expect(collisions.currentSharesName).toBe(false);
    expect([...collisions.sharingIds]).toEqual([]);
  });

  test('a current guest that is also listed does not collide with itself', () => {
    const cedar = guest('ws-cedar-2', 'Cedar');
    const listed = [cedar, guest('ws-birch', 'Birch')];

    const collisions = guestNameCollisions(listed, { ...cedar });

    expect(collisions.currentSharesName).toBe(false);
    expect([...collisions.sharingIds]).toEqual([]);
  });

  test('two listed guests with the same name both share it', () => {
    const listed = [
      guest('ws-cedar-2', 'Cedar'),
      guest('ws-cedar-3', 'Cedar'),
      guest('ws-birch', 'Birch'),
    ];

    const collisions = guestNameCollisions(listed, null);

    expect(collisions.currentSharesName).toBe(false);
    expect([...collisions.sharingIds].sort()).toEqual(['ws-cedar-2', 'ws-cedar-3']);
  });
});
