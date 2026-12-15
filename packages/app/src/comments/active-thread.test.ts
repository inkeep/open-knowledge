import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  emitOpenThread,
  getActiveThread,
  pointAtThread,
  releaseThread,
  subscribeActiveThread,
} from './thread-bus';

beforeEach(() => {
  for (const threadId of ['a', 'b']) {
    releaseThread('hover', threadId);
    releaseThread('focus', threadId);
  }
  emitOpenThread(null);
});

describe('active thread', () => {
  it('starts on nothing', () => {
    expect(getActiveThread()).toBeNull();
  });

  it('follows the pointer', () => {
    pointAtThread('hover', 'a');
    expect(getActiveThread()).toBe('a');
    releaseThread('hover', 'a');
    expect(getActiveThread()).toBeNull();
  });

  it('ignores a stale leave from the card the pointer already left', () => {
    pointAtThread('hover', 'a');
    pointAtThread('hover', 'b');
    releaseThread('hover', 'a');
    expect(getActiveThread()).toBe('b');
  });

  it('keeps the open thread active underneath the pointer', () => {
    emitOpenThread('p');
    expect(getActiveThread()).toBe('p');
    pointAtThread('hover', 'a');
    expect(getActiveThread()).toBe('a');
    releaseThread('hover', 'a');
    expect(getActiveThread()).toBe('p');
    emitOpenThread(null);
    expect(getActiveThread()).toBeNull();
  });

  it('keeps focus in a card while the pointer passes over another', () => {
    emitOpenThread('p');
    pointAtThread('focus', 'a');
    pointAtThread('hover', 'b');
    expect(getActiveThread()).toBe('b');
    releaseThread('hover', 'b');
    expect(getActiveThread()).toBe('a');
    releaseThread('focus', 'a');
    expect(getActiveThread()).toBe('p');
  });

  it('notifies subscribers only when the answer changes', () => {
    const listener = vi.fn();
    const unsubscribe = subscribeActiveThread(listener);
    pointAtThread('hover', 'a');
    pointAtThread('hover', 'a');
    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
    pointAtThread('hover', 'b');
    expect(listener).toHaveBeenCalledTimes(1);
  });
});
