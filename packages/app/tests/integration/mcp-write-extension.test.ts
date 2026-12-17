import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { HARNESS_BOOT_TIMEOUT_MS } from './harness-boot-timeout';
import {
  agentWriteMdRequest,
  createTestServer,
  pollUntil,
  type TestServer,
} from './test-harness.ts';

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer();
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

test('a /v1 write to a .mdx path creates a .mdx file and no .md sibling', async () => {
  const documentPath = `mdx-path-${randomUUID().slice(0, 8)}`;

  const response = await agentWriteMdRequest(server, {
    documentPath: `${documentPath}.mdx`,
    markdown: '# Hello MDX\n\nFrom a .mdx path.\n',
    position: 'replace',
  });
  expect(response.status, await response.clone().text()).toBe(200);

  await pollUntil(() => existsSync(join(server.contentDir, `${documentPath}.mdx`)));
  expect(existsSync(join(server.contentDir, `${documentPath}.md`))).toBe(false);
});
