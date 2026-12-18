import { afterEach, expect, test, vi } from 'vitest';
import { AGENT_FILE_CLAIM_GRACE_MS, AgentFileClaims } from './agent-file-claims.ts';

afterEach(() => {
  vi.useRealTimers();
});

const credit = (session: string) => ({
  principal: session,
  session,
  writer: {
    principalId: 'person-1',
    clientId: null,
    connectionType: 'desktop_acp_mcp' as const,
    sessionId: session,
    sessionName: 'agent',
  },
});

test('a tool call completing in one chat leaves another chat’s call with the same id claimed', () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const claims = new AgentFileClaims();
  claims.claim('a.md', 'call_1', credit('session-a'));
  claims.claim('b.md', 'call_1', credit('session-b'));

  claims.release('session-a', 'call_1');
  vi.setSystemTime(Date.now() + AGENT_FILE_CLAIM_GRACE_MS + 1);

  expect(claims.creditFor('a.md')).toBeUndefined();
  expect(claims.creditFor('b.md')).toEqual(credit('session-b'));
});
