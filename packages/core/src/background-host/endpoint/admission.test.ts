import { randomBytes } from 'node:crypto';
import { describe, expect, test } from 'vitest';
import { localEndpointSubprotocols } from '../../local-api/endpoint.ts';
import {
  admitLocalEndpointRequest,
  admitLocalEndpointUpgrade,
  type LocalEndpointHeaders,
} from './admission.ts';

const launch = { port: 43123, capability: randomBytes(32).toString('base64url') };
const otherCapability = randomBytes(32).toString('base64url');
const host = '127.0.0.1:43123';
const origin = 'ok-app://localhost';

const HOST_REFUSAL = { kind: 'refused', status: 421, reason: 'host' } as const;
const ORIGIN_REFUSAL = { kind: 'refused', status: 403, reason: 'origin' } as const;
const CAPABILITY_REFUSAL = { kind: 'refused', status: 403, reason: 'capability' } as const;

function get(headers: LocalEndpointHeaders, method = 'GET') {
  return admitLocalEndpointRequest({ method, headers }, launch);
}

function upgrade(headers: LocalEndpointHeaders) {
  return admitLocalEndpointUpgrade({ headers }, launch);
}

const offered = (capability: string) => localEndpointSubprotocols(capability).join(', ');

describe('admitting a request to the local endpoint', () => {
  test('a request with the endpoint’s Host, the app’s Origin and this launch’s capability is admitted', () => {
    const admitted = { kind: 'admitted' };
    expect(get({ host, origin, 'openknowledge-local-capability': launch.capability })).toEqual(
      admitted,
    );
    expect(
      get({ ':authority': host, origin, 'openknowledge-local-capability': launch.capability }),
    ).toEqual(admitted);
  });

  test.each([
    ['localhost', 'localhost:43123'],
    ['the IPv6 loopback', '[::1]:43123'],
    ['another port', '127.0.0.1:43124'],
    ['no port', '127.0.0.1'],
    ['a rebound name', 'pages.example:43123'],
  ])(
    'a Host naming %s is answered 421 before its Origin or capability is looked at',
    (_, named) => {
      expect(
        get({ host: named, 'openknowledge-local-capability': launch.capability, origin }),
      ).toEqual(HOST_REFUSAL);
      expect(get({ ':authority': named, origin })).toEqual(HOST_REFUSAL);
      expect(get({ host: named })).toEqual(HOST_REFUSAL);
    },
  );

  test('a request with no Host is answered 421', () => {
    expect(get({ origin, 'openknowledge-local-capability': launch.capability })).toEqual(
      HOST_REFUSAL,
    );
  });

  test.each([
    ['no Origin', undefined],
    ['the opaque Origin', 'null'],
    ['a local project server’s page', 'http://127.0.0.1:5173'],
    ['a page in a browser', 'https://pages.example'],
    ['the app scheme on another port', 'ok-app://localhost:8080'],
  ])('a request with %s is answered 403', (_, sent) => {
    expect(
      get({ host, origin: sent, 'openknowledge-local-capability': launch.capability }),
    ).toEqual(ORIGIN_REFUSAL);
  });

  test.each([
    ['no capability', undefined],
    ['a capability of another launch', otherCapability],
    ['a shortened capability', launch.capability.slice(1)],
    ['an empty capability', ''],
  ])('a request with %s is answered 403 and names no state', (_, sent) => {
    expect(get({ host, origin, 'openknowledge-local-capability': sent })).toEqual(
      CAPABILITY_REFUSAL,
    );
  });

  test('a preflight whose Host and Origin pass is answered by the endpoint without a capability', () => {
    expect(get({ host, origin, 'access-control-request-method': 'GET' }, 'OPTIONS')).toEqual({
      kind: 'preflight',
    });
    expect(get({ host: 'localhost:43123', origin }, 'OPTIONS')).toEqual(HOST_REFUSAL);
    expect(get({ host, origin: 'https://pages.example' }, 'OPTIONS')).toEqual(ORIGIN_REFUSAL);
  });
});

describe('admitting a socket upgrade to the local endpoint', () => {
  test('an upgrade that offers ok-relay and this launch’s ok-cap. is admitted and answered ok-relay', () => {
    expect(upgrade({ host, origin, 'sec-websocket-protocol': offered(launch.capability) })).toEqual(
      { kind: 'admitted', protocol: 'ok-relay' },
    );
  });

  test('an upgrade is held to the same Host and Origin rules as a request', () => {
    const protocols = offered(launch.capability);
    expect(upgrade({ host: '[::1]:43123', origin, 'sec-websocket-protocol': protocols })).toEqual(
      HOST_REFUSAL,
    );
    expect(upgrade({ host, 'sec-websocket-protocol': protocols })).toEqual(ORIGIN_REFUSAL);
  });

  test.each([
    ['another launch’s capability', offered(otherCapability)],
    ['the capability without ok-relay', `ok-cap.${launch.capability}`],
    ['ok-relay without a capability', 'ok-relay'],
    ['no subprotocol', undefined],
  ])('an upgrade offering %s is refused with 403', (_, protocols) => {
    expect(upgrade({ host, origin, 'sec-websocket-protocol': protocols })).toEqual(
      CAPABILITY_REFUSAL,
    );
  });

  test('an upgrade carrying the capability in the request header and not in a subprotocol is refused', () => {
    expect(
      upgrade({
        host,
        origin,
        'openknowledge-local-capability': launch.capability,
        'sec-websocket-protocol': 'ok-relay',
      }),
    ).toEqual(CAPABILITY_REFUSAL);
  });
});
