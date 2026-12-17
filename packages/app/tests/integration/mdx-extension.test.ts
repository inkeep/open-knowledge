import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { HARNESS_BOOT_TIMEOUT_MS } from './harness-boot-timeout';
import {
  agentWriteMd,
  createTestClient,
  createTestServer,
  pollUntil,
  type TestServer,
} from './test-harness';

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer();
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

describe('.mdx extension end-to-end', () => {
  test('watcher picks up a .mdx file and CRDT mirrors its content', async () => {
    const documentPath = `mdx-read-${crypto.randomUUID()}.mdx`;
    const filePath = join(server.contentDir, documentPath);
    writeFileSync(filePath, '# Hello from MDX\n\nInitial MDX content.\n', 'utf-8');
    await wait(500);

    const client = await createTestClient(server.port, documentPath);
    try {
      await pollUntil(() => client.ytext.toString().includes('Hello from MDX'), 5000);
      expect(client.ytext.toString()).toContain('Initial MDX content');
    } finally {
      await client.cleanup();
    }
  });

  test('collision: when both .md and .mdx exist, .mdx wins and agent write targets .mdx', async () => {
    const stem = `mdx-collision-${crypto.randomUUID()}`;
    const documentPath = `${stem}.mdx`;
    const mdPath = join(server.contentDir, `${stem}.md`);
    const mdxPath = join(server.contentDir, documentPath);

    writeFileSync(mdPath, '# MD content\n', 'utf-8');
    writeFileSync(mdxPath, '# MDX content\n', 'utf-8');
    await wait(600);

    const client = await createTestClient(server.port, documentPath);
    try {
      await pollUntil(() => client.ytext.toString().includes('MDX content'), 5000);
      expect(client.ytext.toString()).not.toContain('MD content');

      await agentWriteMd(server.port, '\n\nCollision append.\n', {
        documentPath,
        position: 'append',
      });
      await wait(800);

      const mdxAfter = readFileSync(mdxPath, 'utf-8');
      const mdAfter = readFileSync(mdPath, 'utf-8');
      expect(mdxAfter).toContain('Collision append');
      expect(mdAfter).not.toContain('Collision append');
    } finally {
      await client.cleanup();
    }
  });

  test('agent write to a .mdx-backed documentPath writes back to the .mdx file', async () => {
    const stem = `mdx-writeback-${crypto.randomUUID()}`;
    const documentPath = `${stem}.mdx`;
    const mdxPath = join(server.contentDir, documentPath);
    const mdPath = join(server.contentDir, `${stem}.md`);
    writeFileSync(mdxPath, '# Seed\n', 'utf-8');
    await wait(500);

    const client = await createTestClient(server.port, documentPath);
    try {
      await pollUntil(() => client.ytext.toString().includes('Seed'), 5000);

      await agentWriteMd(server.port, '\n\nAppended by agent.\n', {
        documentPath,
        position: 'append',
      });

      await wait(800);

      const mdxAfter = readFileSync(mdxPath, 'utf-8');
      expect(mdxAfter).toContain('Appended by agent');
      expect(existsSync(mdPath)).toBe(false);
    } finally {
      await client.cleanup();
    }
  });
});
