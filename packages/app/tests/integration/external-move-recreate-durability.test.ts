import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DocumentContentSchema } from '@inkeep/openknowledge-core';
import { CONNECTION_TYPE_HEADER } from '@inkeep/openknowledge-core/client-version';
import { createLocalApiClient } from '@inkeep/openknowledge-core/local-api';
import { DocumentHeadingsSchema } from '@inkeep/openknowledge-core/public-api';
import { afterAll, beforeAll, expect, test } from 'vitest';
import {
  agentWriteMdRequest,
  brainApiUrl,
  createPageRequest,
  createTestClient,
  createTestServer,
  HARNESS_BOOT_TIMEOUT_MS,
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

test('persists an accepted replacement at a recreated path after an external move', async () => {
  const originalName = `original-${randomUUID()}`;
  const destinationName = `destination-${randomUUID()}`;
  const originalPath = join(server.contentDir, `${originalName}.md`);
  const destinationPath = join(server.contentDir, `${destinationName}.md`);
  const original = '# Original first\n\nOriginal body.\n\n## Original second\n';
  const replacement = '# Recreated first\n\nNew body.\n\n## Recreated second\n';

  const api = createLocalApiClient({ validation: 'except-outputs', origin: server.baseUrl });
  writeFileSync(originalPath, original, { encoding: 'utf-8', flag: 'wx' });
  await pollUntil(
    async () => {
      const { decisions } = await api.metrics.watcherDecisions.get();
      return decisions.some(
        (decision) =>
          decision.decision === 'dispatched' &&
          decision.event === 'create' &&
          decision['doc.name'].endsWith(`/${originalName}.md`),
      );
    },
    undefined,
    undefined,
    `the native watcher create dispatch for seeded ${originalName}`,
  );

  const client = await createTestClient(server.port, originalName, { resetOnCleanup: false });
  try {
    expect(client.ytext.toString()).toBe(original);
    let closed = false;
    client.provider.on('close', () => {
      closed = true;
    });

    renameSync(originalPath, destinationPath);
    await pollUntil(
      () => closed && client.doc.getMap('lifecycle').get('status') === 'renamed',
      undefined,
      undefined,
      `the client close and renamed lifecycle after the external move of ${originalName}`,
    );
    expect(existsSync(originalPath)).toBe(false);
    expect(readFileSync(destinationPath, 'utf-8')).toBe(original);
  } finally {
    await client.cleanup();
  }

  const created = await createPageRequest(server.baseUrl, { path: `${originalName}.md` });
  expect(created.status).toBe(201);
  expect(await created.json()).toMatchObject({ document: { path: `${originalName}.md` } });
  expect(readFileSync(originalPath, 'utf-8')).toBe('');

  const written = await agentWriteMdRequest(server.baseUrl, {
    docName: originalName,
    markdown: replacement,
    position: 'replace',
    agentId: `writer-${randomUUID()}`,
  });
  expect(written.status).toBe(200);

  const recreatedDisk = readFileSync(originalPath, 'utf-8');
  const destinationDisk = readFileSync(destinationPath, 'utf-8');
  const liveResponse = await fetch(
    brainApiUrl(server.baseUrl, 'documents/content', { path: `${originalName}.md` }),
    { headers: { [CONNECTION_TYPE_HEADER]: 'cli' } },
  );
  expect(liveResponse.status).toBe(200);
  const live = DocumentContentSchema.parse(await liveResponse.json());
  const headingsResponse = await fetch(
    brainApiUrl(server.baseUrl, `documents/${encodeURIComponent(live.document.id)}/headings`),
    { headers: { [CONNECTION_TYPE_HEADER]: 'cli' } },
  );
  expect(headingsResponse.status).toBe(200);
  const { items: headings } = DocumentHeadingsSchema.parse(await headingsResponse.json());

  expect({
    live: live.content,
    recreatedDisk,
    destinationDisk,
    headings: headings.map(({ text }) => text),
  }).toEqual({
    live: replacement,
    recreatedDisk: replacement,
    destinationDisk: original,
    headings: ['Recreated first', 'Recreated second'],
  });
});
