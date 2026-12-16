import type { IncomingMessage, ServerResponse } from 'node:http';
import { beforeEach, describe, expect, test } from 'vitest';
import {
  __resetWarnedForwardedHeaderRefusalForTests,
  warnForwardedHeaderRefusalOnce,
} from '../ingress-policy.ts';
import type { PinoLogger } from '../logger.ts';
import { makeCaptureRes, makeSyntheticReq, parseProblem } from '../synthetic-http.test-helper.ts';
import { admitRequestSurface } from './http-app.ts';

beforeEach(() => {
  __resetWarnedForwardedHeaderRefusalForTests();
});

function capturingLog(): { log: PinoLogger; warns: string[] } {
  const warns: string[] = [];
  const log = {
    warn: (_fields: unknown, message?: string) => {
      if (typeof message === 'string') warns.push(message);
    },
  } as unknown as PinoLogger;
  return { log, warns };
}

function req(
  host: string | undefined,
  remoteAddress = '127.0.0.1',
  extraHeaders: Record<string, string> = {},
): IncomingMessage {
  return {
    headers: { ...(host === undefined ? {} : { host }), ...extraHeaders },
    socket: { remoteAddress },
  } as unknown as IncomingMessage;
}

function fakeRes(): { res: ServerResponse; status: () => number | undefined } {
  let status: number | undefined;
  const res = {
    req: { headers: {} },
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    setHeader() {},
    writeHead(code: number) {
      status = code;
      return this;
    },
    end() {
      return this;
    },
  } as unknown as ServerResponse;
  return { res, status: () => status };
}

describe('admitRequestSurface', () => {
  test('Gate 1: refuses forwarding headers (403)', () => {
    const { res, status } = fakeRes();
    expect(
      admitRequestSurface(
        req('localhost', '127.0.0.1', { 'x-forwarded-for': '203.0.113.7' }),
        res,
        'mcp-mount',
      ),
    ).toBe(false);
    expect(status()).toBe(403);
  });

  test('does NOT Host-gate the surface here: peer and Host are checked downstream', () => {
    const { res, status } = fakeRes();
    expect(admitRequestSurface(req('evil.example'), res, 'mcp-mount')).toBe(true);
    expect(status()).toBeUndefined();
  });

  test('the latch is shared across callers — a WS-site warn suppresses the HTTP-site one', () => {
    const { log, warns } = capturingLog();
    warnForwardedHeaderRefusalOnce(log, 'ws-upgrade');
    expect(warns.length).toBe(1);
    expect(
      admitRequestSurface(
        req('localhost', '127.0.0.1', { 'x-forwarded-for': '203.0.113.7' }),
        fakeRes().res,
        'mcp-mount',
        log,
      ),
    ).toBe(false);
    expect(warns.length).toBe(1);
  });

  test('the first forwarded-header refusal warns ONCE; repeats stay quiet', () => {
    const { log, warns } = capturingLog();
    const forwarded = () => req('localhost', '127.0.0.1', { 'x-forwarded-for': '203.0.113.7' });
    expect(admitRequestSurface(forwarded(), fakeRes().res, 'mcp-mount', log)).toBe(false);
    expect(warns.length).toBe(1);
    expect(warns[0]).toContain('forwarding header');
    expect(warns[0]).toContain('ok.api.error.count');
    expect(admitRequestSurface(forwarded(), fakeRes().res, 'mcp-mount', log)).toBe(false);
    expect(warns.length).toBe(1);
  });
});

describe('admitRequestSurface refusals by surface', () => {
  const refusals = [
    {
      label: 'a forwarded request',
      host: 'localhost',
      headers: { 'x-forwarded-for': '203.0.113.7' },
      message: expect.stringMatching(/^Proxied request refused: /),
      detail: undefined,
    },
  ];

  function refuse(url: string, refusal: (typeof refusals)[number]) {
    const request = makeSyntheticReq({ url, host: refusal.host });
    Object.assign(request.headers, refusal.headers);
    const { res, captured } = makeCaptureRes();
    const admitted = admitRequestSurface(request, res, 'native-api-surface');
    return { admitted, captured };
  }

  test.each(refusals)('$label on /v1 answers the public envelope', (refusal) => {
    const { admitted, captured } = refuse('/v1/brains/local/search', refusal);
    expect(admitted).toBe(false);
    expect({
      status: captured.status,
      contentType: captured.headers['content-type'],
      cacheControl: captured.headers['cache-control'],
      requestId: captured.headers['x-request-id'],
      body: JSON.parse(captured.body),
    }).toEqual({
      status: 403,
      contentType: 'application/json',
      cacheControl: 'no-store',
      requestId: expect.stringMatching(/^[0-9a-f-]{36}$/),
      body: {
        code: 'HOST_NOT_ALLOWED',
        message: refusal.message,
      },
    });
    expect(captured.body).not.toContain('evil.example');
    expect(captured.body).not.toContain('203.0.113.7');
  });

  test.each(refusals)('$label on /api keeps problem details', (refusal) => {
    const { admitted, captured } = refuse('/api/skills', refusal);
    expect(admitted).toBe(false);
    expect(captured.status).toBe(403);
    expect(captured.headers['content-type']).toBe('application/problem+json');
    expect(parseProblem(captured.body)).toMatchObject({
      type: 'urn:openknowledge:error:host-not-allowed',
      status: 403,
    });
    expect(parseProblem(captured.body).detail).toBe(refusal.detail);
  });
});
