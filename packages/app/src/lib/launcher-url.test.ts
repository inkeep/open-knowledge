import { describe, expect, it } from 'vitest';
import { launcherAfterSignOut, signOutOutcome } from './launcher-url';

const origin = 'https://cloud.example';

describe('launcher URLs', () => {
  it('lands a sign-out on the bare address, with no query', () => {
    expect(launcherAfterSignOut(origin)).toBe('https://cloud.example/');
  });

  it('requires confirmed browser revocation from the server response', () => {
    expect(signOutOutcome({ success: true })).toBeNull();
    expect(signOutOutcome({ projects: 2, unreachable: ['p2'] })).toBe('partial');
    expect(signOutOutcome({ projects: null, unreachable: null })).toBe('partial');
    expect(signOutOutcome({ projects: 2 })).toBe('partial');
    expect(signOutOutcome(null)).toBe('partial');
  });
});
