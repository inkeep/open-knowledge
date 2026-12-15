import type { beforeSyncPayload, onConnectPayload } from '@hocuspocus/server';
import { expect, test, vi } from 'vitest';
import { messageYjsSyncStep1, messageYjsSyncStep2, messageYjsUpdate } from 'y-protocols/sync';
import * as Y from 'yjs';
import { createExternalSkillDocuments } from './external-skill-documents.ts';
import { recordConnectionPeer } from './ingress-policy.ts';
import type { PinoLogger } from './logger.ts';

interface Client {
  readonly origin?: string;
  readonly peer?: string;
  readonly forwarded?: boolean;
  readonly recorded?: boolean;
}

function requestFor({ origin, peer = '127.0.0.1', forwarded = false, recorded = true }: Client) {
  const request = {
    headers: { host: '127.0.0.1:5173', ...(origin === undefined ? {} : { origin }) },
  };
  if (recorded)
    recordConnectionPeer(request, {
      headers: forwarded ? { 'x-forwarded-for': '198.51.100.7' } : {},
      socket: { remoteAddress: peer },
    });
  return request;
}

function guarded() {
  const warn = vi.fn();
  const documents = createExternalSkillDocuments({
    projectDir: '/nonexistent/project',
    log: { warn } as unknown as PinoLogger,
  });
  const document = new Y.Doc();
  document.getText('source').insert(0, '# Handy\n');
  const sync = async (client: Client, type: number, payload: Uint8Array) => {
    const connection = { readOnly: false, request: requestFor(client) };
    await documents.extension.beforeSync?.({
      documentName: '__extskill__/handy',
      document,
      connection,
      type,
      payload,
    } as unknown as beforeSyncPayload);
    return connection.readOnly;
  };
  const connect = async (client: Client) => {
    const connectionConfig = { readOnly: false, isAuthenticated: false };
    await documents.extension.onConnect?.({
      documentName: '__extskill__/handy',
      request: requestFor(client),
      connectionConfig,
    } as unknown as onConnectPayload);
    return connectionConfig.readOnly;
  };
  const edit = () => {
    const remote = new Y.Doc();
    Y.applyUpdate(remote, Y.encodeStateAsUpdate(document));
    const before = Y.encodeStateVector(remote);
    remote.getText('source').insert(0, 'edited ');
    return Y.encodeStateAsUpdate(remote, before);
  };
  return { sync, connect, edit, warn, current: () => Y.encodeStateAsUpdate(document) };
}

test('an edit from a page on another site makes its connection read-only and is logged', async () => {
  const g = guarded();
  const outside = { origin: 'https://outside.example' };

  expect(await g.sync(outside, messageYjsUpdate, g.edit())).toBe(true);
  expect(await g.sync(outside, messageYjsSyncStep2, g.edit())).toBe(true);
  expect(g.warn).toHaveBeenCalledWith(
    {
      event: 'external-skill-write-refused',
      documentName: '__extskill__/handy',
      origin: 'https://outside.example',
    },
    expect.any(String),
  );
});

test('an edit from this machine passes', async () => {
  const g = guarded();

  expect(await g.sync({}, messageYjsUpdate, g.edit())).toBe(false);
  expect(await g.sync({ origin: 'http://127.0.0.1:5173' }, messageYjsUpdate, g.edit())).toBe(false);
  expect(await g.sync({ peer: '::1' }, messageYjsUpdate, g.edit())).toBe(false);
  expect(g.warn).not.toHaveBeenCalled();
});

test.each([
  ['a client on another machine that sends no Origin', { peer: '203.0.113.9' }],
  [
    'a client on another machine that claims a loopback Origin',
    { peer: '203.0.113.9', origin: 'http://localhost:5173' },
  ],
  ['a proxied client', { forwarded: true }],
  [
    'a proxied client that claims a loopback Origin',
    { forwarded: true, origin: 'http://localhost' },
  ],
  ['a connection whose peer was never recorded', { recorded: false }],
] as const)('an edit from %s is refused', async (_case, client) => {
  const g = guarded();

  expect(await g.connect(client)).toBe(true);
  expect(await g.sync(client, messageYjsUpdate, g.edit())).toBe(true);
  expect(g.warn).toHaveBeenCalledTimes(1);
});

test('only a connection from this machine connects with write access', async () => {
  const g = guarded();

  expect(await g.connect({})).toBe(false);
  expect(await g.connect({ origin: 'http://127.0.0.1:5173' })).toBe(false);
  expect(await g.connect({ origin: 'ok-app://localhost' })).toBe(false);
  expect(await g.connect({ origin: 'https://outside.example' })).toBe(true);
  expect(await g.connect({ origin: 'http://localhost:4100' })).toBe(true);
});

test('a page on another site may still read: a sync that carries nothing new passes', async () => {
  const g = guarded();
  const outside = { origin: 'https://outside.example' };

  expect(await g.sync(outside, messageYjsSyncStep2, g.current())).toBe(false);
  expect(await g.sync(outside, messageYjsSyncStep1, g.edit())).toBe(false);
  expect(g.warn).not.toHaveBeenCalled();
});
