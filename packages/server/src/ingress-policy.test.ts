import { describe, expect, test } from 'vitest';
import {
  admitRequestOrigin,
  BRAIN_MCP_PAGE_NOT_ADMITTED_REMEDIATION,
  brainMcpOriginRefusal,
  getIngressContext,
  hasForwardingHeaders,
  isBrainMcpOriginAdmitted,
  isHostAdmitted,
  isOriginAdmitted,
  isPeerAdmitted,
  OPAQUE_ORIGIN_REFUSAL_DETAIL,
  originRefusalRemediation,
  PAGE_NOT_ADMITTED_REMEDIATION,
  SCHEME_NOT_ADMITTED_REMEDIATION,
  stampIngressContext,
  tripsForwardedHeaderTripwire,
} from './ingress-policy.ts';

describe('isPeerAdmitted — only this machine', () => {
  test('loopback passes; another machine and a vanished socket are refused', () => {
    expect(isPeerAdmitted('127.0.0.1')).toBe(true);
    expect(isPeerAdmitted('::1')).toBe(true);
    expect(isPeerAdmitted('100.64.0.9')).toBe(false);
    expect(isPeerAdmitted('203.0.113.7')).toBe(false);
    expect(isPeerAdmitted(undefined)).toBe(false);
  });
});

describe('isHostAdmitted — loopback names only (rebinding defense)', () => {
  test('loopback names are admitted at any port', () => {
    expect(isHostAdmitted('localhost:5173')).toBe(true);
    expect(isHostAdmitted('127.0.0.1:24550')).toBe(true);
    expect(isHostAdmitted('[::1]:4000')).toBe(true);
  });

  test('every other name or address is refused, as is a missing Host', () => {
    expect(isHostAdmitted('evil.example')).toBe(false);
    expect(isHostAdmitted('myproject.ngrok.app')).toBe(false);
    expect(isHostAdmitted('laptop.tail:55222')).toBe(false);
    expect(isHostAdmitted('100.64.0.7:55222')).toBe(false);
    expect(isHostAdmitted('[2001:db8::1]:8080')).toBe(false);
    expect(isHostAdmitted(undefined)).toBe(false);
  });

  test('a malformed bracketed-IPv6 Host is refused (fail-closed parse)', () => {
    expect(isHostAdmitted('[::1')).toBe(false);
    expect(isHostAdmitted('[::1:8080')).toBe(false);
  });
});

const SERVER_HOST = '127.0.0.1:4000';

describe('isOriginAdmitted — pages the server serves itself and the desktop window only', () => {
  test('its own page passes; another port, a file: page and the sandboxed-frame null origin never do', () => {
    expect(isOriginAdmitted('http://127.0.0.1:4000', SERVER_HOST)).toBe(true);
    expect(isOriginAdmitted('http://localhost:4000', SERVER_HOST)).toBe(false);
    expect(isOriginAdmitted('file://', SERVER_HOST)).toBe(false);
    expect(isOriginAdmitted('http://localhost:5173', SERVER_HOST)).toBe(false);
    expect(isOriginAdmitted('null', SERVER_HOST)).toBe(false);
    expect(isOriginAdmitted('https://evil.example.com', SERVER_HOST)).toBe(false);
    expect(isOriginAdmitted('https://myproject.ngrok.app', SERVER_HOST)).toBe(false);
    expect(isOriginAdmitted('http://100.64.0.7:55222', SERVER_HOST)).toBe(false);
  });

  test('a malformed / unparseable Origin fails closed', () => {
    expect(isOriginAdmitted('http://[not-closed', SERVER_HOST)).toBe(false);
    expect(isOriginAdmitted('://missing-scheme', SERVER_HOST)).toBe(false);
    expect(isOriginAdmitted('not a url', SERVER_HOST)).toBe(false);
    expect(isOriginAdmitted('https://', SERVER_HOST)).toBe(false);
  });
});

describe('hasForwardingHeaders', () => {
  test('detects standard forwarding headers; plain local requests carry none', () => {
    expect(hasForwardingHeaders({ headers: { 'x-forwarded-for': '203.0.113.7' } })).toBe(true);
    expect(hasForwardingHeaders({ headers: { forwarded: 'for=203.0.113.7' } })).toBe(true);
    expect(hasForwardingHeaders({ headers: { host: 'localhost:24550' } })).toBe(false);
  });
});

describe('tripsForwardedHeaderTripwire', () => {
  test('fires on forwarding headers and not on a plain request', () => {
    const req = { headers: { 'x-forwarded-for': '203.0.113.7' } };
    expect(tripsForwardedHeaderTripwire(req)).toBe(true);
    expect(tripsForwardedHeaderTripwire({ headers: {} })).toBe(false);
  });

  test.each([
    'x-forwarded-for',
    'x-forwarded-proto',
    'x-forwarded-host',
    'forwarded',
    'x-real-ip',
    'x-client-ip',
    'x-cluster-client-ip',
    'cf-connecting-ip',
    'fastly-client-ip',
    'true-client-ip',
  ])('fires on the %s forwarding header', (header) => {
    expect(tripsForwardedHeaderTripwire({ headers: { [header]: 'v' } })).toBe(true);
  });
});

describe('ingress request context', () => {
  test('stamps peer class and the empty actor slot, retrievable by request', () => {
    const req = {
      socket: { remoteAddress: '100.64.0.9' },
      headers: {},
    } as unknown as import('node:http').IncomingMessage;
    const context = stampIngressContext(req, { requestId: 'r-1' });
    expect(context).toStrictEqual({
      requestId: 'r-1',
      peerClass: 'external',
      connectionType: undefined,
      actor: undefined,
    });
    expect(getIngressContext(req)).toBe(context);
  });

  test('carries the client surface the pipeline read for the request', () => {
    const req = {
      socket: { remoteAddress: '127.0.0.1' },
      headers: {},
    } as unknown as import('node:http').IncomingMessage;
    stampIngressContext(req, { requestId: 'r-2', connectionType: 'cli' });
    expect(getIngressContext(req)?.connectionType).toBe('cli');
  });
});

describe('refusal remediation', () => {
  test.each([
    'https://notes.example.com:8443',
    'http://192.168.1.20:5173',
    'https://[fd00::7]:4000',
  ])('a refused http(s) origin %s gets the loopback-page remediation', (origin) => {
    expect(originRefusalRemediation(origin)).toBe(PAGE_NOT_ADMITTED_REMEDIATION);
  });

  test.each(['chrome-extension://abcdefghijklmnop', 'not an origin', 'null', 'file://'])(
    'an origin %s with a scheme no setting admits keeps the scheme remediation',
    (origin) => {
      expect(originRefusalRemediation(origin)).toBe(SCHEME_NOT_ADMITTED_REMEDIATION);
    },
  );

  test.each([
    { origin: 'http://localhost:4000', admitted: false },
    { origin: 'http://127.0.0.1:4000', admitted: true },
    { origin: 'ok-app://localhost', admitted: true },
    { origin: 'http://localhost:5173', admitted: false },
    { origin: 'https://notes.example.com', admitted: false },
    { origin: 'https://docs.example.com', admitted: false },
    { origin: 'null', admitted: false },
    { origin: 'file://', admitted: false },
    { origin: 'ftp://localhost', admitted: false },
    { origin: 'capacitor://localhost', admitted: false },
  ])('the brain MCP admits $origin: $admitted', ({ origin, admitted }) => {
    expect(isBrainMcpOriginAdmitted(origin, SERVER_HOST)).toBe(admitted);
  });
});

describe('brainMcpOriginRefusal', () => {
  test.each(['https://docs.example.com', 'http://notes.example.com'])(
    'an http(s) origin %s is told the endpoint admits only pages the server serves and the app',
    (origin) => {
      expect(brainMcpOriginRefusal(origin)).toBe(BRAIN_MCP_PAGE_NOT_ADMITTED_REMEDIATION);
    },
  );

  test.each(['ftp://localhost', 'capacitor://localhost', 'chrome-extension://abcdefghijklmnop'])(
    'an origin %s with another scheme is told no setting admits it',
    (origin) => {
      expect(brainMcpOriginRefusal(origin)).toBe(SCHEME_NOT_ADMITTED_REMEDIATION);
    },
  );
});

describe('admitRequestOrigin', () => {
  const opaqueRefusal = { admitted: false, detail: OPAQUE_ORIGIN_REFUSAL_DETAIL };

  test('no Origin, a page the server serves and the app are admitted with the CORS grant', () => {
    expect(admitRequestOrigin(undefined, 'POST', SERVER_HOST)).toEqual({
      admitted: true,
      corsGrant: true,
    });
    expect(admitRequestOrigin('http://127.0.0.1:4000', 'GET', SERVER_HOST)).toEqual({
      admitted: true,
      corsGrant: true,
    });
    expect(admitRequestOrigin('http://127.0.0.1:4000', 'DELETE', SERVER_HOST)).toEqual({
      admitted: true,
      corsGrant: true,
    });
    expect(admitRequestOrigin('ok-app://localhost', 'DELETE', SERVER_HOST)).toEqual({
      admitted: true,
      corsGrant: true,
    });
  });

  test('a page on another local port is refused with the page remediation', () => {
    expect(admitRequestOrigin('http://localhost:5173', 'GET', SERVER_HOST)).toEqual({
      admitted: false,
      detail: PAGE_NOT_ADMITTED_REMEDIATION,
    });
  });

  test('a null origin is refused for every method with the opaque-origin detail', () => {
    for (const method of ['GET', 'HEAD', 'OPTIONS', 'POST', 'PUT', 'PATCH', 'DELETE']) {
      expect(admitRequestOrigin('null', method, SERVER_HOST), method).toEqual(opaqueRefusal);
    }
  });

  test('a file: origin is refused for every method with the opaque-origin detail', () => {
    for (const method of ['GET', 'HEAD', 'OPTIONS', 'POST', 'PUT', 'PATCH', 'DELETE']) {
      expect(admitRequestOrigin('file://', method, SERVER_HOST), method).toEqual(opaqueRefusal);
    }
  });

  test('a foreign origin is refused with the remediation for its scheme, not the opaque-origin detail', () => {
    expect(admitRequestOrigin('https://evil.example', 'GET', SERVER_HOST)).toEqual({
      admitted: false,
      detail: PAGE_NOT_ADMITTED_REMEDIATION,
    });
    expect(admitRequestOrigin('chrome-extension://abcdefghijklmnop', 'POST', SERVER_HOST)).toEqual({
      admitted: false,
      detail: SCHEME_NOT_ADMITTED_REMEDIATION,
    });
  });
});
