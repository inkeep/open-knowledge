import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import {
  brainApiUrl,
  cliFetch,
  createTestClient,
  createTestServer,
  type TestServer,
} from './test-harness.ts';

describe('skill CRDT docs — end to end', () => {
  let server: TestServer;

  beforeEach(async () => {
    server = await createTestServer();
  });
  afterEach(async () => {
    await server.cleanup();
  });

  async function pollFor(path: string, timeoutMs = 3000): Promise<boolean> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (existsSync(path)) return true;
      await new Promise((r) => setTimeout(r, 50));
    }
    return existsSync(path);
  }

  test('PUT /v1/brains/local/skills/{name} creates IN-PLACE, then routes edits through the open real doc', async () => {
    const createRes = await cliFetch(brainApiUrl(server.port, 'skills/put-routed'), {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        body: '# Routed\n\nVia CRDT.\n',
        frontmatter: { name: 'put-routed', description: 'Use when proving the CRDT write path.' },
      }),
    });
    expect(createRes.status).toBe(201);
    const createBody = (await createRes.json()) as { skill: { path: string }; created: boolean };
    expect(createBody.created).toBe(true);
    expect(createBody.skill.path.startsWith('.openknowledge/skills/')).toBe(false);
    const skillFile = resolve(server.contentDir, createBody.skill.path);
    expect(await pollFor(skillFile)).toBe(true);

    const docName = createBody.skill.path.replace(/\.md$/i, '');
    const client = await createTestClient(server.port, docName, { skipInvariantWatcher: true });
    const editRes = await cliFetch(brainApiUrl(server.port, 'skills/put-routed'), {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        body: '# Routed\n\nEdited via CRDT.\n',
        frontmatter: { name: 'put-routed', description: 'Use when proving the CRDT write path.' },
      }),
    });
    expect(editRes.status).toBe(200);

    const expected =
      '---\nname: put-routed\ndescription: Use when proving the CRDT write path.\n---\n# Routed\n\nEdited via CRDT.\n';
    const start = Date.now();
    while (Date.now() - start < 5000 && client.ytext.toString() !== expected) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(client.ytext.toString()).toBe(expected);
    await expect.poll(() => readFileSync(skillFile, 'utf-8'), { timeout: 5000 }).toBe(expected);

    await client.cleanup();
  });
});
