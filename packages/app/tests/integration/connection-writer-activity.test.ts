import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { HARNESS_BOOT_TIMEOUT_MS } from './harness-boot-timeout';
import { agentWriteMdRequest, createTestServer, type TestServer } from './test-harness';

let server: TestServer;

beforeAll(async () => {
  server = await createTestServer();
}, HARNESS_BOOT_TIMEOUT_MS);

afterAll(async () => {
  await server.cleanup();
});

describe.each([
  {
    label: 'its connection id alone',
    writer: { agentId: 'connection-writer' },
    storeSession: /^api-caller-/,
  },
  {
    label: 'its connection id and agent name',
    writer: { agentId: 'named-writer', agentName: 'scribe' },
    storeSession: /^api-caller-[\w-]{43}$/,
  },
])('a writer identified by $label', ({ writer, storeSession }) => {
  const doc = `connection-writer-activity/${writer.agentId}.md`;
  let connection: string;

  beforeAll(async () => {
    const response = await agentWriteMdRequest(server, {
      markdown: '# Written\n\nFirst line.\n',
      documentPath: doc,
      position: 'replace',
      ...writer,
    });
    expect(response.ok).toBe(true);
    const { sessionId: session } = (await response.json()) as { sessionId: string };
    expect(session).toMatch(storeSession);
    connection = session;
  }, HARNESS_BOOT_TIMEOUT_MS);

  test('a second write by the same connection lands on the same session', async () => {
    const response = await agentWriteMdRequest(server, {
      markdown: 'Second line.',
      documentPath: doc,
      position: 'append',
      ...writer,
    });
    expect(response.ok).toBe(true);
    expect(await response.json()).toMatchObject({ sessionId: connection });
    const session = server.sessionManager.getLiveSession(doc, `agent-${connection}`);
    expect(session?.dc.document.getText('source').toString()).toContain('First line.');
    expect(session?.dc.document.getText('source').toString()).toContain('Second line.');
  });
});
