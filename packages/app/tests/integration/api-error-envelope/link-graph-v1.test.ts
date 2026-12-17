import {
  BacklinkCountsSuccessSchema,
  BacklinksSuccessSchema,
  DeadLinksSuccessSchema,
  ForwardLinksSuccessSchema,
  HubsSuccessSchema,
  LinkGraphSuccessSchema,
  OrphansSuccessSchema,
  TagsForNameSuccessSchema,
  TagsListSuccessSchema,
} from '@inkeep/openknowledge-core';
import { CONNECTION_TYPE_HEADER } from '@inkeep/openknowledge-core/client-version';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import type { z } from 'zod';
import { HARNESS_BOOT_TIMEOUT_MS } from '../harness-boot-timeout';
import {
  agentWriteMdRequest,
  brainApiUrl,
  createTestServer,
  fetchBacklinkCounts,
  fetchBacklinks,
  fetchDeadLinks,
  fetchForwardLinks,
  fetchLinkGraph,
  fetchTaggedDocuments,
  type PublicApiErrorBody,
  pollUntil,
  type TestServer,
} from '../test-harness';

let server: TestServer;

const LIVE_PATH = 'alpha.md';
const ABSENT_PATH = 'any-doc.md';

beforeAll(async () => {
  server = await createTestServer();
  const written = await agentWriteMdRequest(server.port, {
    documentPath: 'alpha.md',
    markdown: '# Alpha\n\nNo links here.\n',
    position: 'replace',
  });
  if (!written.ok) throw new Error(`alpha write failed: ${written.status}`);
  await pollUntil(
    async () => (await fetchBacklinks(server.port, LIVE_PATH)).status === 200,
    HARNESS_BOOT_TIMEOUT_MS,
    50,
    'alpha.md to be a live document the link reads name',
  );
}, 2 * HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

async function expectSuccess<T>(response: Promise<Response>, schema: z.ZodType<T>): Promise<T> {
  const res = await response;
  expect(res.status).toBe(200);
  expect(res.headers.get('content-type')).toMatch(/^application\/json/);
  return schema.parse(await res.json());
}

async function expectError(
  response: Promise<Response>,
  status: number,
  code: string,
): Promise<PublicApiErrorBody> {
  const res = await response;
  expect(res.status).toBe(status);
  const body = (await res.json()) as PublicApiErrorBody;
  expect(body.code).toBe(code);
  expect(typeof body.message).toBe('string');
  return body;
}

const read = (path: string, query: Record<string, string | number> = {}) =>
  fetch(brainApiUrl(server.port, path, query), { headers: { [CONNECTION_TYPE_HEADER]: 'cli' } });

describe('link and tag reads on /v1', () => {
  test('every read answers its success schema', async () => {
    const backlinks = await expectSuccess(
      fetchBacklinks(server.port, LIVE_PATH),
      BacklinksSuccessSchema,
    );
    expect(backlinks).toEqual({
      items: [],
      nextCursor: null,
      unindexedDocuments: [],
      unindexedDocumentCount: 0,
    });

    const counts = await expectSuccess(
      fetchBacklinkCounts(server.port, { paths: [LIVE_PATH, 'beta.md', 'gamma.md'] }),
      BacklinkCountsSuccessSchema,
    );
    expect(counts.counts).toEqual({ [LIVE_PATH]: 0 });

    const forward = await expectSuccess(
      fetchForwardLinks(server.port, LIVE_PATH),
      ForwardLinksSuccessSchema,
    );
    expect(forward.items).toEqual([]);

    await expectSuccess(fetchLinkGraph(server.port), LinkGraphSuccessSchema);
    await expectSuccess(
      fetchLinkGraph(server.port, { path: LIVE_PATH, degrees: 1 }),
      LinkGraphSuccessSchema,
    );

    await expectSuccess(fetchDeadLinks(server.port), DeadLinksSuccessSchema);
    await expectSuccess(fetchDeadLinks(server.port, [LIVE_PATH]), DeadLinksSuccessSchema);

    await expectSuccess(read('links/orphans'), OrphansSuccessSchema);
    await expectSuccess(read('links/orphans', { mode: 'incoming' }), OrphansSuccessSchema);

    await expectSuccess(read('links/hubs'), HubsSuccessSchema);
    await expectSuccess(read('links/hubs', { limit: 5 }), HubsSuccessSchema);

    await expectSuccess(read('tags'), TagsListSuccessSchema);
    const tagged = await expectSuccess(
      fetchTaggedDocuments(server.port, 'anything'),
      TagsForNameSuccessSchema,
    );
    expect(tagged).toEqual({ items: [], nextCursor: null });
  });

  test.each([ABSENT_PATH, '../etc'])(
    'a path that names no live document (%s) answers NOT_FOUND on every read that names one',
    async (path) => {
      await expectError(fetchBacklinks(server.port, path), 404, 'NOT_FOUND');
      await expectError(fetchForwardLinks(server.port, path), 404, 'NOT_FOUND');
      await expectError(fetchLinkGraph(server.port, { path, degrees: 1 }), 404, 'NOT_FOUND');
      await expectError(fetchDeadLinks(server.port, [path]), 404, 'NOT_FOUND');
    },
  );

  test.each([
    ['backlinks without path', () => read('links/backlinks')],
    ['backlink counts without paths', () => fetchBacklinkCounts(server.port, {})],
    ['forward links without path', () => read('links/forward')],
    ['a graph with degrees but no path', () => fetchLinkGraph(server.port, { degrees: 1 })],
    ['a graph with a path but no degrees', () => fetchLinkGraph(server.port, { path: LIVE_PATH })],
    [
      'a graph with negative degrees',
      () => fetchLinkGraph(server.port, { path: LIVE_PATH, degrees: -1 }),
    ],
    ['an unknown orphan mode', () => read('links/orphans', { mode: 'sideways' })],
    ['a hubs limit below 1', () => read('links/hubs', { limit: -3 })],
  ])('%s is refused with BAD_REQUEST', async (_label, send) => {
    await expectError(send(), 400, 'BAD_REQUEST');
  });

  test('the handler names the reason for a refused query', async () => {
    const degrees = await expectError(
      fetchLinkGraph(server.port, { degrees: 1 }),
      400,
      'BAD_REQUEST',
    );
    expect(degrees).not.toHaveProperty('defined');
    expect(degrees).toMatchObject({
      message: 'Pass path and degrees together, or neither.',
    });
  });
});
