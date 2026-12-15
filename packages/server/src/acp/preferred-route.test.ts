import { describe, expect, test } from 'vitest';
import { type AgentBrainCli, preferredRoute } from './thread-manager.ts';

const cli = (sandboxed: boolean): AgentBrainCli =>
  ({
    binDir: '/bin',
    pin: {},
    ...(sandboxed ? { sandboxAccess: {} } : {}),
  }) as unknown as AgentBrainCli;
const agent = (id: string) => ({ source: 'registry' as const, id });

describe('preferredRoute', () => {
  test('prefers the CLI whenever the agent can run it here', () => {
    expect(preferredRoute({ agentCli: cli(false), agentRef: agent('claude-acp') })).toBe('cli');
    expect(preferredRoute({ agentCli: cli(true), agentRef: agent('codex-acp') })).toBe('cli');
  });

  test('falls back to MCP when the CLI is missing or the sandbox cannot reach it', () => {
    expect(preferredRoute({ agentCli: undefined, agentRef: agent('claude-acp') })).toBe('mcp');
    expect(preferredRoute({ agentCli: cli(false), agentRef: agent('codex-acp') })).toBe('mcp');
    expect(
      preferredRoute({ agentCli: cli(true), agentRef: { source: 'custom', id: 'codex-acp' } }),
    ).toBe('mcp');
  });
});
