import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import {
  HOST_NOT_ADMITTED_REMEDIATION,
  PAGE_NOT_ADMITTED_REMEDIATION,
} from '../../server/src/ingress-policy.ts';
import { PinoLogger } from '../../server/src/logger.ts';
import {
  parseProblem,
  type RawResponse,
  rawRequest,
} from '../../server/src/synthetic-http.test-helper.ts';
import { bootFolderHostRig, type FolderHostRig } from './folder-host-rig.test-helper.ts';

let server: FolderHostRig;

beforeAll(async () => {
  server = await bootFolderHostRig({ 'hello.md': '# Hello\n' });
}, 60_000);

afterAll(async () => {
  await server?.close();
});

const FILE_LISTING = '/v1/brains/local/files';
const REBOUND_HOST = 'rebind.example:4000';
const REBOUND_ORIGIN = 'http://rebind.example:4000';
const HOST_REFUSAL = `Host header not allowed. ${HOST_NOT_ADMITTED_REMEDIATION}`;
const ORIGIN_REFUSAL = `Origin not allowed. ${PAGE_NOT_ADMITTED_REMEDIATION}`;

function refusal(res: RawResponse) {
  return {
    status: res.status,
    contentType: res.headers['content-type'],
    body: JSON.parse(res.body),
  };
}

function recorded(spy: { mock: { calls: unknown[][] } }, event: string, requestId: unknown) {
  return spy.mock.calls
    .map(([fields]) => fields as Record<string, unknown> | undefined)
    .filter((fields) => fields?.event === event && fields.requestId === requestId);
}

function forbidden(message: string, code: string) {
  return {
    status: 403,
    contentType: 'application/json',
    body: { code, message },
  };
}

describe('Brain API on the folder host', () => {
  test('a document read under a non-loopback Host is refused, as /api refuses it', async () => {
    const res = await rawRequest(server.port, FILE_LISTING, { headers: { Host: REBOUND_HOST } });
    expect(refusal(res)).toEqual(forbidden(HOST_REFUSAL, 'HOST_NOT_ALLOWED'));

    const api = await rawRequest(server.port, '/api/config', {
      headers: { Host: REBOUND_HOST },
    });
    expect(api.status).toBe(403);
    expect(parseProblem(api.body).type).toBe('urn:openknowledge:error:host-not-allowed');
  });

  test('a foreign Origin is refused on a loopback Host', async () => {
    const res = await rawRequest(server.port, FILE_LISTING, {
      headers: { Host: `127.0.0.1:${server.port}`, Origin: REBOUND_ORIGIN },
    });
    expect(refusal(res)).toEqual(forbidden(ORIGIN_REFUSAL, 'INVALID_ORIGIN'));
  });

  test('a refused Host is logged once, with one api.error record and one access line', async () => {
    const info = vi.spyOn(PinoLogger.prototype, 'info');
    const warn = vi.spyOn(PinoLogger.prototype, 'warn');
    try {
      const res = await rawRequest(server.port, FILE_LISTING, { headers: { Host: REBOUND_HOST } });
      expect(res.status).toBe(403);
      const requestId = res.headers['x-request-id'];
      await vi.waitFor(() =>
        expect(recorded(warn, 'api.error', requestId)).toEqual([
          expect.objectContaining({
            type: 'urn:openknowledge:error:host-not-allowed',
            status: 403,
          }),
        ]),
      );
      await vi.waitFor(() =>
        expect(recorded(info, 'api.access', requestId)).toEqual([
          expect.objectContaining({ status: 403 }),
        ]),
      );
    } finally {
      info.mockRestore();
      warn.mockRestore();
    }
  });

  test('a refused Origin is logged once, with one access line and one api.error record', async () => {
    const info = vi.spyOn(PinoLogger.prototype, 'info');
    const warn = vi.spyOn(PinoLogger.prototype, 'warn');
    try {
      const res = await rawRequest(server.port, FILE_LISTING, {
        headers: { Host: `127.0.0.1:${server.port}`, Origin: REBOUND_ORIGIN },
      });
      expect(res.status).toBe(403);
      const requestId = res.headers['x-request-id'];
      expect(requestId).toEqual(expect.any(String));
      await vi.waitFor(() =>
        expect({
          access: recorded(info, 'api.access', requestId),
          errors: recorded(warn, 'api.error', requestId),
        }).toEqual({
          access: [expect.objectContaining({ status: 403 })],
          errors: [
            expect.objectContaining({
              type: 'urn:openknowledge:error:invalid-origin',
              status: 403,
            }),
          ],
        }),
      );
    } finally {
      info.mockRestore();
      warn.mockRestore();
    }
  });

  test('loopback callers with and without an Origin keep reading documents', async () => {
    const variants: Record<string, string>[] = [
      { Host: `127.0.0.1:${server.port}` },
      { Host: 'localhost:4000', Origin: 'http://localhost:4000' },
    ];
    for (const headers of variants) {
      const res = await rawRequest(server.port, FILE_LISTING, { headers });
      expect(res.status, JSON.stringify(headers)).toBe(200);
      expect(JSON.parse(res.body).items.map((item: { path: string }) => item.path)).toContain(
        'hello.md',
      );
    }
  });

  test('a refused /api/config method is logged under the request ID it answers with', async () => {
    const warn = vi.spyOn(PinoLogger.prototype, 'warn');
    try {
      const requestId = 'config-method-refused';
      const res = await rawRequest(server.port, '/api/config', {
        method: 'POST',
        headers: { Host: `127.0.0.1:${server.port}`, 'x-request-id': requestId },
      });
      expect(res.status).toBe(405);
      expect(res.headers['x-request-id']).toBe(requestId);
      await vi.waitFor(() =>
        expect(recorded(warn, 'api.error', requestId)).toEqual([
          expect.objectContaining({ status: 405, handler: 'config' }),
        ]),
      );
    } finally {
      warn.mockRestore();
    }
  });
});
