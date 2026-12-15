import { expect, test } from 'vitest';
import { agentExpiresAt } from './agent-expiry.ts';

const now = 1_000_000_000;

test('an agent with no heartbeat expires ten minutes after its last request', () => {
  expect(agentExpiresAt({ lastSeen: now, heartbeatAt: null })).toBe(now + 10 * 60_000);
});

test('a heartbeating stdio session expires three minutes after its last heartbeat, however old its last request', () => {
  expect(agentExpiresAt({ lastSeen: now - 60 * 60_000, heartbeatAt: now })).toBe(now + 3 * 60_000);
});
