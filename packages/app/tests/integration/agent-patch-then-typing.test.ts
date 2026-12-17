import { afterAll, beforeAll, describe, test } from 'vitest';
import { typeAfterAnAgentPatchShortensAnEarlierLine } from './agent-patch-then-typing.test-helper';
import { HARNESS_BOOT_TIMEOUT_MS } from './harness-boot-timeout';
import { agentWriteMd, createTestServer, type TestServer } from './test-harness';

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer();
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

describe('typing after an agent patch shortens an earlier line', () => {
  test('the line typed before the patch keeps every character', async () => {
    const documentPath = `patch-then-typing-${crypto.randomUUID()}.md`;
    await agentWriteMd(server, 'seed paragraph\n', { documentPath, position: 'replace' });
    await typeAfterAnAgentPatchShortensAnEarlierLine(server, server.port, documentPath);
  });
});
