import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { ServerResponse } from 'node:http';
import { createConnection } from 'node:net';
import { Duplex } from 'node:stream';
import tls from 'node:tls';
import { CLOUD_RENDERER_REQUEST_HEADERS } from '@inkeep/openknowledge-core/cloud-request-headers';
import {
  LOCAL_BRAINS_PATH,
  LOCAL_ENDPOINT_CAPABILITY_HEADER,
  LOCAL_ENDPOINT_EVENT_TYPES,
  LOCAL_ENDPOINT_EVENTS_PATH,
  LOCAL_ENDPOINT_HOST,
  LOCAL_ENDPOINT_STATE_HEADER,
  LocalBrainsSchema,
  LocalEndpointEventSchema,
  type LocalListedBrain,
  localEndpointSubprotocols,
  type StartAtLoginChoice,
} from '@inkeep/openknowledge-core/local-api';
import {
  certificateFingerprint256,
  makeLocalEndpointCertificate,
} from '@inkeep/openknowledge-core/server';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import type WebSocket from 'ws';
import { listedBrains } from './listed-brains.ts';
import {
  type DeleteThisComputersBrain,
  LOCAL_ENDPOINT_CLOSE_GRACE_MS,
  type LocalEndpoint,
  type LocalEndpointCloud,
  startLocalEndpoint,
} from './local-endpoint.ts';
import { NO_DEVICE_SETTINGS_CALLS, NO_SETTINGS_CALLS } from './me-settings.test-helper.ts';
import {
  CERTIFICATE_MISMATCH,
  connectPinned,
  openPageSession,
  openPageSocket,
  type PageSession,
  UNSERVED_PATH,
} from './page-stand-in.test-helper.ts';

const listed = (value: string | string[] | undefined) =>
  String(value)
    .split(',')
    .map((name) => name.trim().toLowerCase())
    .sort();

interface StalledPeer {
  destroy(): void;
}

const NOTES_BRAIN_ID = randomUUID();
const ARCHIVE_BRAIN_ID = randomUUID();
const THIS_COMPUTERS_BRAINS: LocalListedBrain[] = [
  {
    id: NOTES_BRAIN_ID,
    name: 'notes',
    description: '',
    lastOpenedAt: null,
    createdAt: null,
    folder: '/fixture/notes',
    availability: { kind: 'available' },
  },
  {
    id: ARCHIVE_BRAIN_ID,
    name: 'archive',
    description: '',
    lastOpenedAt: null,
    createdAt: null,
    folder: '/fixture/archive',
    availability: { kind: 'unavailable', reason: 'folder-missing' },
  },
];
let endpoint: LocalEndpoint;
let refusals: unknown[];
let sessions: PageSession[];
let stalled: StalledPeer[];

beforeEach(async () => {
  refusals = [];
  sessions = [];
  stalled = [];
  endpoint = await startLocalEndpoint({
    event: (fields) => refusals.push(fields),
    listBrains: async () => THIS_COMPUTERS_BRAINS,
    deviceSettings: NO_DEVICE_SETTINGS_CALLS,
    mySettings: NO_SETTINGS_CALLS,
  });
});

afterEach(async () => {
  for (const session of sessions) await session.close();
  for (const peer of stalled) peer.destroy();
  await endpoint.close();
});

async function page(): Promise<PageSession> {
  const session = await openPageSession(endpoint.value);
  sessions.push(session);
  return session;
}

interface EventStream {
  readonly socket: WebSocket;
  readonly received: { readonly text: boolean; readonly message: unknown }[];
}

async function eventStream(): Promise<EventStream> {
  const opened = await openPageSocket(endpoint.value, { path: LOCAL_ENDPOINT_EVENTS_PATH });
  if (opened.kind !== 'open') throw new Error(`the event stream was refused (${opened.status})`);
  const received: EventStream['received'] = [];
  opened.socket.on('message', (data, binary) =>
    received.push({ text: !binary, message: JSON.parse(String(data)) }),
  );
  return { socket: opened.socket, received };
}

const sent = (...types: string[]) => types.map((type) => ({ text: true, message: { type } }));

async function handshakeThatNeverFinishes(): Promise<StalledPeer> {
  const socket = createConnection({
    host: LOCAL_ENDPOINT_HOST,
    port: Number(new URL(endpoint.value.origin).port),
  });
  await once(socket, 'connect');
  socket.on('error', () => {});
  const answered = once(socket, 'data');
  const client = tls.connect({
    socket: new Duplex({ read() {}, write: (chunk, _encoding, done) => socket.write(chunk, done) }),
    rejectUnauthorized: false,
  });
  await answered;
  return {
    destroy: () => {
      client.destroy();
      socket.destroy();
    },
  };
}

async function requestWhoseHeadersNeverEnd(): Promise<StalledPeer> {
  const socket = await connectPinned(endpoint.value, 'http/1.1');
  socket.on('error', () => {});
  socket.write(`GET ${UNSERVED_PATH} HTTP/1.1\r\nHost: ${new URL(endpoint.value.origin).host}\r\n`);
  return socket;
}

async function streamThatNeverAnswersTheClose(): Promise<StalledPeer> {
  const { socket } = await eventStream();
  socket.pause();
  return { destroy: () => socket.terminate() };
}

describe('deleting a local brain', () => {
  const path = `${LOCAL_BRAINS_PATH}/${NOTES_BRAIN_ID}`;
  async function setup(deleteBrain: DeleteThisComputersBrain, release = () => {}) {
    const host = await startLocalEndpoint({
      event: () => undefined,
      listBrains: async () => THIS_COMPUTERS_BRAINS,
      deviceSettings: NO_DEVICE_SETTINGS_CALLS,
      mySettings: NO_SETTINGS_CALLS,
      deleteBrain,
      admitCall: () => release,
    });
    onTestFinished(() => host.close());
    const session = await openPageSession(host.value);
    onTestFinished(() => session.close());
    return { host, session };
  }

  test('a failed If-Match leaves the local brain untouched', async () => {
    const remove = vi
      .fn<DeleteThisComputersBrain>()
      .mockResolvedValue({ kind: 'deleted', folder: null });
    const { session } = await setup(remove);
    const answer = await session.request({
      method: 'DELETE',
      path,
      headers: { 'if-match': '"stale"' },
    });
    expect(answer.status).toBe(412);
    expect(JSON.parse(answer.body)).toMatchObject({ code: 'PRECONDITION_FAILED' });
    const missing = await session.request({
      method: 'DELETE',
      path: `${LOCAL_BRAINS_PATH}/${randomUUID()}`,
      headers: { 'if-match': '"stale"' },
    });
    expect(missing.status).toBe(404);
    expect(remove).not.toHaveBeenCalled();
  });

  test.each(['found', 'missing', 'failed'])(
    'shutdown answers once when an HTTP/1.1 If-Match lookup finishes late (%s)',
    async (result) => {
      const started = Promise.withResolvers<void>();
      const listing = Promise.withResolvers<LocalListedBrain[]>();
      const remove = vi.fn<DeleteThisComputersBrain>();
      const host = await startLocalEndpoint({
        event: () => undefined,
        listBrains: () => {
          started.resolve();
          return listing.promise;
        },
        deviceSettings: NO_DEVICE_SETTINGS_CALLS,
        mySettings: NO_SETTINGS_CALLS,
        deleteBrain: remove,
      });
      onTestFinished(() => host.close());
      const socket = await connectPinned(host.value, 'http/1.1');
      const received: Buffer[] = [];
      socket.on('data', (chunk: Buffer) => received.push(chunk));
      const ended = once(socket, 'close');
      socket.write(
        `DELETE ${path} HTTP/1.1\r\nHost: ${new URL(host.value.origin).host}\r\nOrigin: ok-app://localhost\r\n${LOCAL_ENDPOINT_CAPABILITY_HEADER}: ${host.value.capability}\r\nIf-Match: "stale"\r\nConnection: close\r\n\r\n`,
      );
      await started.promise;
      const writeHead = vi.spyOn(ServerResponse.prototype, 'writeHead');
      onTestFinished(() => writeHead.mockRestore());
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const closing = host.close();
      try {
        vi.advanceTimersByTime(LOCAL_ENDPOINT_CLOSE_GRACE_MS);
        expect(writeHead.mock.calls.map(([status]) => status)).toEqual([503]);
      } finally {
        vi.useRealTimers();
        if (result === 'failed') listing.reject(new Error('Listing failed'));
        else listing.resolve(result === 'found' ? THIS_COMPUTERS_BRAINS : []);
        await Promise.all([ended, closing]);
      }
      expect(writeHead).toHaveBeenCalledOnce();
      expect(Buffer.concat(received).toString('utf8')).not.toContain('WRITE_OUTCOME_UNKNOWN');
      expect(remove).not.toHaveBeenCalled();
    },
  );

  test('the host rejects a DELETE with a body before trying to delete', async () => {
    const remove = vi
      .fn<DeleteThisComputersBrain>()
      .mockResolvedValue({ kind: 'deleted', folder: null });
    const { session } = await setup(remove);
    const answer = await session.request({
      method: 'DELETE',
      path,
      body: JSON.stringify({ moveFolderToTrash: true }),
    });
    expect(answer.status).toBe(400);
    expect(JSON.parse(answer.body)).toMatchObject({ code: 'BAD_REQUEST' });
    expect(remove).not.toHaveBeenCalled();
  });

  test('a refused move to the Trash returns a conflict', async () => {
    const { session } = await setup(async () => ({
      kind: 'refused',
      refusal: {
        reason: 'trash-refused',
        trash: 'permission-denied',
        message: 'Access denied.',
        detail: null,
      },
    }));
    const answer = await session.request({
      method: 'DELETE',
      path: `${path}?moveFolderToTrash=true`,
    });
    expect(answer.status).toBe(409);
    expect(JSON.parse(answer.body)).toEqual({
      code: 'TRASH_REFUSED',
      message: 'Access denied.',
    });
    expect(answer.headers['retry-after']).toBeUndefined();
  });

  test('a confirmed store failure reports a finished Trash move separately from an unknown outcome', async () => {
    const remove = vi
      .fn<DeleteThisComputersBrain>()
      .mockResolvedValueOnce({
        kind: 'refused',
        refusal: {
          reason: 'not-deleted',
          folder: { path: '/fixture/notes', outcome: 'moved_to_trash' },
          message: 'The local store could not be removed.',
        },
      })
      .mockRejectedValueOnce(new Error('Lost connection'));
    const { session } = await setup(remove);
    const attempt = () =>
      session.request({ method: 'DELETE', path: `${path}?moveFolderToTrash=true` });
    const failed = await attempt();
    expect(failed.status).toBe(500);
    expect(JSON.parse(failed.body)).toEqual({
      code: 'BRAIN_NOT_DELETED',
      message: 'The local store could not be removed.',
      data: { folderMovedToTrash: true },
    });
    expect(failed.headers['retry-after']).toBeDefined();
    const unknown = await attempt();
    expect(unknown.status).toBe(504);
    expect(JSON.parse(unknown.body)).toMatchObject({
      code: 'WRITE_OUTCOME_UNKNOWN',
      message: expect.stringMatching(/brain list.*folder.*Trash/),
    });
    expect(unknown.headers['retry-after']).toBeUndefined();
  });

  async function holdDelete() {
    const started = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const release = vi.fn();
    const { host, session } = await setup(async () => {
      started.resolve();
      await finish.promise;
      return { kind: 'deleted', folder: null };
    }, release);
    onTestFinished(() => finish.resolve());
    const call = session.open({ method: 'DELETE', path });
    await started.promise;
    return { host, session, call, finish: finish.resolve, release };
  }

  test('shutdown delivers a confirmed delete result when deletion finishes within the socket grace period', async () => {
    const { host, session, call, finish } = await holdDelete();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const closing = host.close();
    try {
      await vi.advanceTimersByTimeAsync(LOCAL_ENDPOINT_CLOSE_GRACE_MS - 1);
    } finally {
      vi.useRealTimers();
      finish();
    }
    expect((await call.head)[':status']).toBe(200);
    expect((await call.outcome).kind).toBe('ended');
    expect(JSON.parse(call.received().toString('utf8'))).toEqual({
      brainId: NOTES_BRAIN_ID,
      folder: null,
    });
    await session.close();
    await closing;
  });

  test('a client that disconnects during deletion does not release the host until deletion finishes', async () => {
    const { host, session, call, finish, release } = await holdDelete();
    call.abort();
    await call.outcome;
    await session.close();
    let closed = false;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const closing = host.close().then(() => {
      closed = true;
    });
    try {
      await vi.advanceTimersByTimeAsync(2 * LOCAL_ENDPOINT_CLOSE_GRACE_MS);
      expect(release).not.toHaveBeenCalled();
      expect(closed).toBe(false);
    } finally {
      vi.useRealTimers();
      finish();
      await closing;
    }
    expect(release).toHaveBeenCalledOnce();
  });
});

test('Start at login rejects undeclared fields before changing the registration', async () => {
  let registration: StartAtLoginChoice = 'off';
  const host = await startLocalEndpoint({
    event: () => undefined,
    listBrains: async () => [],
    deviceSettings: NO_DEVICE_SETTINGS_CALLS,
    mySettings: NO_SETTINGS_CALLS,
    startAtLogin: {
      read: async () => ({ chosen: registration, system: 'not_registered' }),
      change: async (chosen) => {
        registration = chosen;
        return { kind: 'changed', answer: { chosen, system: 'registered' } };
      },
    },
  });
  onTestFinished(() => host.close());
  const session = await openPageSession(host.value);
  onTestFinished(() => session.close());
  const answer = await session.request({
    method: 'PUT',
    path: '/v1/local/device/start-at-login',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ chosen: 'app', extra: true }),
  });
  expect.soft(registration).toBe('off');
  expect(answer.status).toBe(400);
  expect(JSON.parse(answer.body)).toMatchObject({
    code: 'BAD_REQUEST',
    data: { issues: [{ path: [], message: expect.stringContaining('extra') }] },
  });
});

describe('a request', () => {
  test('an admitted request that nothing serves gets the public API’s 404 with the CORS grant', async () => {
    const answer = await (await page()).request();

    expect(answer.status).toBe(404);
    expect(answer.headers['content-type']).toContain('application/json');
    expect(answer.headers['access-control-allow-origin']).toBe('ok-app://localhost');
    expect(answer.headers['access-control-expose-headers']).toBe('*');
    expect(answer.headers[LOCAL_ENDPOINT_STATE_HEADER]).toBeUndefined();
    expect(refusals).toEqual([]);
  });

  test('an admitted request that arrives after the process began to end gets a 503 the app’s windows can read', async () => {
    const ending = await startLocalEndpoint({
      event: () => undefined,
      listBrains: async () => THIS_COMPUTERS_BRAINS,
      deviceSettings: NO_DEVICE_SETTINGS_CALLS,
      mySettings: NO_SETTINGS_CALLS,
      admitCall: () => 'ending',
    });
    onTestFinished(() => ending.close());
    const session = await openPageSession(ending.value);
    onTestFinished(() => session.close());

    const path = `${LOCAL_BRAINS_PATH}/${NOTES_BRAIN_ID}`;
    for (const request of [
      { method: 'GET', path: LOCAL_BRAINS_PATH },
      { method: 'GET', path },
      { method: 'DELETE', path },
    ] as const) {
      const answer = await session.request(request);
      expect(answer.status).toBe(503);
      expect(answer.body).toBe('');
      expect(answer.headers['content-type']).toBeUndefined();
      expect(answer.headers['access-control-allow-origin']).toBe('ok-app://localhost');
    }
  });

  test('this computer’s brains are answered with the CORS grant by an endpoint that has no Cloud part', async () => {
    const answer = await (await page()).request({ path: LOCAL_BRAINS_PATH });

    expect(answer.status).toBe(200);
    expect(answer.headers['access-control-allow-origin']).toBe('ok-app://localhost');
    expect(answer.headers['cache-control']).toBe('no-store');
    expect(answer.headers[LOCAL_ENDPOINT_STATE_HEADER]).toBeUndefined();
    expect(LocalBrainsSchema.parse(JSON.parse(answer.body))).toEqual({
      items: THIS_COMPUTERS_BRAINS.toSorted((a, b) => (a.id < b.id ? -1 : 1)),
      nextCursor: null,
    });
    expect(refusals).toEqual([]);
  });

  test('this computer’s brains are paged in order of id, each once, resuming after a brain that went between pages, a later page asking for a continuation read', async () => {
    const brains = Array.from(
      { length: 5 },
      (_, index): LocalListedBrain => ({
        id: `brain-${index}`,
        name: `brain ${index}`,
        description: '',
        lastOpenedAt: null,
        createdAt: null,
        folder: `/fixture/brain-${index}`,
        availability: { kind: 'available' },
      }),
    );
    let listed = brains.toReversed();
    const reads: boolean[] = [];
    const paged = await startLocalEndpoint({
      event: () => undefined,
      listBrains: async ({ continuation }) => {
        reads.push(continuation);
        return listed;
      },
      deviceSettings: NO_DEVICE_SETTINGS_CALLS,
      mySettings: NO_SETTINGS_CALLS,
    });
    onTestFinished(() => paged.close());
    const session = await openPageSession(paged.value);
    onTestFinished(() => session.close());
    const read = async (query: string) => {
      const answer = await session.request({ path: `${LOCAL_BRAINS_PATH}?${query}` });
      expect(answer.status).toBe(200);
      return LocalBrainsSchema.parse(JSON.parse(answer.body));
    };

    const first = await read('limit=2');
    expect(first.items.map((brain) => brain.id)).toEqual(['brain-0', 'brain-1']);
    expect(first.nextCursor).toEqual(expect.any(String));
    listed = listed.filter((brain) => brain.id !== 'brain-1');
    const second = await read(`limit=2&cursor=${encodeURIComponent(first.nextCursor ?? '')}`);
    expect(second.items.map((brain) => brain.id)).toEqual(['brain-2', 'brain-3']);
    expect(second.nextCursor).toEqual(expect.any(String));
    const last = await read(`limit=2&cursor=${encodeURIComponent(second.nextCursor ?? '')}`);
    expect(last).toEqual({ items: [brains[4]], nextCursor: null });
    expect(reads).toEqual([false, true, true]);
  });

  test('includeTotalCount counts exactly the brains a full cursor walk lists, on every page and with two limits, leaving out a brain moved to the Cloud', async () => {
    const folderBrain = (index: number) => ({
      entry: {
        kind: 'imported' as const,
        scope: 'this-device' as const,
        alias: `brain-${index}`,
        projectId: `brain-${index}`,
        directory: `/state/projects/brain-${index}`,
        databasePath: `/state/projects/brain-${index}/project.sqlite`,
        contentRoot: `/fixture/brain-${index}`,
      },
    });
    const movedToTheCloud = {
      entry: {
        kind: 'unavailable' as const,
        directory: '/state/projects/moved',
        projectId: 'brain-moved',
        reason: 'converted' as const,
        message: 'The brain moved to the Cloud.',
      },
    };
    const counting = await startLocalEndpoint({
      event: () => undefined,
      listBrains: async () =>
        listedBrains([
          folderBrain(0),
          folderBrain(1),
          movedToTheCloud,
          folderBrain(2),
          folderBrain(3),
          folderBrain(4),
        ]),
      deviceSettings: NO_DEVICE_SETTINGS_CALLS,
      mySettings: NO_SETTINGS_CALLS,
    });
    onTestFinished(() => counting.close());
    const session = await openPageSession(counting.value);
    onTestFinished(() => session.close());
    const read = async (query: string) => {
      const answer = await session.request({ path: `${LOCAL_BRAINS_PATH}?${query}` });
      expect(answer.status).toBe(200);
      return JSON.parse(answer.body) as {
        items: { id: string }[];
        nextCursor: string | null;
        totalCount?: number;
      };
    };
    const walk = async (query: string) => {
      const pages = [];
      let cursor: string | null = null;
      do {
        const page = await read(
          cursor === null ? query : `${query}&cursor=${encodeURIComponent(cursor)}`,
        );
        pages.push(page);
        cursor = page.nextCursor;
      } while (cursor !== null);
      return pages;
    };

    for (const limit of [2, 3]) {
      const pages = await walk(`limit=${limit}&includeTotalCount=true`);
      const walked = pages.flatMap((page) => page.items.map((brain) => brain.id));
      expect(walked).toEqual(['brain-0', 'brain-1', 'brain-2', 'brain-3', 'brain-4']);
      expect(pages.map((page) => page.totalCount)).toEqual(pages.map(() => walked.length));
    }
    for (const query of ['limit=2', 'limit=2&includeTotalCount=false'])
      for (const page of await walk(query)) expect(page).not.toHaveProperty('totalCount');
  });

  test.each([
    ['a malformed cursor', 'cursor=bm9wZQ', '`cursor` is not a nextCursor'],
    ['a limit past 100', 'limit=101', '`limit`'],
    ['a query the list does not take', 'page=2', 'takes no `page`'],
  ])(
    'this computer’s brains refuse %s with the public API’s 400 naming it, before listing',
    async (_label, query, named) => {
      const listBrains = vi.fn(async () => THIS_COMPUTERS_BRAINS);
      const refusing = await startLocalEndpoint({
        event: () => undefined,
        listBrains,
        deviceSettings: NO_DEVICE_SETTINGS_CALLS,
        mySettings: NO_SETTINGS_CALLS,
      });
      onTestFinished(() => refusing.close());
      const session = await openPageSession(refusing.value);
      onTestFinished(() => session.close());

      const answer = await session.request({ path: `${LOCAL_BRAINS_PATH}?${query}` });

      expect(answer.status).toBe(400);
      const body = JSON.parse(answer.body);
      expect(body).toMatchObject({ code: 'BAD_REQUEST' });
      expect(body.message).toContain(named);
      expect(answer.headers['access-control-allow-origin']).toBe('ok-app://localhost');
      expect(listBrains).not.toHaveBeenCalled();
    },
  );

  test('a preflight is answered by the endpoint without the capability, allowing only what the app’s windows send', async () => {
    const answer = await (await page()).request({
      method: 'OPTIONS',
      headers: {
        [LOCAL_ENDPOINT_CAPABILITY_HEADER]: undefined,
        'access-control-request-method': 'PATCH',
        'access-control-request-headers': `${LOCAL_ENDPOINT_CAPABILITY_HEADER}, content-type`,
      },
    });

    expect(answer.status).toBe(204);
    expect(answer.headers['access-control-allow-origin']).toBe('ok-app://localhost');
    expect(answer.headers['access-control-allow-methods']).toBe(
      'GET, QUERY, POST, PUT, PATCH, DELETE, OPTIONS',
    );
    expect(listed(answer.headers['access-control-allow-headers'])).toEqual(
      listed(
        [
          LOCAL_ENDPOINT_CAPABILITY_HEADER,
          ...CLOUD_RENDERER_REQUEST_HEADERS.filter((name) => name !== 'Authorization'),
        ].join(', '),
      ),
    );
    expect(answer.headers['access-control-max-age']).toBe('7200');
    expect(answer.headers['access-control-allow-credentials']).toBeUndefined();
    expect(refusals).toEqual([]);
  });

  test('If-Match accepts a wildcard for an existing local brain and preserves a missing brain’s 404', async () => {
    const session = await page();
    const headers = { 'if-match': '*' };
    const found = await session.request({
      path: `${LOCAL_BRAINS_PATH}/${NOTES_BRAIN_ID}`,
      headers,
    });
    const missing = await session.request({
      path: `${LOCAL_BRAINS_PATH}/${randomUUID()}`,
      headers,
    });
    expect(found.status).toBe(200);
    expect(missing.status).toBe(404);
  });

  test('allows conditional headers on a Cloud file listing preflight', async () => {
    const answer = await (await page()).request({
      method: 'OPTIONS',
      path: `/v1/brains/${NOTES_BRAIN_ID}/files?recursive=true`,
      headers: {
        [LOCAL_ENDPOINT_CAPABILITY_HEADER]: undefined,
        'access-control-request-method': 'GET',
        'access-control-request-headers': `${LOCAL_ENDPOINT_CAPABILITY_HEADER}, if-match, if-none-match`,
      },
    });

    expect(answer.status).toBe(204);
    expect(answer.headers['access-control-allow-origin']).toBe('ok-app://localhost');
    expect(listed(answer.headers['access-control-allow-headers'])).toEqual(
      expect.arrayContaining([LOCAL_ENDPOINT_CAPABILITY_HEADER, 'if-match', 'if-none-match']),
    );
  });

  test.each([
    ['another Host', { ':authority': 'localhost:1' }, 421, 'host'],
    ['a page from a local project’s server', { origin: 'http://127.0.0.1:5173' }, 403, 'origin'],
    [
      'another launch’s capability',
      { [LOCAL_ENDPOINT_CAPABILITY_HEADER]: 'x'.repeat(43) },
      403,
      'capability',
    ],
    ['no capability', { [LOCAL_ENDPOINT_CAPABILITY_HEADER]: undefined }, 403, 'capability'],
  ] as const)(
    'a request with %s is refused with no grant and no state, and logged by its reason',
    async (_name, headers, status, reason) => {
      const answer = await (await page()).request({ method: 'POST', headers });

      expect(answer.status).toBe(status);
      expect(answer.headers['access-control-allow-origin']).toBeUndefined();
      expect(answer.headers[LOCAL_ENDPOINT_STATE_HEADER]).toBeUndefined();
      expect(answer.body).toBe('');
      expect(refusals).toEqual([{ event: 'local-endpoint.refused', reason, upgrade: false }]);
    },
  );
});

describe('a refused request over HTTP/1.1', () => {
  test('is answered with its connection closed, so the rest of its body is never read', async () => {
    const socket = await connectPinned(endpoint.value, 'http/1.1');
    socket.on('error', () => {});
    const received: Buffer[] = [];
    socket.on('data', (chunk: Buffer) => received.push(chunk));
    const ended = new Promise<void>((resolve) => socket.once('close', () => resolve()));

    socket.write(
      `POST /v1/me HTTP/1.1\r\nHost: ${new URL(endpoint.value.origin).host}\r\nOrigin: https://pages.example\r\nContent-Type: application/json\r\nContent-Length: 1048576\r\n\r\n{"partial":`,
    );
    await ended;

    const head = Buffer.concat(received).toString('latin1').split('\r\n\r\n')[0] ?? '';
    expect(head.split('\r\n')[0]).toBe('HTTP/1.1 403 Forbidden');
    expect(head.toLowerCase()).toContain('connection: close');
    expect(socket.bytesWritten).toBeLessThan(1_048_576);
    expect(refusals).toEqual([
      { event: 'local-endpoint.refused', reason: 'origin', upgrade: false },
    ]);
  });
});

describe('a socket upgrade', () => {
  test('an admitted upgrade to a path nothing serves is answered 404 on the same listener', async () => {
    expect(await openPageSocket(endpoint.value, { path: UNSERVED_PATH })).toEqual({
      kind: 'refused',
      status: 404,
    });
    expect(refusals).toEqual([]);
  });

  test.each([
    ['another Host', { headers: { host: 'localhost:1' } }, 421, 'host'],
    ['a page in a browser', { headers: { origin: 'https://pages.example' } }, 403, 'origin'],
    [
      'another launch’s capability',
      { protocols: localEndpointSubprotocols(randomBytes(32).toString('base64url')) },
      403,
      'capability',
    ],
  ] as const)(
    'an event stream with %s is refused before any 101 and logged by its reason',
    async (_name, options, status, reason) => {
      expect(
        await openPageSocket(endpoint.value, { path: LOCAL_ENDPOINT_EVENTS_PATH, ...options }),
      ).toEqual({ kind: 'refused', status });
      expect(refusals).toEqual([{ event: 'local-endpoint.refused', reason, upgrade: true }]);
    },
  );
});

describe('the event stream', () => {
  test('every stream open when an event is sent gets it as one text message that names it and carries no value', async () => {
    const first = await eventStream();
    const second = await eventStream();
    expect(first.socket.protocol).toBe('ok-relay');

    endpoint.sendEvent(LOCAL_ENDPOINT_EVENT_TYPES.accountChanged);

    await vi.waitFor(() => expect(second.received).toHaveLength(1));
    await vi.waitFor(() => expect(first.received).toHaveLength(1));
    expect(first.received).toEqual(sent('account'));
    expect(second.received).toEqual(sent('account'));
    expect(LocalEndpointEventSchema.parse(first.received[0]?.message)).toEqual({ type: 'account' });
  });

  test('a stream gets the events sent after it opened, in the order they were sent, and none from before', async () => {
    const early = await eventStream();
    endpoint.sendEvent(LOCAL_ENDPOINT_EVENT_TYPES.thisComputersBrainListChanged);
    await vi.waitFor(() => expect(early.received).toHaveLength(1));
    const late = await eventStream();

    endpoint.sendEvent(LOCAL_ENDPOINT_EVENT_TYPES.settingsChanged);
    endpoint.sendEvent(LOCAL_ENDPOINT_EVENT_TYPES.accountChanged);

    await vi.waitFor(() => expect(late.received).toHaveLength(2));
    await vi.waitFor(() => expect(early.received).toHaveLength(3));
    expect(late.received).toEqual(sent('settings', 'account'));
    expect(early.received).toEqual(sent('brains', 'settings', 'account'));
  });

  test('closing the endpoint closes its event streams as going away', async () => {
    const { socket } = await eventStream();
    const closed = new Promise<number>((resolve) => socket.once('close', resolve));

    await endpoint.close();

    expect(await closed).toBe(1001);
  });

  test('a stream that sends a frame the endpoint cannot accept is closed alone, and the other streams keep their events', async () => {
    const broken = await eventStream();
    const kept = await eventStream();
    const closed = new Promise<void>((resolve) => broken.socket.once('close', () => resolve()));

    broken.socket.send(Buffer.from([0xff, 0xfe]), { binary: false });
    await closed;
    endpoint.sendEvent(LOCAL_ENDPOINT_EVENT_TYPES.accountChanged);

    await vi.waitFor(() => expect(kept.received).toEqual(sent('account')));
  });
});

describe('closing the endpoint', () => {
  test.each([
    ['a TLS handshake that never finishes', handshakeThatNeverFinishes],
    ['an HTTP/1.1 request whose headers never end', requestWhoseHeadersNeverEnd],
    ['an event stream whose page never answers the close frame', streamThatNeverAnswersTheClose],
  ] as const)('%s does not hold the close past its grace', async (_name, stall) => {
    stalled.push(await stall());
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const closing = endpoint.close();
    await vi
      .advanceTimersByTimeAsync(LOCAL_ENDPOINT_CLOSE_GRACE_MS)
      .finally(() => vi.useRealTimers());

    await expect(closing).resolves.toBeUndefined();
  });

  test('a page whose forwarded request never finishes its body gets its answer at the grace, and holds the close for one more grace at most', async () => {
    let forwarded = 0;
    const holdingCloud: LocalEndpointCloud = {
      origin: 'http://127.0.0.1:9',
      account: async () => 'cloud_unreachable',
      cloudRelease: async () => ({ kind: 'unavailable' }),
      onAccountChange: () => () => undefined,
      forward: (call) => {
        forwarded += 1;
        call.body.resume();
        call.page.closing.addEventListener('abort', () => call.page.state('cloud_unreachable'));
      },
      relay: () => undefined,
      closeRelayedSockets: async () => undefined,
      close: () => undefined,
    };
    const held = await startLocalEndpoint({
      event: () => undefined,
      listBrains: async () => [],
      deviceSettings: NO_DEVICE_SETTINGS_CALLS,
      mySettings: NO_SETTINGS_CALLS,
      cloud: holdingCloud,
    });
    const session = await openPageSession(held.value);
    sessions.push(session);
    const call = session.open({
      method: 'POST',
      path: `/v1/brains/${randomUUID()}/comments`,
      unfinishedBody: '{"body":',
    });
    await vi.waitFor(() => expect(forwarded).toBe(1));

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let closed = false;
    const closing = held.close().then(() => {
      closed = true;
    });
    await vi.advanceTimersByTimeAsync(LOCAL_ENDPOINT_CLOSE_GRACE_MS);
    const answered = await call.head;
    const stillOpen = !closed;
    await vi
      .advanceTimersByTimeAsync(LOCAL_ENDPOINT_CLOSE_GRACE_MS)
      .finally(() => vi.useRealTimers());

    expect(answered[LOCAL_ENDPOINT_STATE_HEADER]).toBe('cloud_unreachable');
    expect(stillOpen).toBe(true);
    await expect(closing).resolves.toBeUndefined();
  }, 10_000);
});

describe('the page stand-in', () => {
  test('refuses an endpoint that presents a certificate other than the one main read, for requests and sockets', async () => {
    const misread = {
      ...endpoint.value,
      fingerprint256: certificateFingerprint256(makeLocalEndpointCertificate().certificatePem),
    };

    await expect(openPageSession(misread)).rejects.toThrow(CERTIFICATE_MISMATCH);
    await expect(openPageSocket(misread, { path: LOCAL_ENDPOINT_EVENTS_PATH })).rejects.toThrow(
      CERTIFICATE_MISMATCH,
    );
  });
});
