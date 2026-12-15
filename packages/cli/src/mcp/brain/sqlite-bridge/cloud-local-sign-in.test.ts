import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeFederatedMcpPointer } from '@inkeep/openknowledge-core/server';
import { afterEach, expect, test, vi } from 'vitest';
import { launchUrl } from '../../../utils/open-browser.ts';
import { createCloudBrains } from './cloud.ts';

vi.mock('../../../utils/open-browser.ts', () => ({ launchUrl: vi.fn() }));
afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

test.each([false, true])(
  'local Desktop never opens an installed app when credentials are absent (pointer: %s)',
  async (pointer) => {
    const home = await mkdtemp(join(tmpdir(), 'local-sign-in-'));
    try {
      vi.stubEnv('OK_LOCAL_DEV_PROFILE', home);
      if (pointer)
        writeFederatedMcpPointer(home, {
          resource: 'https://local.localtest.me:8789/mcp',
          issuer: 'https://local.localtest.me:8789/auth',
          keyringService: 'local-test',
        });
      const brains = createCloudBrains({ home, readToken: async () => undefined });
      expect(await brains.list()).toEqual([]);
      expect(launchUrl).not.toHaveBeenCalled();
      expect(brains.notice()).toContain('pnpm run local-dev desktop');
      expect(brains.notice()).not.toContain('openknowledge-cloud://');
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  },
);
