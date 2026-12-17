import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { HARNESS_BOOT_TIMEOUT_MS } from './harness-boot-timeout';
import { fetchWithHostHeader } from './host-header-request.test-helper';
import {
  agentWriteMdRequest,
  createTestServer,
  type PublicApiErrorBody,
  readAgentPresence,
  type TestServer,
} from './test-harness';

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer();
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

async function presenceMap() {
  return readAgentPresence(server);
}

async function writeAs(
  markdown: string,
  body: {
    documentPath: string;
    position: 'replace' | 'append';
    agentId: string;
    agentName: string;
  },
): Promise<string> {
  const response = await agentWriteMdRequest(server, { markdown, ...body });
  expect(response.status, await response.clone().text()).toBe(200);
  const avatar = async () =>
    Object.entries(await presenceMap()).find(
      ([, entry]) => entry.displayName === body.agentName && entry.currentDoc === body.documentPath,
    )?.[0];
  await expect.poll(avatar).toBeDefined();
  return (await avatar()) ?? '';
}

describe('multi-agent presence — Tier 1 regression gate (FR-8)', () => {
  test('two agents on the same doc coexist as distinct presence entries', async () => {
    const doc = `mp-same-doc-${crypto.randomUUID().slice(0, 8)}.md`;
    const uuidA = `uuid-a-${crypto.randomUUID().slice(0, 8)}`;
    const uuidB = `uuid-b-${crypto.randomUUID().slice(0, 8)}`;

    const keyA = await writeAs('# Claude was here', {
      documentPath: doc,
      position: 'replace',
      agentId: uuidA,
      agentName: 'Claude',
    });
    const keyB = await writeAs('# Cursor was here', {
      documentPath: doc,
      position: 'append',
      agentId: uuidB,
      agentName: 'Cursor',
    });

    expect(keyA).not.toBe(keyB);
    await expect.poll(async () => (await presenceMap())[keyB]?.mode).toBe('idle');
    const map = await presenceMap();
    expect(map[keyA]).toBeDefined();
    expect(map[keyB]).toBeDefined();

    expect(map[keyA].displayName).toBe('Claude');
    expect(map[keyA].currentDoc).toBe(doc);
    expect(map[keyA].mode).toBe('idle');
    expect(typeof map[keyA].color).toBe('string');
    expect(map[keyA].color.length).toBeGreaterThan(0);

    expect(map[keyB].displayName).toBe('Cursor');
    expect(map[keyB].currentDoc).toBe(doc);
    expect(map[keyB].mode).toBe('idle');

    expect(Date.parse(map[keyB].lastSeenAt)).toBeGreaterThanOrEqual(
      Date.parse(map[keyA].lastSeenAt),
    );
  });

  test("agent moves to a different doc — their currentDoc updates, other agent's stays", async () => {
    const docFoo = `mp-foo-${crypto.randomUUID().slice(0, 8)}.md`;
    const docBar = `mp-bar-${crypto.randomUUID().slice(0, 8)}.md`;
    const uuidA = `uuid-a-${crypto.randomUUID().slice(0, 8)}`;
    const uuidB = `uuid-b-${crypto.randomUUID().slice(0, 8)}`;

    const keyA = await writeAs('# A on foo', {
      documentPath: docFoo,
      position: 'replace',
      agentId: uuidA,
      agentName: 'Claude',
    });
    const keyB = await writeAs('# B on foo', {
      documentPath: docFoo,
      position: 'append',
      agentId: uuidB,
      agentName: 'Cursor',
    });

    expect(
      await writeAs('# B on bar', {
        documentPath: docBar,
        position: 'replace',
        agentId: uuidB,
        agentName: 'Cursor',
      }),
    ).toBe(keyB);

    const map = await presenceMap();
    expect(map[keyA].currentDoc).toBe(docFoo);
    expect(map[keyB].currentDoc).toBe(docBar);
  });

  test('GET /v1/local/metrics/agent-presence returns the broadcaster map', async () => {
    const doc = `mp-metrics-${crypto.randomUUID().slice(0, 8)}.md`;
    const uuid = `uuid-metrics-${crypto.randomUUID().slice(0, 8)}`;

    const key = await writeAs('# metrics probe', {
      documentPath: doc,
      position: 'replace',
      agentId: uuid,
      agentName: 'Claude',
    });

    const presence = await readAgentPresence(server);
    expect(presence[key]).toBeDefined();
    expect(presence[key]?.displayName).toBe('Claude');
    expect(presence[key]?.currentDoc).toBe(doc);
  });

  test('GET /v1/local/metrics/agent-presence rejects DNS-rebinding Host with the 403 FORBIDDEN envelope', async () => {
    const res = await fetchWithHostHeader(
      `http://127.0.0.1:${server.port}/v1/local/metrics/agent-presence`,
      'attacker.example.com',
    );
    expect(res.status).toBe(403);
    expect(res.headers.get('content-type')).toBe('application/json');
    const body = (await res.json()) as PublicApiErrorBody;
    expect(body.code).toBe('HOST_NOT_ALLOWED');
    expect(body.message.startsWith('Host header not allowed.')).toBe(true);
  });
});
