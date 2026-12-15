import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  BRAIN_OPEN,
  brainOpenAllowsEditing,
  brainOpenStateOf,
  getBrainOpenState,
  setBrainOpenState,
  subscribeBrainOpenState,
  subscribeEditingResumed,
} from './brain-open-store';
import { switchBrainScope } from './brain-scope';

afterEach(() => {
  setBrainOpenState(BRAIN_OPEN);
});

const FAILED = {
  phase: 'failed',
  reason: 'copy-mismatch',
  failures: [{ file: 'notes/a.md', mismatch: 'history' }],
  failureCount: 2,
} as const;

describe('brain open store', () => {
  test('a host that says nothing about the open leaves the brain editable', () => {
    expect(brainOpenStateOf(undefined)).toBe(BRAIN_OPEN);
    expect(brainOpenStateOf({ phase: 'open' })).toBe(BRAIN_OPEN);
    expect(getBrainOpenState()).toBe(BRAIN_OPEN);
    expect(brainOpenAllowsEditing()).toBe(true);
  });

  test('editing waits while the open is checked and stays off after a failed check', () => {
    setBrainOpenState(brainOpenStateOf({ phase: 'checking', done: 4, total: 10 }));
    expect(getBrainOpenState()).toEqual({ phase: 'checking', done: 4, total: 10 });
    expect(brainOpenAllowsEditing()).toBe(false);

    setBrainOpenState(brainOpenStateOf(FAILED));
    expect(getBrainOpenState()).toEqual({
      phase: 'failed',
      failures: FAILED.failures,
      failureCount: 2,
    });
    expect(brainOpenAllowsEditing()).toBe(false);

    setBrainOpenState(brainOpenStateOf({ phase: 'open' }));
    expect(brainOpenAllowsEditing()).toBe(true);
  });

  test('subscribers hear each change and not a repeat of the open state', () => {
    const listener = vi.fn();
    const unsubscribe = subscribeBrainOpenState(listener);

    setBrainOpenState(brainOpenStateOf({ phase: 'open' }));
    setBrainOpenState(brainOpenStateOf({ phase: 'checking', done: 0, total: 3 }));
    setBrainOpenState(brainOpenStateOf({ phase: 'checking', done: 1, total: 3 }));
    unsubscribe();
    setBrainOpenState(BRAIN_OPEN);

    expect(listener).toHaveBeenCalledTimes(2);
  });

  test('editing resumes once each time a held brain opens, and not on other changes', () => {
    const resumed = vi.fn();
    const unsubscribe = subscribeEditingResumed(resumed);

    setBrainOpenState(brainOpenStateOf({ phase: 'checking', done: 0, total: 3 }));
    setBrainOpenState(brainOpenStateOf({ phase: 'checking', done: 2, total: 3 }));
    setBrainOpenState(brainOpenStateOf(FAILED));
    expect(resumed).not.toHaveBeenCalled();
    setBrainOpenState(BRAIN_OPEN);
    expect(resumed).toHaveBeenCalledTimes(1);
    setBrainOpenState(brainOpenStateOf({ phase: 'checking', done: 0, total: 3 }));
    setBrainOpenState(BRAIN_OPEN);
    expect(resumed).toHaveBeenCalledTimes(2);

    unsubscribe();
    setBrainOpenState(brainOpenStateOf({ phase: 'checking', done: 0, total: 3 }));
    setBrainOpenState(BRAIN_OPEN);
    expect(resumed).toHaveBeenCalledTimes(2);
  });

  test('a listener added while editing is held hears the open', () => {
    setBrainOpenState(brainOpenStateOf({ phase: 'checking', done: 0, total: 3 }));
    const resumed = vi.fn();
    const unsubscribe = subscribeEditingResumed(resumed);

    setBrainOpenState(BRAIN_OPEN);
    unsubscribe();

    expect(resumed).toHaveBeenCalledOnce();
  });

  test('switching brain forgets the last brain open state', () => {
    setBrainOpenState(brainOpenStateOf(FAILED));

    switchBrainScope({ brainPath: '/p/other' });

    expect(getBrainOpenState()).toBe(BRAIN_OPEN);
  });
});
