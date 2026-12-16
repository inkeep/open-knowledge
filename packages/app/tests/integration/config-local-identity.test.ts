import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BrainBootstrapSchema } from '@inkeep/openknowledge-core/public-api';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { HARNESS_BOOT_TIMEOUT_MS } from './harness-boot-timeout';
import { createTestServer, type TestServer } from './test-harness';

let server: TestServer;
let gitHome: string;

beforeAll(async () => {
  gitHome = mkdtempSync(join(tmpdir(), 'ok-local-identity-git-'));
  const gitConfig = join(gitHome, 'global.gitconfig');
  writeFileSync(gitConfig, '[user]\n\tname = Ada Lovelace\n\temail = ada@example.com\n');
  vi.stubEnv('GIT_CONFIG_GLOBAL', gitConfig);
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
  server = await createTestServer();
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
  vi.unstubAllEnvs();
  rmSync(gitHome, { recursive: true, force: true });
});

test('the local config names the person this computer acts as', async () => {
  const res = await fetch(`http://127.0.0.1:${server.port}/v1/brains/local/bootstrap`);
  expect(res.status).toBe(200);
  const config = BrainBootstrapSchema.parse(await res.json());
  expect(config.localIdentity).toEqual({
    id: expect.stringMatching(
      /^local-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    ),
    displayName: 'Ada Lovelace',
    displayEmail: 'ada@example.com',
    source: 'git_config',
  });
});
