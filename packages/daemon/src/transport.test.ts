import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { publicApiRefusalResponse } from '@inkeep/openknowledge-server/public-api-handler';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import {
  type BrainRequestGrant,
  BrainRequestQueues,
  FolderRequestPacer,
} from './bindings/brain-request-pacing.ts';
import { createFolderScope } from './folder-scope.ts';
import { FolderSyncIdentitySlot } from './folder-sync/identity.ts';
import {
  createAuthenticatedTransport,
  DaemonAuthenticationError,
  daemonUserAgent,
  FolderSyncIdentityRefusedError,
  type FolderSyncRefusalNotice,
  folderSyncSocketRefusalOf,
  HeldRequestReleasedError,
} from './transport.ts';

test('authenticated transport scopes credentials, refuses redirects, and rereads credentials for HTTP and WebSocket reconnects', async () => {
  const received: string[] = [];
  const sockets = new WebSocketServer({ noServer: true });
  const server = createServer((request, response) => {
    received.push(request.url ?? '');
    if (request.url?.endsWith('/redirect')) {
      response.writeHead(302, { location: '/outside' });
    } else if (request.url?.endsWith('/denied')) {
      response.writeHead(403);
    } else if (request.url?.endsWith('/missing')) {
      response.writeHead(404);
    } else if (request.headers.cookie !== `session=${token}`) {
      response.writeHead(401);
    } else {
      response.setHeader('content-type', 'application/json');
    }
    response.end(
      JSON.stringify({ cookie: request.headers.cookie, origin: request.headers.origin }),
    );
  });
  server.on('upgrade', (request, socket, head) => {
    if (request.headers.cookie !== `session=${token}`) {
      socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      return;
    }
    sockets.handleUpgrade(request, socket, head, (client) => {
      client.send(request.headers.cookie ?? '');
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No server address');
  const origin = `http://127.0.0.1:${address.port}`;
  const brain = `${origin}/projects/one`;
  let token = 'first';
  let savedToken: string | null = token;
  const transport = createAuthenticatedTransport(brain, async () => {
    if (savedToken === null) throw new DaemonAuthenticationError();
    return { Cookie: `session=${savedToken}` };
  });
  try {
    const response = await transport.fetch(`${brain}/v1/brains/one/files`);
    expect(await response.json()).toEqual({ cookie: 'session=first', origin });
    const Socket = transport.WebSocketPolyfill;
    if (!Socket) throw new Error('No authenticated socket');
    const connect = async () => {
      const client = new Socket(`${brain.replace('http:', 'ws:')}/collab`);
      try {
        const [message] = await once(client, 'message');
        return String(message);
      } finally {
        client.close();
      }
    };
    expect(await connect()).toBe('session=first');
    token = 'renewed';
    savedToken = token;
    expect(await connect()).toBe('session=renewed');
    expect((await transport.fetch(`${brain}/v1/brains/one/files`)).ok).toBe(true);
    await expect(transport.fetch(`${brain}/redirect`)).rejects.toThrow();
    expect(received).not.toContain('/outside');
    const manual = await transport.fetch(`${brain}/redirect`, { redirect: 'manual' });
    expect(manual.status).toBe(302);
    expect(received).not.toContain('/outside');
    await expect(transport.fetch(`${brain}/redirect`, { redirect: 'follow' })).rejects.toThrow();
    expect(received).not.toContain('/outside');
    expect((await transport.fetch(`${brain}/denied`)).status).toBe(403);
    expect((await transport.fetch(`${brain}/missing`)).status).toBe(404);
    for (const target of [
      `${origin}/projects/two/v1/brains/two/files`,
      `${origin}/projects/one-evil/v1/brains/one-evil/files`,
      `${brain}/../two/v1/brains/two/files`,
      'https://elsewhere.example.com/projects/one/v1/brains/one/files',
    ]) {
      await expect(transport.fetch(target)).rejects.toThrow('outside the configured brain');
      expect(() => new Socket(target.replace(/^http/, 'ws'))).toThrow(
        'outside the configured brain',
      );
    }
    savedToken = 'expired';
    await expect(transport.fetch(`${brain}/v1/brains/one/files`)).rejects.toThrow(
      DaemonAuthenticationError,
    );
    await expect(connect()).rejects.toThrow('401');
    savedToken = null;
    await expect(connect()).rejects.toThrow(DaemonAuthenticationError);
  } finally {
    for (const client of sockets.clients) client.terminate();
    sockets.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('daemonUserAgent names the desktop version it runs inside, and dev otherwise', () => {
  expect(daemonUserAgent({ OK_DESKTOP_VERSION: '0.82.1' })).toBe('ok-daemon/0.82.1');
  expect(daemonUserAgent({ OK_DESKTOP_VERSION: '0.83.0-beta.2' })).toBe('ok-daemon/0.83.0-beta.2');
  expect(daemonUserAgent({})).toBe('ok-daemon/dev');
  expect(daemonUserAgent({ OK_DESKTOP_VERSION: '1.0\r\nX-Injected: yes' })).toBe('ok-daemon/dev');
});

test('authenticated transport identifies the daemon on HTTP requests and on the collaboration handshake', async () => {
  const agents: string[] = [];
  const sockets = new WebSocketServer({ noServer: true });
  const server = createServer((request, response) => {
    agents.push(`http ${request.headers['user-agent'] ?? ''}`);
    response.end('{}');
  });
  server.on('upgrade', (request, socket, head) => {
    agents.push(`ws ${request.headers['user-agent'] ?? ''}`);
    sockets.handleUpgrade(request, socket, head, (client) => client.send('ok'));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No server address');
  const brain = `http://127.0.0.1:${address.port}/projects/one`;
  const transport = createAuthenticatedTransport(
    brain,
    async () => ({ Cookie: 'session=a' }),
    globalThis.fetch,
    'ok-daemon/9.9.9',
  );
  try {
    await (await transport.fetch(`${brain}/v1/brains/one/files`)).text();
    const Socket = transport.WebSocketPolyfill;
    if (!Socket) throw new Error('No authenticated socket');
    const client = new Socket(`${brain.replace('http:', 'ws:')}/collab`);
    await once(client, 'message');
    client.close();
    expect(agents).toEqual(['http ok-daemon/9.9.9', 'ws ok-daemon/9.9.9']);
  } finally {
    sockets.close();
    server.close();
  }
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

test.each([
  ['0.89.7-cloud.14310', 'cloud', '0.89.7-cloud.14310'],
  ['', 'cloud', null],
  ['0.89.20', 'stable', null],
  ['0.89.21', 'cloud', null],
  ['1.0.0', 'stable', '1.0.0'],
])(
  'with OK_RELEASE_VERSION %j in the %s product the daemon sends Cloud app version %j on HTTP requests and on the collaboration handshake',
  async (releaseVersion, product, sent) => {
    vi.stubEnv('OK_RELEASE_VERSION', releaseVersion);
    vi.stubEnv('OPENKNOWLEDGE_CHANNEL', product);
    const versions: (string | string[] | null)[] = [];
    const sockets = new WebSocketServer({ noServer: true });
    const server = createServer((request, response) => {
      versions.push(request.headers['openknowledge-cloud-app-version'] ?? null);
      response.end('{}');
    });
    server.on('upgrade', (request, socket, head) => {
      versions.push(request.headers['openknowledge-cloud-app-version'] ?? null);
      sockets.handleUpgrade(request, socket, head, (client) => client.send('ok'));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('No server address');
    const brain = `http://127.0.0.1:${address.port}/projects/one`;
    const transport = createAuthenticatedTransport(brain, async () => ({ Cookie: 'session=a' }));
    try {
      await (
        await transport.fetch(`${brain}/v1/brains/one/folder-sync/bindings`, { method: 'POST' })
      ).text();
      const Socket = transport.WebSocketPolyfill;
      if (!Socket) throw new Error('No authenticated socket');
      const client = new Socket(`${brain.replace('http:', 'ws:')}/collab`);
      await once(client, 'message');
      client.close();
      expect(versions).toEqual([sent, sent]);
    } finally {
      sockets.close();
      server.close();
    }
  },
);

test.each([
  [
    'a minimum app version refusal',
    { reason: 'client-outdated', minAppVersion: '0.90.0', appVersion: '0.89.7-cloud.14310' },
    { outdated: 1, identity: 0 },
  ],
  [
    'a folder sync identity refusal',
    { reason: 'upgrade_required', folderSyncRefusal: 'binding_malformed', committed: false },
    { outdated: 0, identity: 1 },
  ],
])(
  'a 409 answer carrying %s reaches only its own listener, from any route',
  async (_kind, data, expected) => {
    const brainId = '6f1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a4b';
    const brain = `https://cloud.test/projects/${brainId}`;
    const transport = createAuthenticatedTransport(
      brain,
      async () => ({ Cookie: 'session=a' }),
      async () => Response.json({ code: 'CONFLICT', message: 'refused', data }, { status: 409 }),
    );
    const heard = { outdated: 0, identity: 0 };
    transport.onClientOutdated?.(() => {
      heard.outdated += 1;
    });
    transport.onFolderSyncRefused?.(() => {
      heard.identity += 1;
    });

    const answer = await transport.fetch(
      `${brain}/v1/brains/${brainId}/folder-sync/bindings/b/batches/x/seal`,
      { method: 'POST' },
    );

    expect(answer.status).toBe(409);
    expect(heard).toEqual(expected);
  },
);

test('authenticated transport credentials the brain’s /v1 upload procedures under the brain path and refuses the top-level /v1 form', async () => {
  const brainId = '6f1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a4b';
  const brain = `https://cloud.test/projects/${brainId}`;
  const sent: string[] = [];
  const transport = createAuthenticatedTransport(
    brain,
    async () => ({ Authorization: 'Bearer project-token' }),
    async (input, init) => {
      sent.push(`${input} ${new Headers(init?.headers).get('authorization')}`);
      return new Response('{}');
    },
  );

  await transport.fetch(`${brain}/v1/brains/${brainId}/uploads`, { method: 'POST' });
  await expect(
    transport.fetch(`https://cloud.test/v1/brains/${brainId}/uploads`, { method: 'POST' }),
  ).rejects.toThrow('outside the configured brain');

  expect(sent).toEqual([`${brain}/v1/brains/${brainId}/uploads Bearer project-token`]);
});

test.each([
  ['projects', 'brains'],
  ['brains', 'projects'],
])(
  'a brain configured under /%s/ is credentialed under /%s/ too, and no other brain is',
  async (configured, other) => {
    const brainId = '6f1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a4b';
    const otherId = '7f1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a4b';
    const sent: string[] = [];
    const transport = createAuthenticatedTransport(
      `https://cloud.test/${configured}/${brainId}`,
      async () => ({ Authorization: 'Bearer brain-token' }),
      async (input, init) => {
        sent.push(`${input} ${new Headers(init?.headers).get('authorization')}`);
        return new Response('{}');
      },
    );

    await transport.fetch(`https://cloud.test/${configured}/${brainId}/api/status`);
    await transport.fetch(`https://cloud.test/${other}/${brainId}/api/status`);
    await expect(
      transport.fetch(`https://cloud.test/${other}/${otherId}/api/status`),
    ).rejects.toThrow('outside the configured brain');

    expect(sent).toEqual([
      `https://cloud.test/${configured}/${brainId}/api/status Bearer brain-token`,
      `https://cloud.test/${other}/${brainId}/api/status Bearer brain-token`,
    ]);
  },
);

test('a folder sync identity rides on every HTTP request and handshake, and a 4426 or 4409 close names the refused identity and stops new handshakes for it until it changes', async () => {
  const handshakes: (string | undefined)[] = [];
  const requests: (string | undefined)[] = [];
  const sockets = new WebSocketServer({ noServer: true });
  const server = createServer((request, response) => {
    requests.push(request.headers['openknowledge-folder-sync-binding'] as string | undefined);
    response.end('{}');
  });
  server.on('upgrade', (request, socket, head) => {
    const binding = request.headers['openknowledge-folder-sync-binding'] as string | undefined;
    handshakes.push(binding);
    sockets.handleUpgrade(request, socket, head, (client) => {
      if (binding?.startsWith('11111111')) client.close(4426, 'upgrade-required:binding-malformed');
      else if (binding?.startsWith('55555555'))
        client.close(4409, 'binding-not-current:binding-revoked');
      else client.send('welcome');
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No server address');
  const brain = `http://127.0.0.1:${address.port}/projects/one`;
  const identity = new FolderSyncIdentitySlot();
  const outdated = {
    bindingId: '11111111-1111-4111-8111-111111111111',
    incarnationId: '22222222-2222-4222-8222-222222222222',
  };
  const replaced = {
    bindingId: '55555555-5555-4555-8555-555555555555',
    incarnationId: '66666666-6666-4666-8666-666666666666',
  };
  const fresh = {
    bindingId: '33333333-3333-4333-8333-333333333333',
    incarnationId: '44444444-4444-4444-8444-444444444444',
  };
  const header = (value: { bindingId: string; incarnationId: string }) =>
    `${value.bindingId}.${value.incarnationId}`;
  const transport = createAuthenticatedTransport(
    brain,
    async () => ({ Cookie: 'session=one' }),
    undefined,
    undefined,
    undefined,
    identity,
  );
  const notices: FolderSyncRefusalNotice[] = [];
  transport.onFolderSyncRefused?.((notice) => notices.push(notice));
  const Socket = transport.WebSocketPolyfill;
  if (!Socket) throw new Error('No authenticated socket');
  const closeOf = async (client: InstanceType<typeof Socket>) => {
    const [code] = (await once(client, 'close')) as [number];
    return code;
  };
  const refusedLocally = async () => {
    const refused = new Socket(`${brain.replace('http:', 'ws:')}/collab`);
    const refusal = await new Promise<Error>((resolve) => refused.once('error', resolve));
    expect(refusal).toBeInstanceOf(FolderSyncIdentityRefusedError);
    return (refusal as FolderSyncIdentityRefusedError).notice.kind;
  };
  try {
    await transport.fetch(`${brain}/v1/brains/one/files`);
    expect(requests).toEqual([undefined]);

    identity.set(outdated);
    await transport.fetch(`${brain}/v1/brains/one/files`);
    expect(requests.at(-1)).toBe(header(outdated));
    expect(await closeOf(new Socket(`${brain.replace('http:', 'ws:')}/collab`))).toBe(4426);
    expect(notices).toEqual([
      { kind: 'upgrade-required', cause: 'binding-malformed', binding: header(outdated) },
    ]);
    expect(await refusedLocally()).toBe('upgrade-required');
    expect(handshakes).toEqual([header(outdated)]);

    identity.set(replaced);
    expect(await closeOf(new Socket(`${brain.replace('http:', 'ws:')}/collab`))).toBe(4409);
    expect(notices.at(-1)).toEqual({
      kind: 'binding-not-current',
      cause: 'binding-revoked',
      binding: header(replaced),
    });
    expect(await refusedLocally()).toBe('binding-not-current');

    identity.set(fresh);
    const accepted = new Socket(`${brain.replace('http:', 'ws:')}/collab`);
    const [message] = await once(accepted, 'message');
    expect(String(message)).toBe('welcome');
    expect(transport.folderSyncBindingOf?.(accepted)).toBe(header(fresh));
    accepted.close();
    expect(handshakes).toEqual([header(outdated), header(replaced), header(fresh)]);
    expect(notices).toHaveLength(2);
  } finally {
    sockets.close();
    server.close();
  }
});

test('a 409 folder sync refusal on any HTTP route is reported with the identity the request carried, in both the /v1 and problem shapes, and other conflicts are not', async () => {
  const bodies: Record<string, { type: string; body: unknown }> = {
    '/orpc-upgrade': {
      type: 'application/json',
      body: {
        code: 'CONFLICT',
        status: 409,
        message: 'update',
        data: {
          reason: 'upgrade_required',
          folderSyncRefusal: 'protocol_unsupported',
          committed: false,
        },
      },
    },
    '/problem-rebind': {
      type: 'application/problem+json',
      body: {
        type: 'urn:openknowledge:error:folder-sync-binding-not-current',
        title: 'rebind',
        status: 409,
        reason: 'binding_not_current',
        folderSyncRefusal: 'stale_incarnation',
        committed: false,
      },
    },
    '/orpc-operation': {
      type: 'application/json',
      body: {
        code: 'CONFLICT',
        status: 409,
        message: 'operation',
        data: {
          reason: 'operation_required',
          folderSyncRefusal: 'operation_required',
          committed: false,
        },
      },
    },
    '/plain-conflict': {
      type: 'application/json',
      body: {
        code: 'CONFLICT',
        status: 409,
        message: 'x',
        data: { reason: 'conflict' },
      },
    },
    '/unknown-refusal': {
      type: 'application/json',
      body: { reason: 'upgrade_required', folderSyncRefusal: 'from_the_future' },
    },
  };
  const server = createServer((request, response) => {
    const answer = bodies[(request.url ?? '').replace('/projects/one', '')];
    response.writeHead(409, { 'content-type': answer?.type ?? 'application/json' });
    response.end(JSON.stringify(answer?.body ?? {}));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No server address');
  const brain = `http://127.0.0.1:${address.port}/projects/one`;
  const identity = new FolderSyncIdentitySlot();
  identity.set({
    bindingId: '33333333-3333-4333-8333-333333333333',
    incarnationId: '44444444-4444-4444-8444-444444444444',
  });
  const binding = '33333333-3333-4333-8333-333333333333.44444444-4444-4444-8444-444444444444';
  const transport = createAuthenticatedTransport(
    brain,
    async () => ({ Cookie: 'session=one' }),
    undefined,
    undefined,
    undefined,
    identity,
  );
  const notices: FolderSyncRefusalNotice[] = [];
  transport.onFolderSyncRefused?.((notice) => notices.push(notice));
  try {
    for (const path of Object.keys(bodies)) {
      const response = await transport.fetch(`${brain}${path}`);
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual(bodies[path]?.body);
    }
    expect(notices).toEqual([
      { kind: 'upgrade-required', cause: 'protocol-unsupported', binding },
      { kind: 'binding-not-current', cause: 'stale-incarnation', binding },
      { kind: 'operation-required', cause: 'operation-required', binding },
    ]);
  } finally {
    server.close();
  }
});

test('collaboration refusal reasons parse into the refusal class and its exact cause', () => {
  expect(folderSyncSocketRefusalOf('upgrade-required:protocol-missing')).toEqual({
    kind: 'upgrade-required',
    cause: 'protocol-missing',
  });
  expect(folderSyncSocketRefusalOf('binding-not-current:binding-not-found')).toEqual({
    kind: 'binding-not-current',
    cause: 'binding-not-found',
  });
  expect(folderSyncSocketRefusalOf('upgrade-required')).toEqual({
    kind: 'upgrade-required',
    cause: null,
  });
  expect(folderSyncSocketRefusalOf('binding-not-current:protocol-missing')).toEqual({
    kind: 'binding-not-current',
    cause: null,
  });
  expect(folderSyncSocketRefusalOf('upgrade-required:something-new')).toEqual({
    kind: 'upgrade-required',
    cause: null,
  });
  expect(folderSyncSocketRefusalOf('lineage-mismatch')).toBeNull();
});

test('HTTP publication rechecks exclusion after waiting for authentication', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'ok-auth-admission-'));
  const scope = createFolderScope(folder);
  const headersEntered = Promise.withResolvers<void>();
  const releaseHeaders = Promise.withResolvers<void>();
  const received: string[] = [];
  const server = createServer((request, response) => {
    received.push(request.url ?? '');
    response.end('{}');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No server address');
  const brain = `http://127.0.0.1:${address.port}/projects/one`;
  const transport = createAuthenticatedTransport(brain, async () => {
    headersEntered.resolve();
    await releaseHeaders.promise;
    return {};
  });
  const assertAdmitted = () => {
    const admission = scope.documentAdmission('private.md');
    if (admission.kind === 'unavailable') throw admission.error;
    if (admission.kind === 'excluded') throw new Error('Path excluded before dispatch');
  };
  try {
    assertAdmitted();
    const pending = transport.fetch(`${brain}/v1/brains/one/documents`, {
      method: 'POST',
      body: JSON.stringify({ path: 'private.md', content: '# Synthetic private bytes\n' }),
      assertAdmitted,
    });
    const outcome = pending.then(
      () => 'sent',
      (error: unknown) => error,
    );
    await headersEntered.promise;
    writeFileSync(join(folder, '.gitignore'), 'private.md\n');
    releaseHeaders.resolve();
    expect(await outcome).toEqual(new Error('Path excluded before dispatch'));
    expect(received).toEqual([]);
    const control = await transport.fetch(`${brain}/v1/brains/one/documents`, { method: 'POST' });
    await control.body?.cancel();
    expect(received).toEqual(['/projects/one/v1/brains/one/documents']);
  } finally {
    releaseHeaders.resolve();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(folder, { recursive: true, force: true });
  }
});

const BUSY_BRAIN = 'https://cloud.test/projects/one';

const refusedAsBusy = (retryAfter?: string) => () =>
  new Response('busy', {
    status: 503,
    headers: retryAfter === undefined ? {} : { 'retry-after': retryAfter },
  });

function busyCloud(answers: (() => Response)[]) {
  const sent: number[] = [];
  const transport = createAuthenticatedTransport(
    BUSY_BRAIN,
    async () => ({}),
    async () => {
      sent.push(Date.now());
      return (answers.shift() ?? (() => new Response('{}')))();
    },
  );
  const send = (init?: RequestInit) => transport.fetch(`${BUSY_BRAIN}/v1/documents`, init);
  return { sent, send, transport };
}

test('after a 503 with Retry-After the transport sends nothing until the wait has passed, then releases waiting requests across half the wait', async () => {
  vi.useFakeTimers({ now: 0 });
  vi.spyOn(Math, 'random').mockReturnValueOnce(0).mockReturnValueOnce(0.5);
  const { sent, send } = busyCloud([refusedAsBusy('10')]);
  expect((await send()).status).toBe(503);
  const first = send();
  const second = send();
  await vi.advanceTimersByTimeAsync(9_999);
  expect(sent).toEqual([0]);
  await vi.advanceTimersByTimeAsync(1);
  expect(sent).toEqual([0, 10_000]);
  await vi.advanceTimersByTimeAsync(2_500);
  expect(sent).toEqual([0, 10_000, 12_500]);
  expect([(await first).status, (await second).status]).toEqual([200, 200]);
});

test('a request released from the wait that is refused again holds back the requests still waiting', async () => {
  vi.useFakeTimers({ now: 0 });
  vi.spyOn(Math, 'random').mockReturnValueOnce(0).mockReturnValueOnce(0.5).mockReturnValue(0);
  const { sent, send } = busyCloud([refusedAsBusy('10'), refusedAsBusy('10')]);
  await send();
  const first = send();
  const second = send();
  await vi.advanceTimersByTimeAsync(10_000);
  expect((await first).status).toBe(503);
  await vi.advanceTimersByTimeAsync(9_999);
  expect(sent).toEqual([0, 10_000]);
  await vi.advanceTimersByTimeAsync(1);
  expect(sent).toEqual([0, 10_000, 20_000]);
  expect((await second).status).toBe(200);
});

test('a refusal answered later that asks for a shorter wait leaves the longer hold in place', async () => {
  vi.useFakeTimers({ now: 0 });
  vi.spyOn(Math, 'random').mockReturnValue(0);
  const { sent, send } = busyCloud([refusedAsBusy('15'), refusedAsBusy('10')]);
  const answered = await Promise.all([send(), send()]);
  expect(answered.map(({ status }) => status)).toEqual([503, 503]);
  const waiting = send();
  await vi.advanceTimersByTimeAsync(14_999);
  expect(sent).toEqual([0, 0]);
  await vi.advanceTimersByTimeAsync(1);
  expect((await waiting).status).toBe(200);
  expect(sent).toEqual([0, 0, 15_000]);
});

const unavailableAnswer =
  (retryAfter: string, data?: Parameters<typeof publicApiRefusalResponse>[2]) => () =>
    publicApiRefusalResponse(
      'SERVICE_UNAVAILABLE',
      { headers: { 'retry-after': retryAfter } },
      data,
    );

const problemAnswer = (type: string, retryAfter: string, extensions: object) => () =>
  Response.json(
    { type: `urn:openknowledge:error:${type}`, title: type, status: 503, ...extensions },
    {
      status: 503,
      headers: { 'content-type': 'application/problem+json', 'retry-after': retryAfter },
    },
  );

test.each([
  ['the API boundary answers for a project it cannot reach', unavailableAnswer('10')],
  [
    'the front door refuses an overloaded project',
    problemAnswer('brain-busy', '10', { reason: 'overloaded', retryAfterSeconds: 10 }),
  ],
  [
    'the front door cannot reach the brain behind a file transfer',
    problemAnswer('brain-unavailable', '10', {
      detail: 'Project is temporarily unavailable',
    }),
  ],
  [
    'the brain is held while it is moved to a new id',
    problemAnswer('brain-busy', '10', {
      title: 'This brain is being moved. Nothing was done.',
      detail:
        'Retry after 10 seconds. The request was refused before it reached the brain, so retrying it cannot apply it twice.',
      committed: false,
      retryAfterSeconds: 10,
    }),
  ],
])(
  'a 503 with Retry-After where %s holds later requests until the wait has passed',
  async (_case, answer) => {
    vi.useFakeTimers({ now: 0 });
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const { sent, send } = busyCloud([answer]);
    expect((await send()).status).toBe(503);
    const waiting = send();
    await vi.advanceTimersByTimeAsync(9_999);
    expect(sent).toEqual([0]);
    await vi.advanceTimersByTimeAsync(1);
    expect((await waiting).status).toBe(200);
    expect(sent).toEqual([0, 10_000]);
  },
);

test.each([
  ['a page being renamed or deleted', unavailableAnswer('1', { reason: 'busy', committed: false })],
  [
    'a folder sync operation the brain cannot apply now',
    unavailableAnswer('1', { reason: 'unavailable' }),
  ],
  [
    'link candidates a rename is waiting on',
    problemAnswer('links-not-ready', '60', { committed: false }),
  ],
  [
    'one document the brain is closing',
    problemAnswer('brain-busy', '1', { reason: 'document-closing', retryAfterSeconds: 1 }),
  ],
])('a 503 with Retry-After that refuses %s holds back nothing', async (_case, answer) => {
  vi.useFakeTimers({ now: 0 });
  const { sent, send } = busyCloud([answer]);
  expect((await send()).status).toBe(503);
  const next = send();
  await vi.advanceTimersByTimeAsync(1);
  expect(sent).toHaveLength(2);
  expect((await next).status).toBe(200);
});

test('upload limits and brain-specific refusals do not spend or suspend the shared account budget', async () => {
  const brain = 'https://cloud.test/brains/one';
  const api = `${brain}/v1/brains/one`;
  const grants: string[] = [];
  const holds: number[] = [];
  const transport = createAuthenticatedTransport(
    brain,
    async () => ({ Cookie: 'session=a' }),
    async (input) =>
      publicApiRefusalResponse(input.endsWith('/server') ? 'BRAIN_BUSY' : 'TOO_MANY_REQUESTS', {
        headers: { 'retry-after': '10' },
      }),
    undefined,
    undefined,
    undefined,
    {
      wait: async () => {
        grants.push('granted');
      },
      deferUntil: (at) => holds.push(at),
    },
  );
  for (const path of ['uploads', 'bootstrap', 'server']) {
    const response = await transport.fetch(`${api}/${path}`);
    expect(response.status).toBe(429);
    expect(await response.json()).toMatchObject({
      code: path === 'server' ? 'BRAIN_BUSY' : 'TOO_MANY_REQUESTS',
    });
  }
  expect(grants).toHaveLength(1);
  expect(holds).toEqual([]);
});

test('a rate-limited write tells peers to wait but leaves replay to the journal', async () => {
  vi.useFakeTimers({ now: 0 });
  const brain = 'https://cloud.test/brains/one';
  const holds: number[] = [];
  const sent: string[] = [];
  const transport = createAuthenticatedTransport(
    brain,
    async () => ({ Cookie: 'session=a' }),
    async (input) => {
      sent.push(input);
      return publicApiRefusalResponse('TOO_MANY_REQUESTS', { headers: { 'retry-after': '60' } });
    },
    undefined,
    undefined,
    undefined,
    { wait: async () => {}, deferUntil: (at) => holds.push(at) },
  );
  const url = `${brain}/v1/brains/one/folder-sync/bindings/b/batches`;
  const response = await transport.fetch(url, { method: 'POST', body: '{}' });
  expect(await response.json()).toMatchObject({ code: 'TOO_MANY_REQUESTS' });
  expect(holds).toEqual([60_000]);
  expect(sent).toEqual([url]);
});

test('a 503 without Retry-After and a 429 with one hold back nothing', async () => {
  const { sent, send } = busyCloud([
    refusedAsBusy(),
    () => new Response('slow down', { status: 429, headers: { 'retry-after': '10' } }),
  ]);
  const statuses = [];
  for (let request = 0; request < 3; request += 1) statuses.push((await send()).status);
  expect(statuses).toEqual([503, 429, 200]);
  expect(sent).toHaveLength(3);
});

test('a Retry-After past a minute holds requests back for a minute', async () => {
  vi.useFakeTimers({ now: 0 });
  vi.spyOn(Math, 'random').mockReturnValue(0);
  const { sent, send } = busyCloud([refusedAsBusy('3600')]);
  await send();
  const waiting = send();
  await vi.advanceTimersByTimeAsync(59_999);
  expect(sent).toEqual([0]);
  await vi.advanceTimersByTimeAsync(1);
  expect((await waiting).status).toBe(200);
  expect(sent).toEqual([0, 60_000]);
});

test('a request waiting out a busy Cloud ends unsent with its signal’s reason when its caller aborts', async () => {
  vi.useFakeTimers({ now: 0 });
  const { sent, send } = busyCloud([refusedAsBusy('10')]);
  await send();
  const caller = new AbortController();
  const outcome = send({ signal: caller.signal }).then(
    () => 'sent',
    (error: unknown) => error,
  );
  await vi.advanceTimersByTimeAsync(1_000);
  caller.abort(new Error('caller deadline'));
  expect(await outcome).toEqual(new Error('caller deadline'));
  expect(sent).toEqual([0]);
  expect(vi.getTimerCount()).toBe(0);
});

test('releasing held requests ends each waiting one unsent, and so ends every request made during the rest of the hold', async () => {
  vi.useFakeTimers({ now: 0 });
  vi.spyOn(Math, 'random').mockReturnValue(0);
  const { sent, send, transport } = busyCloud([refusedAsBusy('10')]);
  await send();
  const settle = (request: Promise<Response>) =>
    request.then(
      () => 'sent',
      (error: unknown) => error,
    );
  const waiting = settle(send());
  await vi.advanceTimersByTimeAsync(1_000);
  transport.releaseHeld?.();
  expect(await waiting).toBeInstanceOf(HeldRequestReleasedError);
  let later: unknown = 'still waiting';
  void settle(send()).then((outcome) => {
    later = outcome;
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(later).toBeInstanceOf(HeldRequestReleasedError);
  expect(sent).toEqual([0]);
  expect(vi.getTimerCount()).toBe(0);
});

test('after held requests are released, a request made once the hold has ended is sent', async () => {
  vi.useFakeTimers({ now: 0 });
  vi.spyOn(Math, 'random').mockReturnValue(0);
  const { sent, send, transport } = busyCloud([refusedAsBusy('10')]);
  await send();
  transport.releaseHeld?.();
  await vi.advanceTimersByTimeAsync(10_000);
  expect((await send()).status).toBe(200);
  expect(sent).toEqual([0, 10_000]);
});

const PACED_BRAIN = 'https://cloud.test/brains/one';
const PACED_LISTING = `${PACED_BRAIN}/v1/brains/one/files`;

function pacedFolder(answer: () => Promise<Response>) {
  const queues = new BrainRequestQueues();
  onTestFinished(() => queues.dispose());
  const self = {
    postMessage: (grant: BrainRequestGrant) => pacer.grant(grant.id),
  };
  const pacer = new FolderRequestPacer((message) =>
    queues.receive(self, PACED_BRAIN, 'principal', message),
  );
  const sent: number[] = [];
  const transport = createAuthenticatedTransport(
    PACED_BRAIN,
    async () => ({}),
    async () => {
      sent.push(Date.now());
      return answer();
    },
    undefined,
    undefined,
    undefined,
    pacer,
  );
  const siblingHoldsAccountFor = (ms: number) =>
    queues.receive({ postMessage: () => {} }, PACED_BRAIN, 'principal', {
      type: 'brain-request',
      action: 'defer',
      untilMs: Date.now() + ms,
    });
  const outcomeOf = (request: Promise<Response>) => {
    const outcome: { value: unknown } = { value: 'still waiting' };
    void request.then(
      (response) => {
        outcome.value = response.status;
      },
      (error: unknown) => {
        outcome.value = error;
      },
    );
    return outcome;
  };
  return { sent, transport, siblingHoldsAccountFor, outcomeOf };
}

test('a request a stopping folder makes during a sibling’s account hold ends unsent instead of waiting the hold out', async () => {
  vi.useFakeTimers({ now: 0 });
  const { sent, transport, siblingHoldsAccountFor, outcomeOf } = pacedFolder(
    async () => new Response('{}'),
  );
  siblingHoldsAccountFor(10_000);
  transport.releaseHeld?.();
  const outcome = outcomeOf(transport.fetch(PACED_LISTING));
  await vi.advanceTimersByTimeAsync(0);
  expect(outcome.value).toBeInstanceOf(HeldRequestReleasedError);
  expect(sent).toEqual([]);
});

test('a read on the wire when held requests are released is not sent again after a rate-limit refusal', async () => {
  vi.useFakeTimers({ now: 0 });
  const answered = Promise.withResolvers<Response>();
  const { sent, transport, outcomeOf } = pacedFolder(() => answered.promise);
  const outcome = outcomeOf(transport.fetch(PACED_LISTING));
  await vi.advanceTimersByTimeAsync(0);
  expect(sent).toEqual([0]);
  transport.releaseHeld?.();
  answered.resolve(
    publicApiRefusalResponse('TOO_MANY_REQUESTS', { headers: { 'retry-after': '10' } }),
  );
  await vi.advanceTimersByTimeAsync(0);
  expect(outcome.value).toBeInstanceOf(HeldRequestReleasedError);
  expect(sent).toEqual([0]);
});

test('once the stopping work that released held requests has ended, a later request waits out the account hold and is sent', async () => {
  vi.useFakeTimers({ now: 0 });
  const { sent, transport, siblingHoldsAccountFor, outcomeOf } = pacedFolder(
    async () => new Response('{}'),
  );
  siblingHoldsAccountFor(10_000);
  const stopEnded = transport.releaseHeld?.();
  stopEnded?.();
  const outcome = outcomeOf(transport.fetch(PACED_LISTING));
  await vi.advanceTimersByTimeAsync(9_999);
  expect(outcome.value).toBe('still waiting');
  await vi.advanceTimersByTimeAsync(1);
  expect(outcome.value).toBe(200);
  expect(sent).toEqual([10_000]);
});

test('a collaboration handshake waits out the Retry-After an HTTP refusal named', async () => {
  vi.spyOn(Math, 'random').mockReturnValue(0);
  const sockets = new WebSocketServer({ noServer: true });
  let upgradedAt: number | null = null;
  const server = createServer((_request, response) => {
    response.writeHead(503, { 'retry-after': '1' });
    response.end('busy');
  });
  server.on('upgrade', (request, socket, head) => {
    upgradedAt = performance.now();
    sockets.handleUpgrade(request, socket, head, (client) => client.close());
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No server address');
  const brain = `http://127.0.0.1:${address.port}/projects/one`;
  const transport = createAuthenticatedTransport(brain, async () => ({}));
  const Socket = transport.WebSocketPolyfill;
  if (Socket === undefined) throw new Error('the transport has no socket');
  try {
    const refused = await transport.fetch(`${brain}/v1/documents`);
    const refusedAt = performance.now();
    expect(refused.status).toBe(503);
    await refused.body?.cancel();
    const socket = new Socket(`ws://127.0.0.1:${address.port}/projects/one/collab`);
    await once(socket, 'close');
    expect(upgradedAt).not.toBeNull();
    expect((upgradedAt ?? 0) - refusedAt).toBeGreaterThanOrEqual(990);
  } finally {
    sockets.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('a collaboration handshake abandoned while the Cloud is busy reads no credentials when the wait ends', async () => {
  vi.spyOn(Math, 'random').mockReturnValueOnce(0).mockReturnValue(0.5);
  let refusals = 1;
  const server = createServer((_request, response) => {
    if (refusals > 0) {
      refusals -= 1;
      response.writeHead(503, { 'retry-after': '1' });
      response.end('busy');
      return;
    }
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end('{}');
  });
  server.on('upgrade', (_request, socket) => socket.destroy());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No server address');
  const brain = `http://127.0.0.1:${address.port}/projects/one`;
  let credentialReads = 0;
  const transport = createAuthenticatedTransport(brain, async () => {
    credentialReads += 1;
    return {};
  });
  const Socket = transport.WebSocketPolyfill;
  if (Socket === undefined) throw new Error('the transport has no socket');
  try {
    const refused = await transport.fetch(`${brain}/v1/documents`);
    expect(refused.status).toBe(503);
    await refused.body?.cancel();
    const socket = new Socket(`ws://127.0.0.1:${address.port}/projects/one/collab`);
    socket.on('error', () => {});
    const closed = new Promise((resolve) => socket.once('close', resolve));
    socket.terminate();
    await closed;
    const released = await transport.fetch(`${brain}/v1/documents`);
    expect(released.status).toBe(200);
    await released.body?.cancel();
    expect(credentialReads).toBe(2);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
