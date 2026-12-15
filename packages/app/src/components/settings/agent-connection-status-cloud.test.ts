import type { HostSnapshot } from '@inkeep/openknowledge-core';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { deriveRowConnectionStatus } from './agent-connection-status';

const CLI_PLUS_SKILL: HostSnapshot = {
  probes: {
    env: 'desktop',
    satisfiers: {
      'codex/cli/user/cli-route': { state: 'satisfied', strictness: ['command_functional'] },
      'codex/skill/user/skill-bundle-copy': {
        state: 'satisfied',
        strictness: ['reclaim_permissive'],
      },
      'codex/mcp/user/config-entry': { state: 'absent' },
      'codex/mcp/project/config-entry': { state: 'absent' },
    },
  },
  detection: { detected: ['codex'], probed: true },
};

const rowStatus = () =>
  deriveRowConnectionStatus({ agentId: 'codex', mode: 'external', snapshot: CLI_PLUS_SKILL });

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('row status for the terminal command plus the global skill', () => {
  test.each([
    ['the Cloud desktop app', { okDesktop: { config: { mcpLauncher: 'cloud' } } }],
    ['the Stable desktop app', { okDesktop: { config: { mcpLauncher: 'standard' } } }],
    ['a window without a desktop bridge', {}],
  ])('reads connected in %s', (_where, window) => {
    vi.stubGlobal('window', window);
    expect(rowStatus()).toBe('connected');
  });
});
