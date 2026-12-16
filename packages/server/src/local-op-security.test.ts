import { EventEmitter } from 'node:events';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { describe, expect, test } from 'vitest';
import { PAGE_NOT_ADMITTED_REMEDIATION } from './ingress-policy.ts';
import { checkLocalOpSecurity, isAllowedGitUrl, isLoopbackRequest } from './local-op-security.ts';

const SERVER_HOST = '127.0.0.1:4000';

function makeReq(remoteAddress: string, origin?: string, method = 'GET'): IncomingMessage {
  const req = new EventEmitter() as unknown as IncomingMessage;
  req.socket = { remoteAddress } as IncomingMessage['socket'];
  req.headers = { host: SERVER_HOST, ...(origin ? { origin } : {}) };
  req.method = method;
  return req;
}

interface CapturedResponse {
  status: number;
  contentType: string | undefined;
  headers: Record<string, string>;
  body: unknown;
}

function makeRes(): {
  res: ServerResponse;
  calls: CapturedResponse[];
} {
  const calls: CapturedResponse[] = [];
  let lastStatus = 0;
  let lastHeaders: Record<string, string> = {};
  const set: Record<string, string> = {};
  const res = {
    req: { headers: {} },
    headers: set,
    setHeader(name: string, value: string) {
      set[name.toLowerCase()] = value;
    },
    writeHead(status: number, headers: Record<string, string>) {
      lastStatus = status;
      lastHeaders = headers;
    },
    end(body: string) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(body);
      } catch {
        parsed = body;
      }
      calls.push({
        status: lastStatus,
        contentType: lastHeaders['Content-Type'],
        headers: {
          ...set,
          ...Object.fromEntries(
            Object.entries(lastHeaders).map(([name, value]) => [name.toLowerCase(), value]),
          ),
        },
        body: parsed,
      });
    },
  } as unknown as ServerResponse;
  return { res, calls };
}

describe('isLoopbackRequest', () => {
  test('allows 127.0.0.1', () => {
    expect(isLoopbackRequest(makeReq('127.0.0.1'))).toBe(true);
  });
  test('allows ::1', () => {
    expect(isLoopbackRequest(makeReq('::1'))).toBe(true);
  });
  test('allows ::ffff:127.0.0.1', () => {
    expect(isLoopbackRequest(makeReq('::ffff:127.0.0.1'))).toBe(true);
  });
  test('rejects external IPv4', () => {
    expect(isLoopbackRequest(makeReq('192.168.1.100'))).toBe(false);
  });
  test('rejects external IPv6', () => {
    expect(isLoopbackRequest(makeReq('2001:db8::1'))).toBe(false);
  });
});

describe('checkLocalOpSecurity page origin admission', () => {
  function admits(origin?: string, method = 'GET'): boolean {
    const { res, calls } = makeRes();
    const result = checkLocalOpSecurity(makeReq('127.0.0.1', origin, method), res, {
      handler: 'test-handler',
    });
    if (!result) expect(calls).toMatchObject([{ status: 403 }]);
    return result;
  }
  test('allows absent origin', () => {
    expect(admits()).toBe(true);
  });
  test.each(['http://127.0.0.1:4000'])('allows its own page %s', (origin) => {
    expect(admits(origin)).toBe(true);
  });
  test('allows the app origin', () => {
    expect(admits('ok-app://localhost')).toBe(true);
  });
  test.each([
    'http://localhost:5173',
    'http://localhost:4000',
    'http://[::1]:4000',
    'ok-app://evil',
    'tauri://localhost',
    'null',
  ])('rejects %s', (origin) => {
    expect(admits(origin)).toBe(false);
  });
  test('refuses a file page for reads and writes', () => {
    expect(admits('file://', 'GET')).toBe(false);
    expect(admits('file://', 'POST')).toBe(false);
  });
  test('rejects external origin', () => {
    expect(admits('https://evil.example.com')).toBe(false);
  });
  test('rejects non-loopback origin even on loopback socket', () => {
    expect(admits('http://192.168.1.1:3000')).toBe(false);
  });
});

describe('isAllowedGitUrl', () => {
  test('allows https URL', () => {
    expect(isAllowedGitUrl('https://github.com/owner/repo')).toBe(true);
  });
  test('allows http URL', () => {
    expect(isAllowedGitUrl('http://github.com/owner/repo')).toBe(true);
  });
  test('allows ssh URL', () => {
    expect(isAllowedGitUrl('ssh://git@github.com/owner/repo')).toBe(true);
  });
  test('allows git URL', () => {
    expect(isAllowedGitUrl('git://github.com/owner/repo')).toBe(true);
  });
  test('allows SCP-style git@', () => {
    expect(isAllowedGitUrl('git@github.com:owner/repo')).toBe(true);
  });
  test('allows SCP-style with subdomain', () => {
    expect(isAllowedGitUrl('git@github.example.com:owner/repo.git')).toBe(true);
  });
  test('rejects file:// URL', () => {
    expect(isAllowedGitUrl('file:///etc/passwd')).toBe(false);
  });
  test('rejects javascript: URL', () => {
    expect(isAllowedGitUrl('javascript:alert(1)')).toBe(false);
  });
  test('rejects ext:: URL', () => {
    expect(isAllowedGitUrl('ext::bash -c whoami')).toBe(false);
  });
  test('rejects data: URL', () => {
    expect(isAllowedGitUrl('data:text/plain,hello')).toBe(false);
  });
  test('rejects empty string', () => {
    expect(isAllowedGitUrl('')).toBe(false);
  });
  test('rejects bare path', () => {
    expect(isAllowedGitUrl('/etc/shadow')).toBe(false);
  });
});

describe('checkLocalOpSecurity', () => {
  test('allows loopback request with no origin', () => {
    const { res, calls } = makeRes();
    const result = checkLocalOpSecurity(makeReq('127.0.0.1'), res, { handler: 'test-handler' });
    expect(result).toBe(true);
    expect(calls).toHaveLength(0);
  });

  test('allows loopback request from its own page, with no CORS grant', () => {
    const { res, calls } = makeRes();
    const result = checkLocalOpSecurity(makeReq('127.0.0.1', 'http://127.0.0.1:4000'), res, {
      handler: 'test-handler',
    });
    expect(result).toBe(true);
    expect(calls).toHaveLength(0);
    expect((res as unknown as { headers: Record<string, string> }).headers).toEqual({
      vary: 'Origin',
    });
  });

  test('grants CORS to exactly the app origin', () => {
    const { res, calls } = makeRes();
    const result = checkLocalOpSecurity(makeReq('127.0.0.1', 'ok-app://localhost'), res, {
      handler: 'test-handler',
    });
    expect(result).toBe(true);
    expect(calls).toHaveLength(0);
    expect((res as unknown as { headers: Record<string, string> }).headers).toMatchObject({
      'access-control-allow-origin': 'ok-app://localhost',
      vary: 'Origin',
    });
  });

  test('answers the app origin preflight itself', () => {
    const { res, calls } = makeRes();
    const result = checkLocalOpSecurity(
      makeReq('127.0.0.1', 'ok-app://localhost', 'OPTIONS'),
      res,
      { handler: 'test-handler' },
    );
    expect(result).toBe(false);
    expect(calls).toHaveLength(1);
    expect(calls[0].status).toBe(204);
    expect(calls[0].headers).toMatchObject({
      'access-control-allow-origin': 'ok-app://localhost',
      'access-control-allow-methods': expect.stringContaining('POST'),
      'access-control-allow-headers': expect.stringContaining('Content-Type'),
    });
  });

  test('rejects non-loopback request with RFC 9457 problem+json 403', () => {
    const { res, calls } = makeRes();
    const result = checkLocalOpSecurity(makeReq('10.0.0.5'), res, { handler: 'test-handler' });
    expect(result).toBe(false);
    expect(calls).toHaveLength(1);
    expect(calls[0].status).toBe(403);
    expect(calls[0].contentType).toBe('application/problem+json');
    const body = calls[0].body as { type: string; title: string; status: number };
    expect(body.type).toBe('urn:openknowledge:error:loopback-required');
    expect(body.title).toContain('loopback');
    expect(body.status).toBe(403);
  });

  test('rejects invalid origin with RFC 9457 problem+json 403', () => {
    const { res, calls } = makeRes();
    const result = checkLocalOpSecurity(makeReq('127.0.0.1', 'https://evil.example.com'), res, {
      handler: 'test-handler',
    });
    expect(result).toBe(false);
    expect(calls).toHaveLength(1);
    expect(calls[0].status).toBe(403);
    expect(calls[0].contentType).toBe('application/problem+json');
    const body = calls[0].body as { type: string; title: string; status: number };
    expect(body.type).toBe('urn:openknowledge:error:invalid-origin');
    expect(body.title).toContain('Origin');
    expect(body.status).toBe(403);
  });
  test('refuses a page on another local port with the shared refusal and its remediation', () => {
    const { res, calls } = makeRes();
    const result = checkLocalOpSecurity(makeReq('127.0.0.1', 'http://localhost:5173'), res, {
      handler: 'test-handler',
    });
    expect(result).toBe(false);
    const body = calls[0].body as { type: string; title: string; detail: string };
    expect(body.type).toBe('urn:openknowledge:error:invalid-origin');
    expect(body.title).toBe('Origin not allowed.');
    expect(body.detail).toBe(PAGE_NOT_ADMITTED_REMEDIATION);
  });
});
