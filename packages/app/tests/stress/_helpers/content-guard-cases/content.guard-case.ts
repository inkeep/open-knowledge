import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { createBrainAcpRegistry } from '../../../../../server/src/acp/registry.ts';
import { getLogger } from '../../../../../server/src/logger.ts';
import { uploadOverV1 } from '../../../../../server/src/v1-upload.test-helper.ts';
import { brainFileActions } from '../brain-mutation-requests.ts';
import { test as appTest, expect } from '../fixtures.ts';

const test = appTest.extend({
  workerServer: [
    // biome-ignore lint/correctness/noEmptyPattern: Playwright requires fixture parameter destructuring.
    async ({}, use) => {
      const server = z
        .object({ port: z.number(), baseURL: z.string(), contentDir: z.string() })
        .parse(JSON.parse(z.string().parse(process.env.OK_CONTENT_GUARD_SERVER)));
      await use(server);
    },
    { scope: 'worker' },
  ],
});

test.describe.configure({ mode: 'default' });

test.afterEach(({ workerServer }) => {
  rmSync(join(workerServer.contentDir, 'guard-cleaned.md'), { force: true });
});

test('a disk file removed by afterEach passes', ({ workerServer }) => {
  writeFileSync(join(workerServer.contentDir, 'guard-cleaned.md'), '# Cleaned\n');
});

test('a shared ACP registry refresh is not worker content', async ({ workerServer }) => {
  const cachePath = join(workerServer.contentDir, '.openknowledge/agents/acp-registry-cache.json');
  expect(existsSync(cachePath)).toBe(false);
  const payload = JSON.stringify({
    agents: [{ id: 'guard-registry', name: 'Guard registry', version: '1.0.0', distribution: {} }],
  });
  const registry = createBrainAcpRegistry({
    lockDir: join(workerServer.contentDir, '.openknowledge/local'),
    homeDir: workerServer.contentDir,
    log: getLogger('worker-content-guard-case'),
    fetchImpl: async () => new Response(payload),
  });
  await registry.getCatalog();
  expect(readFileSync(cachePath, 'utf8')).toBe(payload);
});

test('page API documents pass', async ({ api }) => {
  await api.createPage('guard-api/page.mdx');
  await api.replaceDoc('guard-api/page.mdx', '# Created through the page API\n');
});

test('server content routes pass', async ({ page, workerServer }) => {
  const folder = await fetch(`${workerServer.baseURL}/v1/brains/local/folders`, {
    method: 'POST',
    headers: { 'openknowledge-connection-type': 'browser', 'content-type': 'application/json' },
    body: JSON.stringify({ path: 'guard-routes/folder' }),
  });
  expect(folder.ok).toBe(true);
  const pageResponse = await fetch(`${workerServer.baseURL}/api/create-page`, {
    method: 'POST',
    headers: { 'openknowledge-connection-type': 'browser', 'content-type': 'application/json' },
    body: JSON.stringify({ path: 'guard-routes/source.md' }),
  });
  expect(pageResponse.ok).toBe(true);
  const duplicate = await brainFileActions(workerServer.baseURL).duplicate({
    kind: 'file',
    path: 'guard-routes/source.md',
  });
  expect(duplicate).toMatchObject({
    status: 201,
    body: { document: { path: expect.stringContaining('guard-routes/') } },
  });
  const move = await page.request.post('/api/rename-path', {
    headers: { 'openknowledge-connection-type': 'browser' },
    data: { kind: 'file', fromPath: 'guard-routes/source', toPath: 'guard-routes/moved' },
  });
  expect(move.ok()).toBe(true);
  const upload = await uploadOverV1(workerServer.baseURL, new TextEncoder().encode('route asset'), {
    name: 'route-asset.bin',
    parentDocumentPath: 'guard-routes/moved.md',
  });
  expect(upload.kind).toBe('completed');
  const skill = await page.request.put('/v1/brains/local/skills/guard-route-skill', {
    headers: { 'openknowledge-connection-type': 'browser' },
    data: {
      frontmatter: { name: 'guard-route-skill', description: 'Route coverage.' },
      body: '# Route skill\n',
    },
  });
  expect(skill.ok()).toBe(true);
});

test('page API calls from Node and both Playwright clients pass', async ({
  page,
  request,
  workerServer,
}) => {
  const response = await fetch(`${workerServer.baseURL}/v1/brains/local/documents`, {
    method: 'POST',
    headers: { 'openknowledge-connection-type': 'browser', 'content-type': 'application/json' },
    body: JSON.stringify({ path: 'guard-api/node.md', content: '' }),
  });
  expect(response.ok).toBe(true);
  const requested = await page.request.post('/v1/brains/local/documents', {
    headers: { 'openknowledge-connection-type': 'browser' },
    data: { path: 'guard-api/request.md', content: '' },
  });
  expect(requested.ok()).toBe(true);
  const standalone = await request.post('/v1/brains/local/documents', {
    headers: { 'openknowledge-connection-type': 'browser' },
    data: { path: 'guard-api/standalone.md', content: '' },
  });
  expect(standalone.ok()).toBe(true);
  await page.goto('/');
  expect(
    await page.evaluate(async () => {
      const created = await fetch('/v1/brains/local/documents', {
        method: 'POST',
        headers: { 'openknowledge-connection-type': 'browser', 'content-type': 'application/json' },
        body: JSON.stringify({ path: 'guard-api/browser.md', content: '' }),
      });
      return created.ok;
    }),
  ).toBe(true);
});

test('unknown files beside the shared ACP cache fail at their writer', ({ workerServer }) => {
  writeFileSync(
    join(workerServer.contentDir, '.openknowledge/agents/guard-unowned.txt'),
    'Left behind\n',
  );
});

test('unremoved direct disk files fail at their writer', async ({ workerServer, api }) => {
  mkdirSync(join(workerServer.contentDir, 'guard-leftovers'), { recursive: true });
  writeFileSync(join(workerServer.contentDir, 'guard-leftovers', 'extra.txt'), 'Left behind\n');
  writeFileSync(join(workerServer.contentDir, 'guard-api', 'page.md'), '# Shadowed sibling\n');
  await api.createPage('guard-api/page.md');
});

test('a direct write right after an observed request fails at its writer', async ({
  workerServer,
}) => {
  const folder = await fetch(`${workerServer.baseURL}/v1/brains/local/folders`, {
    method: 'POST',
    headers: { 'openknowledge-connection-type': 'browser', 'content-type': 'application/json' },
    body: JSON.stringify({ path: 'guard-window/folder' }),
  });
  expect(folder.ok).toBe(true);
  writeFileSync(join(workerServer.contentDir, 'guard-window', 'after.txt'), 'Written later\n');
});
