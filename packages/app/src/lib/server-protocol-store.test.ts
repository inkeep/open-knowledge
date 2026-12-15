import { PROTOCOL_VERSION } from '@inkeep/openknowledge-core';
import { afterEach, describe, expect, test } from 'vitest';
import {
  classifyProtocolDrift,
  getObservedProtocolVersion,
  resetObservedProtocolVersionForTests,
  setObservedProtocolVersion,
} from './server-protocol-store';

afterEach(() => {
  resetObservedProtocolVersionForTests();
});

describe('classifyProtocolDrift', () => {
  test('a server that reports no protocol version is unknown, not drifted', () => {
    expect(classifyProtocolDrift(null)).toBe('unknown');
  });

  test('the shipped protocol version matches', () => {
    expect(classifyProtocolDrift(PROTOCOL_VERSION)).toBe('match');
  });

  test('any other version drifts in both directions', () => {
    expect(classifyProtocolDrift(PROTOCOL_VERSION + 1)).toBe('drift');
    expect(classifyProtocolDrift(PROTOCOL_VERSION - 1)).toBe('drift');
  });
});

describe('setObservedProtocolVersion', () => {
  test('an absent field clears the observation rather than recording zero', () => {
    setObservedProtocolVersion(7);
    expect(getObservedProtocolVersion()).toBe(7);
    setObservedProtocolVersion(undefined);
    expect(getObservedProtocolVersion()).toBeNull();
  });
});
