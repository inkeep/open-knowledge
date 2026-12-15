import { afterEach, describe, expect, test } from 'vitest';
import {
  admitDevPageOrigin,
  isAllowedAgentHostOrigin,
  isAllowedApiOrigin,
  isOpaqueOrigin,
} from './api-origin.ts';
import { APP_PAGE_ORIGIN, REFUSED_PAGE_ORIGINS } from './page-origin-cases.test-helper.ts';

const SERVER_HOST = '127.0.0.1:4100';

describe('a local server admits the pages it serves itself and the app', () => {
  test.each([
    ['127.0.0.1:4100', 'http://127.0.0.1:4100'],
    ['localhost:4100', 'http://localhost:4100'],
    ['[::1]:4100', 'http://[::1]:4100'],
  ])('admits its own page when the request names Host %s and Origin %s', (host, origin) => {
    expect(isAllowedApiOrigin(origin, host)).toBe(true);
  });

  test.each([
    ['127.0.0.1:4100', 'http://localhost:4100'],
    ['localhost:4100', 'http://127.0.0.1:4100'],
    ['localhost:4100', 'http://[::1]:4100'],
  ])('refuses a page on its port under another spelling: Host %s, Origin %s', (host, origin) => {
    expect(isAllowedApiOrigin(origin, host)).toBe(false);
  });

  test.each([
    'http://localhost:5173',
    'http://127.0.0.1:4101',
    'https://127.0.0.1:4100',
    'http://localhost:4100/',
    'http://user@localhost:4100',
  ])('refuses %s, which is not exactly a page it serves', (origin) => {
    expect(isAllowedApiOrigin(origin, SERVER_HOST)).toBe(false);
  });

  test('refuses a page whose Origin matches a Host that is not loopback', () => {
    expect(isAllowedApiOrigin('http://evil.example:4100', 'evil.example:4100')).toBe(false);
  });

  test('refuses a page when the request names no Host', () => {
    expect(isAllowedApiOrigin('http://localhost:4100', undefined)).toBe(false);
  });

  test('admits exactly the app origin, whatever the host', () => {
    expect(isAllowedApiOrigin(APP_PAGE_ORIGIN, SERVER_HOST)).toBe(true);
    expect(isAllowedApiOrigin(APP_PAGE_ORIGIN, undefined)).toBe(true);
  });

  test.each(REFUSED_PAGE_ORIGINS)('refuses %s', (origin) => {
    expect(isAllowedApiOrigin(origin, SERVER_HOST)).toBe(false);
  });

  test('refuses a host that only starts or ends like a loopback host', () => {
    for (const origin of [
      'http://127.0.0.1.evil.com:4100',
      'http://localhost.evil.com:4100',
      'http://evil-localhost:4100',
    ])
      expect(isAllowedApiOrigin(origin, SERVER_HOST), origin).toBe(false);
  });
});

describe('a development page origin', () => {
  let forget: (() => void) | undefined;
  afterEach(() => forget?.());

  test('is admitted only on the port it was registered for, until it is forgotten', () => {
    forget = admitDevPageOrigin(4100, 'http://localhost:5173');
    expect(isAllowedApiOrigin('http://localhost:5173', SERVER_HOST)).toBe(true);
    expect(isAllowedApiOrigin('http://localhost:5173', '127.0.0.1:4200')).toBe(false);
    expect(isAllowedApiOrigin('http://localhost:5174', SERVER_HOST)).toBe(false);
    forget();
    expect(isAllowedApiOrigin('http://localhost:5173', SERVER_HOST)).toBe(false);
  });

  test('must be a loopback http(s) origin', () => {
    expect(() => admitDevPageOrigin(4100, 'https://example.com')).toThrow();
    expect(() => admitDevPageOrigin(4100, 'tauri://localhost')).toThrow();
  });
});

describe('the agent host keeps admitting loopback pages on any port', () => {
  test.each([
    'http://127.0.0.1:4100',
    'http://localhost:5173',
    'https://[::1]:8443',
    APP_PAGE_ORIGIN,
  ])('admits %s', (origin) => {
    expect(isAllowedAgentHostOrigin(origin)).toBe(true);
  });

  test.each(REFUSED_PAGE_ORIGINS)('refuses %s', (origin) => {
    expect(isAllowedAgentHostOrigin(origin)).toBe(false);
  });
});

describe('isOpaqueOrigin', () => {
  test('names the origins that do not identify a site: null and any file: origin', () => {
    expect(isOpaqueOrigin('null')).toBe(true);
    expect(isOpaqueOrigin('file://')).toBe(true);
    expect(isOpaqueOrigin('file://127.0.0.1')).toBe(true);
    expect(isOpaqueOrigin('FILE://')).toBe(true);
  });

  test('leaves site origins, including loopback and the literal host "null", alone', () => {
    expect(isOpaqueOrigin('http://localhost:5173')).toBe(false);
    expect(isOpaqueOrigin('http://127.0.0.1:3000')).toBe(false);
    expect(isOpaqueOrigin('https://example.com')).toBe(false);
    expect(isOpaqueOrigin('http://null')).toBe(false);
    expect(isOpaqueOrigin('Null')).toBe(false);
  });
});
