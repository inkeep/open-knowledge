import { existsSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { APP_SHELL_ORIGIN } from '@inkeep/openknowledge-server';
import { uploadOverV1, v1UploadAnswer } from '@inkeep/openknowledge-server/testing';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { OPAQUE_ORIGIN_REFUSAL_DETAIL } from '../../server/src/ingress-policy.ts';
import {
  parseProblem,
  type RawResponse,
  rawRequest,
} from '../../server/src/synthetic-http.test-helper.ts';
import { bootFolderHostRig, type FolderHostRig } from './folder-host-rig.test-helper.ts';
import { rawRequest as rawSocketRequest } from './raw-http.test-helper.ts';
import { upgradeOutcome } from './upgrade-outcome.test-helper.ts';

const DOCUMENT_READ = '/v1/brains/local/documents/content?path=alpha.md';
const UPLOADS_CREATE = '/v1/brains/local/uploads';
const UPLOAD_PART = '/v1/brains/local/uploads/upl_00000000000000000000000000/parts/1';
const PNG_BYTES = new TextEncoder().encode('png-ish bytes');
const MCP_INITIALIZE = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'opaque-origin-composition', version: '0.0.0' },
  },
});

let contentDir: string;
let server: FolderHostRig;

function contentFiles(): string[] {
  return readdirSync(contentDir, { recursive: true, encoding: 'utf-8' })
    .filter((entry) => !entry.startsWith('.openknowledge') && !entry.startsWith('.git'))
    .sort();
}

function expectNoCorsGrant(res: RawResponse | Response): void {
  const header = (name: string) =>
    res instanceof Response ? res.headers.get(name) : (res.headers[name] ?? null);
  expect(header('access-control-allow-origin')).toBeNull();
  expect(header('access-control-allow-methods')).toBeNull();
  expect(header('access-control-allow-headers')).toBeNull();
}

beforeAll(async () => {
  server = await bootFolderHostRig({ 'alpha.md': '# Alpha\n\nPrivate body.\n' });
  contentDir = server.folder;
}, 60_000);

afterAll(async () => {
  await server?.close();
});

describe('reads from an opaque origin on the real server', () => {
  test('a document read from null or file:// is refused; loopback reads', async () => {
    for (const origin of ['null', 'file://']) {
      const opaque = await rawRequest(server.port, DOCUMENT_READ, {
        headers: { Origin: origin },
      });
      expect(opaque.status, origin).toBe(403);
      expect(JSON.parse(opaque.body), origin).toMatchObject({
        code: 'INVALID_ORIGIN',
        message: expect.stringContaining(OPAQUE_ORIGIN_REFUSAL_DETAIL),
      });
      expect(opaque.body).not.toContain('Private body.');
      expectNoCorsGrant(opaque);
    }

    const loopback = await rawRequest(server.port, DOCUMENT_READ, {
      headers: { Origin: server.url },
    });
    expect(loopback.status).toBe(200);
    expect((JSON.parse(loopback.body) as { content?: string }).content).toContain('Private body.');
  });

  test('the preflight an opaque origin would need is not granted; the app shell preflight is', async () => {
    for (const path of ['/v1/brains/local/documents', UPLOADS_CREATE, UPLOAD_PART]) {
      for (const origin of ['null', 'file://']) {
        const res = await rawRequest(server.port, path, {
          method: 'OPTIONS',
          headers: {
            Origin: origin,
            'Access-Control-Request-Method': 'POST',
            'Access-Control-Request-Headers': 'content-type',
          },
        });
        expect(res.status, `${origin} ${path}`).toBe(403);
        expectNoCorsGrant(res);
      }
    }
    const loopback = await rawRequest(server.port, '/v1/brains/local/documents', {
      method: 'OPTIONS',
      headers: { Origin: APP_SHELL_ORIGIN, 'Access-Control-Request-Method': 'POST' },
    });
    expect(loopback.status).toBe(204);
    expect(loopback.headers['access-control-allow-origin']).toBe(APP_SHELL_ORIGIN);
  });

  test('a GET carrying a stray content-type still reads the document', async () => {
    const res = await rawRequest(server.port, DOCUMENT_READ, {
      headers: { 'Content-Type': 'text/plain' },
    });
    expect(res.status).toBe(200);
    expect((JSON.parse(res.body) as { content?: string }).content).toContain('Private body.');
  });
});

describe('writes on the real server take JSON from a site origin only', () => {
  test('POST /v1/brains/local/documents with a text/plain JSON body answers 415 and creates nothing', async () => {
    await server.host.opening;
    const before = contentFiles();
    const variants: Record<string, string>[] = [
      { 'Content-Type': 'text/plain' },
      { 'Content-Type': 'text/plain', Origin: server.url },
    ];
    for (const headers of variants) {
      const res = await rawRequest(server.port, '/v1/brains/local/documents', {
        method: 'POST',
        headers,
        body: JSON.stringify({ content: '', path: 'simple-request.md' }),
      });
      expect(res.status).toBe(415);
      expect(res.headers['content-type']).toContain('application/json');
      expect(JSON.parse(res.body)).toMatchObject({ code: 'UNSUPPORTED_MEDIA_TYPE' });
    }
    expect(existsSync(resolve(contentDir, 'simple-request.md'))).toBe(false);
    expect(contentFiles()).toEqual(before);
  });

  test('every JSON write route refuses a text/plain body with 415, direct body readers included', async () => {
    for (const path of ['/v1/brains/local/documents']) {
      const res = await rawRequest(server.port, path, {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain' },
        body: 'not json',
      });
      expect(res.status, `${path}: ${res.body}`).toBe(415);
      expect(JSON.parse(res.body), path).toMatchObject({ code: 'UNSUPPORTED_MEDIA_TYPE' });
    }
    for (const [path, method] of [
      ['/v1/local/agents/hand-off', 'POST'],
      ['/v1/local/agents/apply-integrations', 'POST'],
    ] as const) {
      const res = await rawRequest(server.port, path, {
        method,
        headers: { 'Content-Type': 'text/plain', Origin: server.url },
        body: 'not json',
      });
      expect(res.status, `${path}: ${res.body}`).toBe(415);
      expect(JSON.parse(res.body), path).toMatchObject({ code: 'UNSUPPORTED_MEDIA_TYPE' });
    }
  });

  test('an upload from a site origin lands in the content root', async () => {
    await server.host.opening;
    const before = contentFiles();
    const uploaded = v1UploadAnswer(
      await uploadOverV1(server.url, PNG_BYTES, {
        name: 'site-upload.png',
        parentDocumentPath: 'alpha.md',
        headers: { Origin: server.url },
      }),
    );
    expect(uploaded).toMatchObject({ status: 200, path: 'alpha.assets/site-upload.png' });
    expect(contentFiles()).toEqual(
      [...before, 'alpha.assets', 'alpha.assets/site-upload.png'].sort(),
    );
  });

  test('every write from an opaque origin is refused 403 and creates nothing', async () => {
    await server.host.opening;
    const before = contentFiles();
    for (const origin of ['null', 'file://']) {
      for (const contentType of ['text/plain', 'application/json']) {
        const res = await rawRequest(server.port, '/v1/brains/local/documents', {
          method: 'POST',
          headers: { 'Content-Type': contentType, Origin: origin },
          body: JSON.stringify({ content: '', path: 'opaque-write.md' }),
        });
        expect(res.status, `${origin} ${contentType}`).toBe(403);
        expect(JSON.parse(res.body), `${origin} ${contentType}`).toMatchObject({
          code: 'INVALID_ORIGIN',
          message: expect.stringContaining(OPAQUE_ORIGIN_REFUSAL_DETAIL),
        });
        expectNoCorsGrant(res);
      }
      const upload = await rawRequest(server.port, UPLOADS_CREATE, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: origin },
        body: JSON.stringify({
          target: { kind: 'new', name: 'opaque-upload.png' },
          size: PNG_BYTES.byteLength,
          contentType: 'image/png',
        }),
      });
      expect(upload.status, origin).toBe(403);
      expect(JSON.parse(upload.body), origin).toMatchObject({
        code: 'INVALID_ORIGIN',
        message: expect.stringContaining(OPAQUE_ORIGIN_REFUSAL_DETAIL),
      });
      expectNoCorsGrant(upload);
    }
    expect(existsSync(resolve(contentDir, 'opaque-write.md'))).toBe(false);
    expect(contentFiles()).toEqual(before);
  });

  test('application/json create-page still works bare and same-origin with the app headers', async () => {
    const bare = await rawRequest(server.port, '/v1/brains/local/documents', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
      body: JSON.stringify({ content: '', path: 'seeded-bare.md' }),
    });
    expect(bare.status).toBe(201);
    expect(existsSync(resolve(contentDir, 'seeded-bare.md'))).toBe(true);

    const sameOrigin = server.url;
    const app = await fetch(`${sameOrigin}/v1/brains/local/documents`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: sameOrigin,
        'openknowledge-client-protocol': '1',
        'openknowledge-client-runtime': '0.0.0-test',
        'openknowledge-connection-type': 'browser',
      },
      body: JSON.stringify({ content: '', path: 'seeded-app.md' }),
    });
    expect(app.status).toBe(201);
    expectNoCorsGrant(app);
    expect(existsSync(resolve(contentDir, 'seeded-app.md'))).toBe(true);
    const desktop = await fetch(`${sameOrigin}/v1/brains/local/documents`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: APP_SHELL_ORIGIN,
        'openknowledge-connection-type': 'browser',
      },
      body: JSON.stringify({ path: 'seeded-desktop.md', content: '' }),
    });
    expect(desktop.status).toBe(201);
    expect(desktop.headers.get('access-control-allow-origin')).toBe(APP_SHELL_ORIGIN);
    expect(existsSync(resolve(contentDir, 'seeded-desktop.md'))).toBe(true);
  });
});

describe('a write refused for its origin while its body is still arriving', () => {
  test('gets its whole 403 and a clean close', async () => {
    await server.host.opening;
    const before = contentFiles();
    const declared = 9 * 1024 * 1024;
    for (const origin of ['null', 'file://']) {
      const { responses, socketErrors } = await rawSocketRequest(
        server.url,
        [
          `PUT ${UPLOAD_PART} HTTP/1.1`,
          `Origin: ${origin}`,
          'Content-Type: application/octet-stream',
          `Content-Length: ${declared}`,
        ],
        Buffer.alloc(declared, 'a'),
      );
      expect(socketErrors, origin).toEqual([]);
      expect(responses, origin).toHaveLength(1);
      expect(responses[0]?.head, origin).toMatch(/^HTTP\/1\.1 403 /);
      expect(responses[0]?.head.toLowerCase().split('\r\n'), origin).toContain('connection: close');
      expect(JSON.parse(responses[0]?.body ?? ''), origin).toMatchObject({
        code: 'INVALID_ORIGIN',
        message: expect.stringContaining(OPAQUE_ORIGIN_REFUSAL_DETAIL),
      });
    }
    expect(contentFiles()).toEqual(before);
  });
});

describe('/brain-mcp on the real server', () => {
  test('MCP from an opaque origin is refused and its preflight is not granted', async () => {
    for (const origin of ['null', 'file://']) {
      const init = await rawRequest(server.port, '/brain-mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          Origin: origin,
        },
        body: MCP_INITIALIZE,
      });
      expect(init.status, origin).toBe(403);
      expect(parseProblem(init.body)).toMatchObject({
        type: 'urn:openknowledge:error:invalid-origin',
        detail: OPAQUE_ORIGIN_REFUSAL_DETAIL,
      });
      expectNoCorsGrant(init);

      const preflight = await rawRequest(server.port, '/brain-mcp', {
        method: 'OPTIONS',
        headers: { Origin: origin, 'Access-Control-Request-Method': 'POST' },
      });
      expect(preflight.status, origin).toBe(403);
      expectNoCorsGrant(preflight);
    }
    const loopback = await rawRequest(server.port, '/brain-mcp', {
      method: 'OPTIONS',
      headers: { Origin: server.url, 'Access-Control-Request-Method': 'POST' },
    });
    expect(loopback.status).toBe(204);
    expect(loopback.headers['access-control-allow-origin']).toBe(server.url);
  });

  test('an MCP client without an Origin still initializes', async () => {
    const res = await fetch(`${server.url}/brain-mcp`, {
      method: 'POST',
      headers: {
        'openknowledge-connection-type': 'cli',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: MCP_INITIALIZE,
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('"serverInfo"');
  });
});

describe('collaboration WebSocket upgrades on the real server', () => {
  test('/collab refuses a null or file:// origin and opens for the app and loopback', async () => {
    await expect(upgradeOutcome(server.url, '/collab', 'null')).resolves.toBe('refused');
    await expect(upgradeOutcome(server.url, '/collab', 'file://')).resolves.toBe('refused');
    await expect(upgradeOutcome(server.url, '/collab', 'ok-app://localhost')).resolves.toBe('open');
    await expect(upgradeOutcome(server.url, '/collab', server.url)).resolves.toBe('open');
  });

  test('/collab/thread refuses a null or file:// origin and opens for the app and loopback', async () => {
    await expect(upgradeOutcome(server.url, '/collab/thread', 'null')).resolves.toBe('refused');
    await expect(upgradeOutcome(server.url, '/collab/thread', 'file://')).resolves.toBe('refused');
    await expect(upgradeOutcome(server.url, '/collab/thread', 'ok-app://localhost')).resolves.toBe(
      'open',
    );
    await expect(upgradeOutcome(server.url, '/collab/thread', server.url)).resolves.toBe('open');
  });

  test('/collab/keepalive refuses a null origin and still opens without one', async () => {
    await expect(upgradeOutcome(server.url, '/collab/keepalive', 'null')).resolves.toBe('refused');
    await expect(upgradeOutcome(server.url, '/collab/keepalive', undefined)).resolves.toBe('open');
  });
});
