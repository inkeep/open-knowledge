import { randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CONNECTION_TYPE_HEADER } from '@inkeep/openknowledge-core/client-version';
import { CLOUD_REQUEST_HEADER } from '@inkeep/openknowledge-core/cloud-request-headers';
import { LOCAL_ENDPOINT_HOST } from '@inkeep/openknowledge-core/local-api';
import { classifyPublicApiError } from '@inkeep/openknowledge-core/public-api';
import { SLIDE_ASSET_LIMITS } from '@inkeep/openknowledge-core/slides-preview';
import { expect, onTestFinished, test, vi } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import { getLogger } from '../desktop-logger.ts';
import { createAccountRead } from '../endpoint-client/account-read.ts';
import {
  CLOUD_ORIGIN,
  SIGNED_IN,
  SIGNED_OUT,
  startAnsweringEndpoint,
} from '../endpoint-client/endpoint-client.test-helper.ts';
import { createMainEndpointClient } from '../endpoint-client/main-endpoint-client.ts';
import { PreviewManager, PreviewRuntimeStartError } from '../slides-preview/manager.ts';
import type { SlidevProcess } from '../slidev-server.ts';
import { localSlidesFixture as fixture, gatewayResponse } from './local-slides.test-helper.ts';
import { accountForSlideSource } from './local-slides.ts';

test('the unchanged source deadline admits a maximum-size snapshot over real HTTP', async () => {
  const f = fixture();
  const png = Buffer.alloc(SLIDE_ASSET_LIMITS.bytes);
  Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').copy(png);
  const base64 = png.toString('base64');
  const content = '---\nslides: true\n---\n# Maximum\n![One](one.png)\n![Two](two.png)\n';
  Object.assign(f.snapshot.source, {
    content: content + 'x'.repeat(1_000_000 - content.length),
    assets: ['one', 'two'].map((name) => ({
      path: `/assets/${name}.png`,
      references: [`${name}.png`],
      mediaType: 'image/png',
      base64,
    })),
  });
  const body = JSON.stringify(f.snapshot);
  const server = createServer((_request, response) => {
    response.writeHead(200, {
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(body),
    });
    response.end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing source address');
  f.fetcher.mockImplementation((_url, init) =>
    fetch(`http://127.0.0.1:${address.port}/source`, init),
  );
  try {
    expect(Buffer.byteLength(body)).toBeGreaterThan(27_000_000);
    expect(
      await f.service.request(
        f.spec,
        { operation: 'open', documentId: 'deck', viewerId: 'a'.repeat(48) },
        'renderer:1',
      ),
    ).toMatchObject({ ok: true, kind: 'session' });
    const signal = f.fetcher.mock.calls[0]?.[1]?.signal;
    expect(signal?.aborted).toBe(false);
  } finally {
    await f.service.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('pending compiler cleanup does not become a terminal content rejection', async () => {
  const f = fixture();
  const rejected = vi.spyOn(PreviewManager.prototype, 'reject');
  let alive = true;
  f.start.mockImplementation(async () => {
    throw new PreviewRuntimeStartError(
      {
        isAlive: () => alive,
        stop: async () => {
          alive = false;
        },
      },
      new Error('compiler failed'),
    );
  });
  const open = () =>
    f.service.request(
      f.spec,
      {
        operation: 'open',
        documentId: 'deck',
        viewerId: 'b'.repeat(48),
      },
      'renderer:1',
    );
  try {
    expect(await open()).toMatchObject({
      ok: false,
      diagnostic: { code: 'runtime' },
      retryable: true,
    });
    f.snapshot.source.seq++;
    expect(await open()).toMatchObject({
      ok: false,
      diagnostic: { code: 'runtime' },
      retryable: true,
    });
    expect(rejected).not.toHaveBeenCalled();
  } finally {
    await f.service.close();
    rejected.mockRestore();
  }
});

test.each(['ENOSPC', 'EMFILE', 'EBUSY'])(
  'a local %s while starting the compiler is retryable for every layer and logs its errno',
  async (errno) => {
    const f = fixture();
    const logged = vi.spyOn(getLogger('cloud-local-slides'), 'warn');
    f.start.mockRejectedValueOnce(Object.assign(new Error('local failure'), { code: errno }));
    try {
      expect(
        await f.service.request(
          f.spec,
          { operation: 'open', documentId: 'deck', viewerId: '9'.repeat(48) },
          'renderer:1',
        ),
      ).toEqual({ ok: false, diagnostic: { code: 'runtime' }, retryable: true });
      expect(logged.mock.calls.map(([fields]) => fields)).toContainEqual(
        expect.objectContaining({ code: errno }),
      );
    } finally {
      await f.service.close();
      logged.mockRestore();
    }
  },
);

test('a preview gateway port race is a retryable local failure that logs its errno', async () => {
  const f = fixture();
  const logged = vi.spyOn(getLogger('cloud-local-slides'), 'warn');
  const listen = Server.prototype.listen;
  let raced = false;
  const race = vi.spyOn(Server.prototype, 'listen').mockImplementation(function (
    this: Server,
    ...args: unknown[]
  ) {
    if (raced || args[0] === 0) return Reflect.apply(listen, this, args);
    raced = true;
    queueMicrotask(() =>
      this.emit('error', Object.assign(new Error('listen EADDRINUSE'), { code: 'EADDRINUSE' })),
    );
    return this;
  });
  const open = () =>
    f.service.request(
      f.spec,
      { operation: 'open', documentId: 'deck', viewerId: 'd'.repeat(48) },
      'renderer:1',
    );
  try {
    expect(await open()).toEqual({ ok: false, diagnostic: { code: 'runtime' }, retryable: true });
    expect(logged.mock.calls.map(([fields]) => fields)).toContainEqual(
      expect.objectContaining({ code: 'EADDRINUSE' }),
    );
    expect(await open()).toMatchObject({ ok: true, kind: 'session' });
  } finally {
    race.mockRestore();
    await f.service.close();
    logged.mockRestore();
  }
});

test('a failed deck cleanup is retried by the runtime without another preview request', async () => {
  const f = fixture();
  let alive = true;
  const exits: ((code: number | null) => void)[] = [];
  const kill = vi
    .fn<SlidevProcess['signal']>()
    .mockRejectedValueOnce(new Error('compiler did not accept the signal'))
    .mockImplementation(async () => {
      alive = false;
      for (const exit of exits) exit(0);
    });
  f.start.mockImplementation(async () => ({
    port: 12345,
    process: {
      pid: undefined,
      onDeckCheck: () => () => undefined,
      isAlive: () => alive,
      onExit: (callback) => {
        exits.push(callback);
      },
      signal: kill,
    },
  }));
  const id = '2'.repeat(48);
  try {
    expect(
      await f.service.request(
        f.spec,
        { operation: 'open', documentId: 'deck', viewerId: id },
        'renderer:1',
      ),
    ).toMatchObject({ ok: true, kind: 'session' });
    await f.service.request(f.spec, { operation: 'release', leaseId: id }, 'renderer:1');
    expect(kill).toHaveBeenCalledTimes(1);
    expect(alive).toBe(true);
    await expect.poll(() => alive, { timeout: 5_000 }).toBe(false);
    expect(kill).toHaveBeenCalledTimes(2);
  } finally {
    await f.service.close();
  }
});

test('a text-only revision reuses the image bytes the native process already holds', async () => {
  const f = fixture();
  let clock = Date.now();
  const now = vi.spyOn(Date, 'now').mockImplementation(() => clock);
  const published = vi.spyOn(PreviewManager.prototype, 'publish');
  const base64 = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').toString('base64');
  const assetTag = 'a'.repeat(64);
  const image = {
    path: '/assets/image.png',
    references: ['image.png'],
    mediaType: 'image/png',
    base64,
  };
  const content = '---\nslides: true\n---\n# Images\n![Image](image.png)\n';
  f.fetcher.mockImplementation(async (_url, init) => {
    const known = new Headers(init?.headers).get('openknowledge-slide-assets');
    return Response.json({
      subject: 'alice',
      assetTag,
      ...(known === assetTag ? { assetsReused: true } : {}),
      source: {
        ...f.snapshot.source,
        seq: f.fetcher.mock.calls.length,
        content: `${content}${'More text\n'.repeat(f.fetcher.mock.calls.length)}`,
        assets: known === assetTag ? [] : [image],
      },
    });
  });
  const id = '3'.repeat(48);
  try {
    expect(
      await f.service.request(
        f.spec,
        { operation: 'open', documentId: 'deck', viewerId: id },
        'renderer:1',
      ),
    ).toMatchObject({ ok: true, kind: 'session' });
    clock += 1_001;
    expect(
      await f.service.request(f.spec, { operation: 'state', leaseId: id }, 'renderer:1'),
    ).toMatchObject({ ok: true, kind: 'state', state: { status: 'ready' } });
    expect(f.fetcher).toHaveBeenCalledTimes(2);
    expect(
      new Headers(f.fetcher.mock.calls[1]?.[1]?.headers).get('openknowledge-slide-assets'),
    ).toBe(assetTag);
    expect(published.mock.calls.at(-1)?.[0]).toMatchObject({ seq: 2, assets: [image] });
  } finally {
    await f.service.close();
    now.mockRestore();
    published.mockRestore();
  }
});

test.each([
  ['a tag the client never sent', { first: true, tag: 'b', assets: false }],
  ['bytes beside the reuse claim', { first: true, tag: 'a', assets: true }],
  ['no asset set held by the client', { first: false, tag: 'a', assets: false }],
])(
  'a source read that claims asset reuse with %s keeps the last snapshot as stale',
  async (_name, reply) => {
    const f = fixture();
    let clock = Date.now();
    const now = vi.spyOn(Date, 'now').mockImplementation(() => clock);
    const published = vi.spyOn(PreviewManager.prototype, 'publish');
    const logged = vi.spyOn(getLogger('cloud-local-slides'), 'warn');
    const image = {
      path: '/assets/image.png',
      references: ['image.png'],
      mediaType: 'image/png',
      base64: Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex').toString('base64'),
    };
    const source = {
      ...f.snapshot.source,
      content: '---\nslides: true\n---\n# Images\n![Image](image.png)\n',
    };
    f.fetcher.mockImplementationOnce(async () =>
      Response.json({
        subject: 'alice',
        ...(reply.first ? { assetTag: 'a'.repeat(64) } : {}),
        source: { ...source, assets: [image] },
      }),
    );
    f.fetcher.mockImplementation(async () =>
      Response.json({
        subject: 'alice',
        assetTag: reply.tag.repeat(64),
        assetsReused: true,
        source: { ...source, seq: 1, assets: reply.assets ? [image] : [] },
      }),
    );
    const id = '3'.repeat(48);
    try {
      expect(
        await f.service.request(
          f.spec,
          { operation: 'open', documentId: 'deck', viewerId: id },
          'renderer:1',
        ),
      ).toMatchObject({ ok: true, kind: 'session' });
      clock += 1_001;
      expect(
        await f.service.request(f.spec, { operation: 'state', leaseId: id }, 'renderer:1'),
      ).toMatchObject({
        ok: true,
        kind: 'state',
        state: { status: 'ready', requested: { seq: 0 }, stale: true },
      });
      expect(f.fetcher).toHaveBeenCalledTimes(2);
      expect(published.mock.calls.map(([source]) => (source as { seq: number }).seq)).toEqual([0]);
      expect(logged.mock.calls.at(-1)?.[0]).toMatchObject({
        event: 'cloud.slides.snapshot.stale',
        err: { retryable: true, diagnostic: { code: 'runtime' } },
      });
    } finally {
      await f.service.close();
      now.mockRestore();
      published.mockRestore();
      logged.mockRestore();
    }
  },
);

test('source reads per deck stay bounded whatever the viewer count or retry rate', async () => {
  const f = fixture();
  const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
  const reads: number[] = [];
  f.fetcher.mockImplementation(async () => {
    reads.push(performance.now());
    return Response.json(f.snapshot);
  });
  const open = (documentId: string, viewer: string) =>
    f.service.request(
      f.spec,
      { operation: 'open', documentId, viewerId: viewer.repeat(48) },
      'renderer:1',
    );
  try {
    for (const viewer of ['4', '5', '6', '4', '5', '6'])
      expect(await open('deck', viewer)).toMatchObject({ ok: true, kind: 'session' });
    expect(reads).toHaveLength(1);
    reads.length = 0;
    f.fetcher.mockImplementation(async () => {
      reads.push(performance.now());
      return new Response('{}', { status: 503 });
    });
    for (let attempt = 0; attempt < 3; attempt++)
      expect(await open('other', '7')).toMatchObject({ ok: false, retryable: true });
    expect(reads).toHaveLength(3);
    expect((reads[1] ?? 0) - (reads[0] ?? 0)).toBeGreaterThanOrEqual(990);
    expect((reads[2] ?? 0) - (reads[1] ?? 0)).toBeGreaterThanOrEqual(990);
  } finally {
    await f.service.close();
    now.mockRestore();
  }
});

test('viewer quota admits an existing heartbeat but not a thirty-third live viewer', async () => {
  const f = fixture();
  const id = (index: number) => index.toString(16).padStart(48, '0');
  const open = (index: number) =>
    f.service.request(
      f.spec,
      { operation: 'open', documentId: 'deck', viewerId: id(index) },
      'renderer:1',
    );
  try {
    for (let index = 1; index <= 32; index++) expect(await open(index)).toMatchObject({ ok: true });
    expect(await open(33)).toMatchObject({
      ok: false,
      diagnostic: { code: 'capacity' },
      retryable: true,
    });
    expect(await open(1)).toMatchObject({ ok: true, kind: 'session', session: { leaseId: id(1) } });
  } finally {
    await f.service.close();
  }
});

test('pending new viewers and live viewers share the same quota', async () => {
  const f = fixture();
  const id = (index: number) => index.toString(16).padStart(48, '0');
  const open = (index: number, name: string) =>
    f.service.request(
      f.spec,
      { operation: 'open', documentId: name, viewerId: id(index) },
      'renderer:1',
    );
  const { promise: held, resolve: finish } = Promise.withResolvers<void>();
  const pending: Promise<unknown>[] = [];
  let refusal: unknown;
  try {
    for (let index = 1; index <= 16; index++)
      expect(await open(index, 'deck')).toMatchObject({ ok: true });
    f.snapshot.source.docId = randomUUID();
    f.snapshot.source.name = 'other';
    f.fetcher.mockImplementation(async () => {
      await held;
      return Response.json(f.snapshot);
    });
    for (let index = 17; index <= 32; index++) pending.push(open(index, 'other'));
    pending.push(
      open(33, 'other').then((value) => {
        refusal = value;
      }),
    );
    await vi.waitFor(() =>
      expect(refusal).toMatchObject({
        ok: false,
        diagnostic: { code: 'capacity' },
        retryable: true,
      }),
    );
  } finally {
    finish();
    await Promise.allSettled(pending);
    await f.service.close();
  }
});

test('preview capacity names the resource limit and becomes available after another deck closes', async () => {
  const f = fixture();
  const rejected = vi.spyOn(PreviewManager.prototype, 'reject');
  const open = (name: string, id: string) =>
    f.service.request(f.spec, { operation: 'open', documentId: name, viewerId: id }, 'renderer:1');
  try {
    expect(await open('first', '1'.repeat(48))).toMatchObject({ ok: true, kind: 'session' });
    f.snapshot.source.docId = randomUUID();
    f.snapshot.source.name = 'second';
    expect(await open('second', '2'.repeat(48))).toMatchObject({ ok: true, kind: 'session' });
    f.snapshot.source.docId = randomUUID();
    f.snapshot.source.name = 'third';
    expect(await open('third', '3'.repeat(48))).toMatchObject({
      ok: false,
      diagnostic: { code: 'capacity' },
      retryable: true,
    });
    expect(rejected).not.toHaveBeenCalled();
    await f.service.request(
      f.spec,
      { operation: 'release', leaseId: '1'.repeat(48) },
      'renderer:1',
    );
    expect(await open('third', '3'.repeat(48))).toMatchObject({ ok: true, kind: 'session' });
  } finally {
    await f.service.close();
    rejected.mockRestore();
  }
});

test.each(['unchanged', 'edited', 'revoked', 'different subject'])(
  'a slow compiler start checks the source again before handing out a lease (%s)',
  async (outcome) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const f = fixture();
    onTestFinished(() => f.service.close());
    const start = f.start.getMockImplementation();
    if (!start) throw new Error('Missing compiler fixture');
    const id = '6'.repeat(48);
    let compiler: SlidevProcess | undefined;
    f.fetcher.mockResolvedValueOnce(Response.json(f.snapshot, { headers: { etag: '"initial"' } }));
    f.start.mockImplementationOnce(async (...args) => {
      const result = await start(...args);
      compiler = result.process;
      vi.setSystemTime(Date.now() + 31_000);
      if (outcome === 'revoked')
        f.fetcher.mockResolvedValueOnce(new Response(null, { status: 403 }));
      if (outcome === 'different subject') f.snapshot.subject = 'bob';
      if (outcome === 'unchanged')
        f.fetcher.mockImplementationOnce(async () => {
          vi.setSystemTime(Date.now() + 1_000);
          return new Response(null, { status: 304 });
        });
      if (outcome === 'edited') {
        f.snapshot.source.seq++;
        f.snapshot.source.content += '\n# Edited\n';
      }
      return result;
    });
    const opened = await f.service.request(
      f.spec,
      { operation: 'open', documentId: 'deck', viewerId: id },
      'renderer:1',
    );
    expect.soft(f.fetcher).toHaveBeenCalledTimes(2);
    if (outcome === 'revoked' || outcome === 'different subject') {
      expect(opened).toMatchObject({ ok: false, diagnostic: { code: 'access' }, retryable: false });
      expect(compiler?.isAlive()).toBe(false);
      return;
    }
    expect(opened).toMatchObject({
      ok: true,
      kind: 'session',
      session: { expiresAt: Date.now() + 30_000 },
    });
    expect(
      await f.service.request(f.spec, { operation: 'state', leaseId: id }, 'renderer:1'),
    ).toMatchObject({
      ok: true,
      kind: 'state',
      state: { status: 'ready', requested: { seq: f.snapshot.source.seq }, stale: false },
    });
    expect(compiler?.isAlive()).toBe(true);
  },
);

test.each(['revoke', 'rotate'] as const)(
  'an account %s during compiler startup releases the issued lease',
  async (change) => {
    const f = fixture();
    const start = f.start.getMockImplementation();
    const { promise: entered, resolve: enter } = Promise.withResolvers<void>();
    const { promise: held, resolve: finish } = Promise.withResolvers<void>();
    let process: SlidevProcess | undefined;
    f.start.mockImplementationOnce(async () => {
      enter();
      await held;
      if (!start) throw new Error('Missing compiler fixture');
      const result = await start();
      process = result.process;
      return result;
    });
    const command = { operation: 'open' as const, documentId: 'deck', viewerId: '6'.repeat(48) };
    let pending: Promise<unknown> | undefined;
    try {
      pending = f.service.request(f.spec, command, 'renderer:1');
      await entered;
      f[change]();
      finish();
      expect(await pending).toMatchObject({
        ok: false,
        diagnostic: { code: change === 'revoke' ? 'access' : 'runtime' },
        retryable: change === 'rotate',
      });
      expect(process?.isAlive()).toBe(false);
      expect(
        await f.service.request(
          f.spec,
          { operation: 'state', leaseId: command.viewerId },
          'renderer:1',
        ),
      ).toMatchObject({ ok: false });
      if (change === 'rotate')
        expect(await f.service.request(f.spec, command, 'renderer:1')).toMatchObject({
          ok: true,
          kind: 'session',
        });
    } finally {
      finish();
      await pending;
      await f.service.close();
    }
  },
);

test('the composed preview service reclaims its configured cache and retries invalid-root initialization', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'ok-slides-service-cache-'));
  const target = join(directory, 'target');
  const root = join(directory, 'cache');
  await mkdir(target);
  await symlink(target, root, 'junction');
  const f = fixture({ workspaceRoot: () => root });
  try {
    await expect(f.service.initializeWorkspace()).rejects.toThrow(
      'Invalid private slides workspace',
    );
    await rm(root);
    await mkdir(join(root, 'ok-cloud-slidev-stale'), { recursive: true });
    await f.service.initializeWorkspace();
    await expect(lstat(join(root, 'ok-cloud-slidev-stale'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect(
      await f.service.request(
        f.spec,
        { operation: 'open', documentId: 'deck', viewerId: '8'.repeat(48) },
        'renderer:1',
      ),
    ).toMatchObject({ ok: true, kind: 'session' });
  } finally {
    await f.service.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test('an account change during the source body read discards the answer before compiler startup', async () => {
  const f = fixture();
  const body = new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        f.rotate();
        controller.enqueue(new TextEncoder().encode(JSON.stringify(f.snapshot)));
        controller.close();
      },
    },
    { highWaterMark: 0 },
  );
  f.fetcher.mockResolvedValueOnce(new Response(body));
  const command = { operation: 'open', documentId: 'deck', viewerId: 'e'.repeat(48) };
  try {
    expect(await f.service.request(f.spec, command, 'renderer:1')).toMatchObject({
      ok: false,
      diagnostic: { code: 'runtime' },
      retryable: true,
    });
    expect(f.start.mock.calls.length).toBe(0);
    expect(await f.service.request(f.spec, command, 'renderer:1')).toMatchObject({
      ok: true,
      kind: 'session',
    });
    expect(f.start).toHaveBeenCalledOnce();
  } finally {
    await f.service.close();
  }
});

test('an unknown account admits no source and a retry recovers after the endpoint can answer', async () => {
  const answering = await startAnsweringEndpoint(async () => 'cloud_unreachable');
  const current = () => answering.endpoint.value;
  const account = createAccountRead({
    endpoint: { current, subscribe: () => () => {} },
    client: createMainEndpointClient(current),
  });
  onTestFinished(() => account.dispose());
  const f = fixture({ account: (url) => accountForSlideSource(account, url) });
  onTestFinished(() => f.service.close());
  const spec = {
    ...f.spec,
    origin: CLOUD_ORIGIN,
    projectUrl: `${CLOUD_ORIGIN}/projects/${f.spec.projectId}`,
  };
  const command = { operation: 'open', documentId: 'deck', viewerId: 'a'.repeat(48) };
  const open = () => f.service.request(spec, command, 'renderer:1');
  await expect.poll(answering.accountReads).toBe(1);
  const refusal = await createMainEndpointClient(current)
    .account.get()
    .then(
      () => undefined,
      (error: unknown) => classifyPublicApiError(error),
    );
  expect(refusal).toMatchObject({ kind: 'unavailable', status: 503 });
  expect(await open()).toMatchObject({
    ok: false,
    diagnostic: { code: 'runtime' },
    retryable: true,
  });
  expect(f.fetcher.mock.calls.length).toBe(0);
  answering.answer(async () => SIGNED_IN);
  await expect.poll(open).toMatchObject({ ok: true, kind: 'session' });
  answering.answer(async () => SIGNED_OUT);
  account.readAgain();
  await expect.poll(account.current).toEqual({ status: 'signed-out' });
  expect(await open()).toMatchObject({
    ok: false,
    diagnostic: { code: 'access' },
    retryable: false,
  });
});

test('another account signing in during a read discards the old answer and retries for the current account, not an access refusal', async () => {
  const f = fixture();
  const logged = vi.spyOn(getLogger('cloud-local-slides'), 'warn');
  f.fetcher.mockImplementationOnce(async () => {
    f.rotate();
    return Response.json(f.snapshot);
  });
  const command = { operation: 'open' as const, documentId: 'deck', viewerId: 'e'.repeat(48) };
  try {
    expect(await f.service.request(f.spec, command, 'renderer:1')).toMatchObject({
      ok: false,
      diagnostic: { code: 'runtime' },
      retryable: true,
    });
    expect(logged.mock.calls.map(([fields]) => fields)).toContainEqual(
      expect.objectContaining({ event: 'cloud.slides.request.failed', cause: 'account-changed' }),
    );
    expect(await f.service.request(f.spec, command, 'renderer:1')).toMatchObject({
      ok: true,
      kind: 'session',
    });
    expect(f.fetcher).toHaveBeenCalledTimes(2);
  } finally {
    await f.service.close();
    logged.mockRestore();
  }
});

test('the account signing out during a read is a terminal access refusal logged as no account', async () => {
  const f = fixture();
  const logged = vi.spyOn(getLogger('cloud-local-slides'), 'warn');
  f.fetcher.mockImplementationOnce(async () => {
    f.revoke();
    return Response.json(f.snapshot);
  });
  try {
    expect(
      await f.service.request(
        f.spec,
        { operation: 'open', documentId: 'deck', viewerId: 'd'.repeat(48) },
        'renderer:1',
      ),
    ).toMatchObject({ ok: false, diagnostic: { code: 'access' }, retryable: false });
    expect(logged.mock.calls.map(([fields]) => fields)).toContainEqual(
      expect.objectContaining({ event: 'cloud.slides.request.failed', cause: 'no-account' }),
    );
  } finally {
    await f.service.close();
    logged.mockRestore();
  }
});

test.each(['no account signed in to the brain server'] as const)(
  '%s is a terminal access refusal',
  async () => {
    const f = fixture();
    f.revoke();
    try {
      expect(
        await f.service.request(
          f.spec,
          { operation: 'open', documentId: 'deck', viewerId: 'f'.repeat(48) },
          'renderer:1',
        ),
      ).toMatchObject({ ok: false, diagnostic: { code: 'access' }, retryable: false });
      expect(f.fetcher).not.toHaveBeenCalled();
    } finally {
      await f.service.close();
    }
  },
);

const notFound = (data: object) =>
  JSON.stringify({ code: 'NOT_FOUND', message: 'Not found', data });
const BRAIN_NOT_FOUND = notFound({ resource: 'brain' });
const DOCUMENT_NOT_FOUND = notFound({
  resource: 'document',
  type: 'urn:openknowledge:error:document-not-found',
});
const LOCAL_ROUTE_NOT_FOUND = notFound({ type: 'urn:openknowledge:error:route-not-found' });

test.each([
  [401, '{}', 'access', false],
  [403, '{}', 'access', false],
  [404, BRAIN_NOT_FOUND, 'access', false],
  [404, DOCUMENT_NOT_FOUND, 'runtime', false],
  [404, LOCAL_ROUTE_NOT_FOUND, 'runtime', false],
  [404, 'Not Found', 'runtime', false],
  [408, '{}', 'runtime', true],
  [429, '{}', 'runtime', true],
  [503, '{}', 'runtime', true],
] as const)(
  'source HTTP %s answering %s keeps its authorization/retry disposition',
  async (status, body, code, retryable) => {
    const f = fixture();
    f.fetcher.mockResolvedValue(new Response(body, { status }));
    try {
      expect(
        await f.service.request(
          f.spec,
          { operation: 'open', documentId: 'deck', viewerId: 'c'.repeat(48) },
          'renderer:1',
        ),
      ).toMatchObject({ ok: false, diagnostic: { code }, retryable });
      expect(f.start).not.toHaveBeenCalled();
    } finally {
      await f.service.close();
    }
  },
);

test('reads the source through the local endpoint with no credential, fences viewer ownership and refuses state after sign-out', async () => {
  const f = fixture();
  const id = 'a'.repeat(48);
  try {
    const opened = await f.service.request(
      f.spec,
      { operation: 'open', documentId: 'deck', viewerId: id },
      'renderer:1',
    );
    expect(opened).toMatchObject({ ok: true, kind: 'session' });
    if (!opened.ok || opened.kind !== 'session') throw new Error('Fixture did not open');
    expect(new URL(opened.session.previewUrl).hostname).toMatch(/\.preview\.localhost$/);
    const [url, init] = f.fetcher.mock.calls[0] ?? [];
    expect(String(url)).toBe(
      `https://${LOCAL_ENDPOINT_HOST}/v1/brains/${f.spec.projectId}/documents/deck/slide-source`,
    );
    const sent = new Headers(init?.headers);
    expect([sent.get('authorization'), sent.get('cookie')]).toEqual([null, null]);
    expect(sent.get(CONNECTION_TYPE_HEADER)).toBe('desktop');
    expect(sent.get(CLOUD_REQUEST_HEADER.expectedPrincipalId)).toBe('account-a');
    expect(init?.method).toBe('GET');
    expect(init?.body).toBeUndefined();
    f.fetcher.mockClear();
    expect(
      await f.service.request(f.spec, { operation: 'state', leaseId: id }, 'renderer:2'),
    ).toMatchObject({ ok: false });
    expect(f.fetcher).not.toHaveBeenCalled();
    f.revoke();
    expect(
      await f.service.request(f.spec, { operation: 'state', leaseId: id }, 'renderer:1'),
    ).toMatchObject({ ok: false, retryable: false });
    expect(
      await f.service.request(f.spec, { operation: 'release', leaseId: id }, 'renderer:1'),
    ).toEqual({ ok: true, kind: 'released' });
  } finally {
    await f.service.close();
  }
});

test.each(['network', 'server', 'body-reset', 'body-abort', 'json'] as const)(
  'a transient %s read preserves the preview only through its existing authorization window',
  async (kind) => {
    const f = fixture();
    let clock = Date.now();
    const now = vi.spyOn(Date, 'now').mockImplementation(() => clock);
    let outcome: 'ready' | 'failed' | 'revoked' = 'ready';
    const server = createServer((request, response) => {
      request.resume();
      if (outcome === 'failed' && kind === 'network') {
        request.socket.destroy();
        return;
      }
      if (outcome === 'failed' && kind === 'body-reset') {
        response.writeHead(200, { 'content-length': 100_000 });
        response.write('{"source":');
        response.socket?.end();
        return;
      }
      if (outcome === 'failed' && kind === 'body-abort') {
        response.writeHead(200);
        response.write('{"source":');
        return;
      }
      if (outcome === 'failed' && kind === 'json') {
        response.writeHead(200);
        response.end('{"source":');
        return;
      }
      if (outcome === 'revoked') {
        response.writeHead(404, { 'content-type': 'application/json' });
        response.end(BRAIN_NOT_FOUND);
        return;
      }
      response.writeHead(outcome === 'failed' ? 503 : 200, {
        'content-type': 'application/json',
      });
      response.end(JSON.stringify(f.snapshot));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing source port');
    f.fetcher.mockImplementation(async (_url, init) => {
      if (outcome !== 'failed' || kind !== 'body-abort')
        return fetch(`http://127.0.0.1:${address.port}/`, init);
      const abort = new AbortController();
      const response = await fetch(`http://127.0.0.1:${address.port}/`, {
        ...init,
        signal: AbortSignal.any([abort.signal, ...(init?.signal ? [init.signal] : [])]),
      });
      abort.abort(new DOMException('Source read deadline exceeded', 'TimeoutError'));
      return response;
    });
    const id = '7'.repeat(48);
    try {
      outcome = 'failed';
      expect(
        await f.service.request(
          f.spec,
          { operation: 'open', documentId: 'deck', viewerId: id },
          'renderer:1',
        ),
      ).toMatchObject({ ok: false, diagnostic: { code: 'runtime' }, retryable: true });
      clock += 1001;
      outcome = 'ready';
      const opened = await f.service.request(
        f.spec,
        { operation: 'open', documentId: 'deck', viewerId: id },
        'renderer:1',
      );
      if (!opened.ok || opened.kind !== 'session') throw new Error('Preview did not open');
      const deadline = opened.session.expiresAt;
      clock += 1001;
      outcome = 'failed';
      expect(
        await f.service.request(f.spec, { operation: 'state', leaseId: id }, 'renderer:1'),
      ).toMatchObject({ ok: true, kind: 'state', state: { status: 'ready', stale: true } });
      const renewed = await f.service.request(
        f.spec,
        { operation: 'renew', leaseId: id },
        'renderer:1',
      );
      expect(renewed).toMatchObject({
        ok: true,
        kind: 'session',
        session: { expiresAt: deadline },
      });
      expect(f.start).toHaveBeenCalledTimes(1);
      clock += 1001;
      outcome = 'revoked';
      expect(
        await f.service.request(f.spec, { operation: 'state', leaseId: id }, 'renderer:1'),
      ).toMatchObject({ ok: false, retryable: false, diagnostic: { code: 'access' } });
      clock += 1001;
      outcome = 'ready';
      await f.service.request(
        f.spec,
        { operation: 'open', documentId: 'deck', viewerId: id },
        'renderer:1',
      );
      clock += 30_001;
      outcome = 'failed';
      expect(
        await f.service.request(f.spec, { operation: 'state', leaseId: id }, 'renderer:1'),
      ).toMatchObject({ ok: false });
    } finally {
      await f.service.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      now.mockRestore();
    }
  },
);

test('an incompatible snapshot is terminal rather than serving stale source', async () => {
  const f = fixture();
  let clock = Date.now();
  const now = vi.spyOn(Date, 'now').mockImplementation(() => clock);
  const logged = vi.spyOn(getLogger('cloud-local-slides'), 'warn');
  const id = '4'.repeat(48);
  try {
    expect(
      await f.service.request(
        f.spec,
        { operation: 'open', documentId: 'deck', viewerId: id },
        'renderer:1',
      ),
    ).toMatchObject({ ok: true, kind: 'session' });
    clock += 1001;
    f.fetcher.mockImplementation(async () =>
      Response.json({ ...f.snapshot, source: { ...f.snapshot.source, content: null } }),
    );
    expect(
      await f.service.request(f.spec, { operation: 'state', leaseId: id }, 'renderer:1'),
    ).toEqual({ ok: false, diagnostic: { code: 'runtime' }, retryable: false });
    expect(logged.mock.calls.at(-1)?.[0]).toMatchObject({
      event: 'cloud.slides.request.failed',
      err: {
        message: 'Cloud slide source snapshot contract failed',
        retryable: false,
        cause: { name: 'ZodError' },
      },
    });
  } finally {
    await f.service.close();
    now.mockRestore();
    logged.mockRestore();
  }
});

test('a newer Worker snapshot opens after additive fields are stripped before local admission', async () => {
  const f = fixture();
  f.fetcher.mockImplementation(async () =>
    Response.json({
      ...f.snapshot,
      workerVersion: 2,
      source: { ...f.snapshot.source, version: 2 },
    }),
  );
  try {
    expect(
      await f.service.request(
        f.spec,
        { operation: 'open', documentId: 'deck', viewerId: '3'.repeat(48) },
        'renderer:1',
      ),
    ).toMatchObject({ ok: true, kind: 'session' });
  } finally {
    await f.service.close();
  }
});

test.each(['revoke', 'rotate'] as const)(
  'a cached snapshot never survives an account %s during a source outage',
  async (change) => {
    const f = fixture();
    let clock = Date.now();
    const now = vi.spyOn(Date, 'now').mockImplementation(() => clock);
    let available = true;
    const source = createServer((_request, response) => {
      response.writeHead(available ? 200 : 503, { 'content-type': 'application/json' });
      response.end(JSON.stringify(f.snapshot));
    });
    await new Promise<void>((resolve) => source.listen(0, '127.0.0.1', resolve));
    const port = source.address();
    if (!port || typeof port === 'string') throw new Error('Missing source fixture');
    f.fetcher.mockImplementation((_url, init) => fetch(`http://127.0.0.1:${port.port}/`, init));
    const id = '5'.repeat(48);
    try {
      const opened = await f.service.request(
        f.spec,
        { operation: 'open', documentId: 'deck', viewerId: id },
        'renderer:1',
      );
      if (!opened.ok || opened.kind !== 'session') throw new Error('Preview did not open');
      clock += 1001;
      available = false;
      f[change]();
      expect(
        await f.service.request(f.spec, { operation: 'state', leaseId: id }, 'renderer:1'),
      ).toMatchObject({
        ok: false,
        diagnostic: { code: change === 'revoke' ? 'access' : 'runtime' },
        retryable: change === 'rotate',
      });
      const url = new URL(opened.session.previewUrl);
      const status = await new Promise<number>((resolve, reject) => {
        const req = request(
          { hostname: '127.0.0.1', port: url.port, headers: { host: url.host } },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.on('error', reject);
        req.end();
      });
      expect(status).toBe(401);
    } finally {
      await f.service.close();
      source.closeAllConnections();
      await new Promise<void>((resolve) => source.close(() => resolve()));
      now.mockRestore();
    }
  },
);

test('a release while source loading is held cancels startup without creating a local compiler', async () => {
  const f = fixture();
  const { promise: entered, resolve: enter } = Promise.withResolvers<void>();
  const { promise: held, resolve: release } = Promise.withResolvers<void>();
  f.fetcher.mockImplementation(async () => {
    enter();
    await held;
    return Response.json(f.snapshot);
  });
  const id = 'b'.repeat(48);
  try {
    const pending = f.service.request(
      f.spec,
      { operation: 'open', documentId: 'deck', viewerId: id },
      'renderer:1',
    );
    await entered;
    expect(
      await f.service.request(f.spec, { operation: 'release', leaseId: id }, 'renderer:1'),
    ).toEqual({ ok: true, kind: 'released' });
    release();
    expect(await pending).toMatchObject({ ok: false });
    expect(f.start).not.toHaveBeenCalled();
  } finally {
    release();
    await f.service.close();
  }
});

test('credential loss closes the existing capability, socket and owned compiler before explicit release', async () => {
  const f = fixture();
  const upstream = createServer((_request, response) => response.end('compiler boundary fixture'));
  const websocket = new WebSocketServer({ server: upstream });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const address = upstream.address();
  if (!address || typeof address === 'string') throw new Error('Missing compiler fixture');
  let alive = true;
  const exits: ((code: number | null) => void)[] = [];
  const signal = vi.fn(async () => {
    alive = false;
    for (const exit of exits) exit(0);
  });
  f.start.mockImplementation(async () => ({
    port: address.port,
    process: {
      pid: undefined,
      onDeckCheck: () => () => undefined,
      isAlive: () => alive,
      onExit: (callback) => {
        exits.push(callback);
      },
      signal,
    },
  }));
  let socket: WebSocket | undefined;
  const id = 'c'.repeat(48);
  try {
    const opened = await f.service.request(
      f.spec,
      { operation: 'open', documentId: 'deck', viewerId: id },
      'renderer:1',
    );
    if (!opened.ok || opened.kind !== 'session') throw new Error('Preview did not open');
    const url = new URL(opened.session.previewUrl);
    const response = await gatewayResponse(url);
    expect(response.statusCode).toBe(200);
    expect(
      response.headers['content-security-policy']
        ?.split('; ')
        .filter((directive) => directive.startsWith('frame-ancestors')),
    ).toEqual(['frame-ancestors ok-app://localhost']);
    socket = new WebSocket(`ws://127.0.0.1:${url.port}/`, 'vite-hmr', {
      headers: { host: url.host, origin: url.origin },
    });
    await new Promise<void>((resolve, reject) => {
      socket?.once('open', resolve);
      socket?.once('error', reject);
    });
    f.fetcher.mockClear();
    expect(
      await f.service.request(f.spec, { operation: 'renew', leaseId: id }, 'renderer:1'),
    ).toMatchObject({ ok: true });
    expect(
      await f.service.request(f.spec, { operation: 'state', leaseId: id }, 'renderer:1'),
    ).toMatchObject({ ok: true });
    expect(f.fetcher).not.toHaveBeenCalled();
    const closed = new Promise<void>((resolve) => socket?.once('close', () => resolve()));
    f.revoke();
    expect(
      await f.service.request(f.spec, { operation: 'state', leaseId: id }, 'renderer:1'),
    ).toMatchObject({ ok: false });
    await closed;
    expect((await gatewayResponse(url)).statusCode).toBe(401);
    expect(alive).toBe(false);
    expect(signal).toHaveBeenCalledTimes(1);
  } finally {
    socket?.terminate();
    await f.service.close();
    for (const client of websocket.clients) client.terminate();
    websocket.close();
    upstream.closeAllConnections();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
  }
});
