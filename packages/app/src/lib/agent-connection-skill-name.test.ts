import {
  CENTRAL_SKILL_STORE_PATH_ID,
  editorPathId,
  OK_CHANNEL_ENV,
} from '@inkeep/openknowledge-core';
import { afterEach, expect, test, vi } from 'vitest';
import { connectionPathDisplay } from './agent-connection-paths';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.resetModules();
});

test.each(['stable', 'cloud'] as const)(
  '%s skill paths name the bundle owned by the producer',
  async (channel) => {
    vi.stubEnv(OK_CHANNEL_ENV, channel);
    vi.stubGlobal('window', {
      okDesktop: { config: { mcpLauncher: channel === 'cloud' ? 'cloud' : 'standard' } },
    });
    vi.resetModules();
    const { BUNDLE_SKILL_NAME } = await import('../../../server/src/skill-bundles');
    expect(connectionPathDisplay(editorPathId('editor-user-skill-root', 'cursor'))).toBe(
      `~/.cursor/skills/${BUNDLE_SKILL_NAME.discovery}/`,
    );
    expect(connectionPathDisplay(CENTRAL_SKILL_STORE_PATH_ID)).toBe(
      `~/.agents/skills/${BUNDLE_SKILL_NAME.discovery}/`,
    );
  },
);
