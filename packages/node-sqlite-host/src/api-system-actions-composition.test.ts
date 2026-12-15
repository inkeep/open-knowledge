import { getLogger } from '@inkeep/openknowledge-server';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import { rawRequest } from '../../server/src/synthetic-http.test-helper.ts';
import { bootFolderHostRig, type FolderHostRig } from './folder-host-rig.test-helper.ts';

let server: FolderHostRig;

beforeAll(async () => {
  server = await bootFolderHostRig({ 'alpha.md': '# Alpha\n\nBody.\n' });
}, 60_000);

afterAll(async () => {
  await server?.close();
});

describe('handoff over the composed listener at /v1/local', () => {
  const handoffUrl = () => `${server.url}/v1/local/agents/hand-off`;

  test('a wrong verb answers the route-not-found envelope', async () => {
    const res = await fetch(handoffUrl(), { headers: { 'openknowledge-connection-type': 'cli' } });
    expect(res.status).toBe(404);
    expect(res.headers.get('allow')).toBeNull();
    expect(await res.json()).toEqual({
      defined: false,
      code: 'NOT_FOUND',
      message: 'Route not found',
      data: { type: 'urn:openknowledge:error:not-found' },
    });
  });

  test('reaches the procedure, which refuses an empty body with 400 before any dispatch', async () => {
    const res = await fetch(handoffUrl(), {
      method: 'POST',
      headers: { 'openknowledge-connection-type': 'cli', 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'BAD_REQUEST' });
  });

  test('refuses a rebound Host with 403 before dispatch', async () => {
    const res = await rawRequest(server.port, '/v1/local/agents/hand-off', {
      method: 'POST',
      headers: { Host: 'evil.example', 'Content-Type': 'application/json' },
      body: JSON.stringify({ target: 'codex', url: 'https://not-a-codex-link.example/' }),
    });
    expect(res.status).toBe(403);
    expect(JSON.parse(res.body)).toMatchObject({ code: 'HOST_NOT_ALLOWED' });
  });

  test('refuses a foreign Origin with 403 before dispatch', async () => {
    const res = await fetch(handoffUrl(), {
      method: 'POST',
      headers: {
        'openknowledge-connection-type': 'cli',
        'Content-Type': 'application/json',
        Origin: 'https://evil.example',
      },
      body: JSON.stringify({ target: 'codex', url: 'https://not-a-codex-link.example/' }),
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'INVALID_ORIGIN' });
  });

  test('sibling native groups still answer on the same server (multi-group dispatch)', async () => {
    const linkGraph = await fetch(`${server.url}/v1/brains/local/links/backlinks?path=alpha.md`, {
      headers: { 'openknowledge-connection-type': 'cli' },
    });
    expect(linkGraph.status).toBe(200);
    const docNotices = await fetch(`${server.url}/v1/local/doc-notices`, {
      headers: { 'openknowledge-connection-type': 'cli' },
    });
    expect(docNotices.status).toBe(200);
  });
});

describe('client-logs over the composed listener at /v1/local', () => {
  const clientLogsUrl = () => `${server.url}/v1/local/client-logs/submit`;

  test('ingests a batch (accepted count, gap marker tolerated)', async () => {
    const res = await fetch(clientLogsUrl(), {
      method: 'POST',
      headers: { 'openknowledge-connection-type': 'cli', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        entries: [{ level: 'info', message: 'composition-pin entry' }],
        droppedSinceLastFlush: 1,
      }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/json');
    expect(((await res.json()) as { accepted?: number }).accepted).toBe(1);
  });

  test('stamps the sending connection type on forwarded entries', async () => {
    const infoSpy = vi.spyOn(getLogger('renderer'), 'info');
    try {
      const post = (headers: Record<string, string>, message: string) =>
        fetch(clientLogsUrl(), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...headers },
          body: JSON.stringify({ entries: [{ level: 'info', message }] }),
        });
      expect(
        (await post({ 'openknowledge-connection-type': 'desktop' }, 'from-desktop')).status,
      ).toBe(200);
      expect(
        (await post({ 'openknowledge-connection-type': 'made-up' }, 'from-unknown-type')).status,
      ).toBe(200);
      expect((await post({}, 'from-no-type')).status).toBe(200);
      const fieldsOf = (message: string) => {
        const call = infoSpy.mock.calls.find((c) => c[1] === message);
        if (call === undefined) throw new Error(`no renderer log line for ${message}`);
        return call[0];
      };
      expect(fieldsOf('from-desktop')).toMatchObject({ connectionType: 'desktop' });
      expect(fieldsOf('from-unknown-type')).toMatchObject({ connectionType: 'unknown' });
      expect(fieldsOf('from-no-type')).not.toHaveProperty('connectionType');
    } finally {
      infoSpy.mockRestore();
    }
  });

  test('a wrong verb answers the route-not-found envelope', async () => {
    const res = await fetch(clientLogsUrl(), {
      headers: { 'openknowledge-connection-type': 'cli' },
    });
    expect(res.status).toBe(404);
    expect(res.headers.get('allow')).toBeNull();
    expect(await res.json()).toEqual({
      defined: false,
      code: 'NOT_FOUND',
      message: 'Route not found',
      data: { type: 'urn:openknowledge:error:not-found' },
    });
  });

  test('a rebound Host is refused with the 403 envelope before the verb check', async () => {
    const res = await rawRequest(server.port, '/v1/local/client-logs/submit', {
      headers: { Host: 'evil.example' },
    });
    expect(res.status).toBe(403);
    expect(res.headers.allow).toBeUndefined();
    expect(JSON.parse(res.body)).toMatchObject({ code: 'HOST_NOT_ALLOWED' });
  });

  test('a foreign Origin is refused with the 403 envelope before dispatch', async () => {
    const infoSpy = vi.spyOn(getLogger('renderer'), 'info');
    try {
      const res = await fetch(clientLogsUrl(), {
        method: 'POST',
        headers: {
          'openknowledge-connection-type': 'cli',
          'Content-Type': 'application/json',
          Origin: 'https://evil.example',
        },
        body: JSON.stringify({ entries: [{ level: 'info', message: 'from-foreign-origin' }] }),
      });
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: 'INVALID_ORIGIN' });
      expect(infoSpy.mock.calls.some((c) => c[1] === 'from-foreign-origin')).toBe(false);
    } finally {
      infoSpy.mockRestore();
    }
  });
});
