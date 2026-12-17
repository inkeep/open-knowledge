import { CLOUD_REQUEST_HEADER } from '@inkeep/openknowledge-core/cloud-request-headers';
import { CLOUD_STARTUP_GLOBAL } from '@inkeep/openknowledge-core/launcher-shell';
import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { broadcastAccountSignOut } from './account-sign-out';
import { switchBrainScope } from './brain-scope';
import {
  earlyCollaborationSocket,
  installCloudStartup,
  resetCloudStartupForTests,
  startEarlyCollaboration,
} from './cloud-startup';
import {
  beginPageAccountSignOut,
  bindPageAccount,
  endPageAccountSession,
  resetPageAccountForTests,
} from './page-account';

const ORIGIN = 'https://app.example.test';
const BRAIN = 'brn_0123456789abcdef';
const COLLAB = `wss://app.example.test/brains/${BRAIN}/collab`;
const LOOKUP = '/v1/workspaces/acme/brains/notes';
const FILES = `/brains/${BRAIN}/v1/brains/${BRAIN}/files?recursive=true&limit=5000`;

class FakeSocket extends EventTarget {
  readyState = 0;
  binaryType = 'blob';
  closed = false;
  constructor(readonly url: string) {
    super();
    sockets.push(this);
  }
  close() {
    this.closed = true;
    this.readyState = 3;
  }
}

const sockets: FakeSocket[] = [];

function part(path: string, body: unknown, status = 200) {
  return {
    path,
    status,
    headers: [['content-type', 'application/json']],
    body: JSON.stringify(body),
  };
}

const ANSWER = [
  part('/v1/me', { id: 'usr_1' }),
  part(LOOKUP, { id: BRAIN, status: 'ready' }),
  part(`/brains/${BRAIN}/v1/brains/${BRAIN}/bootstrap`, { projectId: BRAIN }),
  {
    ...part(FILES, { items: [], nextCursor: null, folderRevision: null }),
    headers: [
      ['content-type', 'application/json'],
      ['etag', '"e2"'],
    ],
  },
];

function streamed() {
  const encoder = new TextEncoder();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start(started) {
      controller = started;
    },
  });
  return {
    response: new Response(body, { headers: { 'content-type': 'application/x-ndjson' } }),
    send: (...parts: unknown[]) =>
      controller.enqueue(
        encoder.encode(parts.map((value) => `${JSON.stringify(value)}\n`).join('')),
      ),
    end: () => controller.close(),
  };
}

const PAGE_TRACEPARENT = `00-${'1'.repeat(32)}-${'2'.repeat(16)}-01`;
const TRACEPARENT = /^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/;

function pageOpenedSocket(url: string) {
  const socket = new FakeSocket(url);
  const received: Event[] = [];
  const keep = (event: Event) => received.push(event);
  socket.addEventListener('message', keep);
  return {
    socket,
    traceparent: PAGE_TRACEPARENT,
    received,
    stop: () => socket.removeEventListener('message', keep),
  };
}

function startupPage(
  pathname = '/acme/notes/',
  kicked = true,
  respondedAt: () => number | undefined = () => undefined,
) {
  const answered = Promise.withResolvers<Response | null>();
  const network = vi.fn(async (input: RequestInfo | URL) =>
    Response.json({ network: String(input) }),
  );
  const page = {
    location: { pathname, origin: ORIGIN },
    fetch: network,
    WebSocket: FakeSocket,
    ...(kicked
      ? {
          [CLOUD_STARTUP_GLOBAL]: {
            path: '/acme/notes',
            get respondedAt() {
              return respondedAt();
            },
            answer: answered.promise,
            socket: pageOpenedSocket('wss://app.example.test/acme/notes/collab'),
          },
        }
      : {}),
  } as unknown as Window & typeof globalThis;
  installCloudStartup(page);
  const stream = streamed();
  return {
    page,
    network,
    answer: (parts: unknown[] = ANSWER) => {
      answered.resolve(stream.response);
      stream.send(...parts);
      stream.end();
    },
    open: () => {
      answered.resolve(stream.response);
      return stream;
    },
    fail: () => answered.resolve(null),
  };
}

const asAccount = (accountId: string) => ({
  headers: { [CLOUD_REQUEST_HEADER.expectedPrincipalId]: accountId },
});

afterEach(() => {
  resetCloudStartupForTests();
  sockets.length = 0;
});

describe('cloud startup answer', () => {
  it('answers the account read that is waiting for it, then leaves the next one to the network', async () => {
    const { page, network, answer } = startupPage();
    const first = page.fetch('/v1/me');
    answer();
    expect(await (await first).json()).toEqual({ id: 'usr_1' });
    expect(await (await page.fetch('/v1/me')).json()).toEqual({ network: '/v1/me' });
    expect(network).toHaveBeenCalledTimes(1);
  });

  it('answers the brain reads asked after it arrived with the page list the app asks for, ETag included', async () => {
    const { page, network, answer } = startupPage();
    answer();
    await page.fetch(LOOKUP);
    const config = await page.fetch(
      `/brains/${BRAIN}/v1/brains/${BRAIN}/bootstrap`,
      asAccount('usr_1'),
    );
    const listing = await page.fetch(
      `/brains/${BRAIN}/v1/brains/${BRAIN}/files?limit=5000&recursive=true`,
      asAccount('usr_1'),
    );
    expect(await config.json()).toEqual({ projectId: BRAIN });
    expect(listing.status).toBe(200);
    expect(listing.headers.get('etag')).toBe('"e2"');
    expect(await listing.json()).toEqual({ items: [], nextCursor: null, folderRevision: null });
    expect(network).not.toHaveBeenCalled();
  });

  it('answers a page list asked with the ETag of a saved listing from the prefetched page, whose ETag the app compares', async () => {
    const { page, network, answer } = startupPage();
    answer();
    await page.fetch(LOOKUP);
    const listing = await page.fetch(
      `/brains/${BRAIN}/v1/brains/${BRAIN}/files?recursive=true&limit=5000`,
      {
        headers: { [CLOUD_REQUEST_HEADER.expectedPrincipalId]: 'usr_1', 'if-none-match': '"e1"' },
      },
    );
    expect(listing.status).toBe(200);
    expect(listing.headers.get('etag')).toBe('"e2"');
    expect(network).not.toHaveBeenCalled();
  });

  it('sends a page list asking for another folder to the network', async () => {
    const { page, network, answer } = startupPage();
    answer();
    await page.fetch(LOOKUP);
    await page.fetch(
      `/brains/${BRAIN}/v1/brains/${BRAIN}/files?recursive=true&limit=5000&folderPath=docs`,
      asAccount('usr_1'),
    );
    expect(network).toHaveBeenCalledTimes(1);
  });

  it('answers the account while the brain parts are still on their way, and holds a brain read until its part arrives', async () => {
    const { page, network, open } = startupPage();
    const stream = open();
    stream.send(ANSWER[0]);
    expect(await (await page.fetch('/v1/me')).json()).toEqual({ id: 'usr_1' });
    stream.send(ANSWER[1]);
    await page.fetch(LOOKUP);
    const config = page.fetch(`/brains/${BRAIN}/v1/brains/${BRAIN}/bootstrap`, asAccount('usr_1'));
    stream.send(ANSWER[2]);
    expect(await (await config).json()).toEqual({ projectId: BRAIN });
    stream.end();
    expect(network).not.toHaveBeenCalled();
  });

  it('sends a brain read still waiting when the answer ends without its part to the network', async () => {
    const { page, network, open } = startupPage();
    const stream = open();
    stream.send(ANSWER[0], ANSWER[1]);
    await page.fetch(LOOKUP);
    let settled = false;
    const config = page
      .fetch(`/brains/${BRAIN}/v1/brains/${BRAIN}/bootstrap`, asAccount('usr_1'))
      .then(() => {
        settled = true;
      });
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(network).not.toHaveBeenCalled();
    stream.end();
    await config;
    expect(network).toHaveBeenCalledWith(
      `/brains/${BRAIN}/v1/brains/${BRAIN}/bootstrap`,
      asAccount('usr_1'),
    );
  });

  it('sends a second read of a part it already served to the network while the answer is still open', async () => {
    const { page, network, open } = startupPage();
    const stream = open();
    stream.send(ANSWER[0]);
    await page.fetch('/v1/me');
    expect(await (await page.fetch('/v1/me')).json()).toEqual({ network: '/v1/me' });
    expect(network).toHaveBeenCalledTimes(1);
    stream.end();
  });

  it('leaves a read made for another account to the network', async () => {
    const { page, network, answer } = startupPage();
    answer();
    await page.fetch(LOOKUP);
    await page.fetch(`/brains/${BRAIN}/v1/brains/${BRAIN}/bootstrap`, asAccount('usr_2'));
    expect(network).toHaveBeenCalledWith(
      `/brains/${BRAIN}/v1/brains/${BRAIN}/bootstrap`,
      asAccount('usr_2'),
    );
  });

  it('sends the waiting reads to the network when the startup answer fails', async () => {
    const { page, network, fail } = startupPage();
    const first = page.fetch('/v1/me');
    fail();
    expect(await (await first).json()).toEqual({ network: '/v1/me' });
    expect(network).toHaveBeenCalledTimes(1);
  });

  it('cancels a startup request still waiting for headers before falling back to the network', async () => {
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const network = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      if (input !== '/v1/workspaces/acme/brains/notes/startup')
        return Promise.resolve(Response.json({ fallback: true }));
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
      });
    });
    const page = {
      location: { pathname: '/acme/notes/~/settings', origin: ORIGIN },
      fetch: network,
      WebSocket: FakeSocket,
    } as unknown as Window & typeof globalThis;
    try {
      installCloudStartup(page);
      const waiting = page.fetch('/v1/me');
      deadline.abort();

      expect(await (await waiting).json()).toEqual({ fallback: true });
      expect(network.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    } finally {
      timeout.mockRestore();
      warn.mockRestore();
    }
  });

  it('reports how a startup answer that did not arrive ended', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { page, fail } = startupPage();
    const read = page.fetch('/v1/me');
    fail();
    await read;
    expect(warn).toHaveBeenCalledWith(
      JSON.stringify({ event: 'ok-cloud-startup-degraded', reason: 'unreachable', parts: 0 }),
    );
    warn.mockRestore();
  });

  it('reports an answer that ended without the brain lookup as incomplete', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { page, answer } = startupPage();
    answer([ANSWER[0]]);
    await page.fetch('/v1/me');
    await page.fetch(LOOKUP);
    expect(warn).toHaveBeenCalledWith(
      JSON.stringify({ event: 'ok-cloud-startup-degraded', reason: 'incomplete', parts: 1 }),
    );
    warn.mockRestore();
  });

  it('reports nothing for an answer that names a brain the caller cannot open', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { page, answer } = startupPage();
    answer([ANSWER[0], part(LOOKUP, {}, 404)]);
    await page.fetch(LOOKUP);
    await page.fetch('/v1/me');
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('serves nothing once its answers are old', async () => {
    const now = vi.spyOn(performance, 'now');
    const { page, network, answer } = startupPage();
    answer();
    await page.fetch(LOOKUP);
    now.mockReturnValue(performance.now() + 60_000);
    await page.fetch('/v1/me');
    expect(network).toHaveBeenCalledWith('/v1/me', undefined);
    now.mockRestore();
  });

  it.each([
    { at: 3_999, answered: { status: 503, retryAfter: '1', network: 0 } },
    { at: 4_000, answered: { status: 200, retryAfter: null, network: 1 } },
  ])(
    'serves a relayed refusal only until its wait ends, however late its line was read ($at ms)',
    async ({ at, answered }) => {
      let clock = 1_000;
      const now = vi.spyOn(performance, 'now').mockImplementation(() => clock);
      onTestFinished(() => now.mockRestore());
      const { page, network, answer } = startupPage('/acme/notes/', true, () => 1_000);
      const config = `/brains/${BRAIN}/v1/brains/${BRAIN}/bootstrap`;
      clock = 3_500;
      answer([
        ...ANSWER.filter((sent) => sent.path !== config),
        {
          ...part(config, { error: 'brain-setting-up' }, 503),
          headers: [
            ['content-type', 'application/json'],
            ['retry-after', '3'],
          ],
          usableForMs: 3_000,
        },
      ]);
      await page.fetch(LOOKUP);
      clock = at;
      const response = await page.fetch(config, asAccount('usr_1'));
      expect({
        status: response.status,
        retryAfter: response.headers.get('retry-after'),
        network: network.mock.calls.length,
      }).toEqual(answered);
    },
  );

  it.each([
    { at: 2_299, answered: { status: 429, network: 0 } },
    { at: 2_300, answered: { status: 200, network: 1 } },
  ])(
    "measures a relayed refusal's wait from when the startup answer arrived, not from when it was asked ($at ms)",
    async ({ at, answered }) => {
      let clock = 1_000;
      const now = vi.spyOn(performance, 'now').mockImplementation(() => clock);
      onTestFinished(() => now.mockRestore());
      const { page, network, answer } = startupPage('/acme/notes/', true, () => 1_300);
      const config = `/brains/${BRAIN}/v1/brains/${BRAIN}/bootstrap`;
      clock = 1_400;
      answer([
        ...ANSWER.filter((sent) => sent.path !== config),
        {
          ...part(config, { code: 'TOO_MANY_REQUESTS' }, 429),
          headers: [
            ['content-type', 'application/json'],
            ['retry-after', '1'],
          ],
          usableForMs: 1_000,
        },
      ]);
      await page.fetch(LOOKUP);
      clock = at;
      const response = await page.fetch(config, asAccount('usr_1'));
      expect({ status: response.status, network: network.mock.calls.length }).toEqual(answered);
    },
  );

  it('asks for the startup answer itself when the page did not, labelled as the browser app', async () => {
    const { network } = startupPage('/acme/notes/', false);
    expect(network).toHaveBeenCalledWith(
      '/v1/workspaces/acme/brains/notes/startup',
      expect.objectContaining({
        headers: { accept: 'application/json', 'openknowledge-connection-type': 'browser' },
      }),
    );
  });
});

describe('collaboration socket on a brain switch', () => {
  function setupBrainSwitch() {
    const brainId = parseCloudBrainId(BRAIN);
    const server = parseCloudServer(ORIGIN);
    if (!brainId || !server) throw new Error('Invalid test brain');
    vi.stubGlobal('WebSocket', FakeSocket);
    bindPageAccount('usr_1');
    onTestFinished(() => {
      vi.unstubAllGlobals();
      resetPageAccountForTests();
    });
    return {
      host: 'cloud' as const,
      brainId,
      account: { server, accountId: 'usr_1' },
      workspaceId: 'acme',
    };
  }

  it('ignores a late refusal from the previous page and hands off the new socket once', async () => {
    const brain = setupBrainSwitch();
    const { page, answer } = startupPage();
    startEarlyCollaboration(brain);
    expect(sockets).toHaveLength(1);
    switchBrainScope({ brainPath: '/acme/other' });
    expect(sockets[0].closed).toBe(true);
    startEarlyCollaboration(brain);
    answer([part('/v1/me', { id: 'usr_1' }), part(LOOKUP, {}, 404)]);
    await page.fetch('/v1/me');
    const adopting = earlyCollaborationSocket(COLLAB);
    if (!adopting) throw new Error('Missing switch socket');
    expect(new adopting.Socket(sockets[1].url)).toBe(sockets[1]);
    switchBrainScope({ brainPath: null });
    expect(sockets[1].closed).toBe(false);
    expect(earlyCollaborationSocket(COLLAB)).toBeUndefined();
  });

  it('prevents a previous visit from claiming the next socket for the same brain', () => {
    const brain = setupBrainSwitch();
    startEarlyCollaboration(brain);
    const previous = earlyCollaborationSocket(COLLAB);
    if (!previous) throw new Error('Missing first socket');
    switchBrainScope({ brainPath: null });
    expect(sockets[0].closed).toBe(true);
    startEarlyCollaboration(brain);
    const current = earlyCollaborationSocket(COLLAB);
    if (!current) throw new Error('Missing second socket');
    expect(new previous.Socket(sockets[0].url)).not.toBe(sockets[1]);
    expect(new current.Socket(sockets[1].url)).toBe(sockets[1]);
  });

  it('closes the unclaimed socket when another tab signs out before the editor mounts', async () => {
    startEarlyCollaboration(setupBrainSwitch());
    broadcastAccountSignOut();
    await expect.poll(() => sockets[0].closed).toBe(true);
    expect(earlyCollaborationSocket(COLLAB)).toBeUndefined();
  });

  it('closes the socket as soon as sign-out starts and only opens for the active account', () => {
    const brain = setupBrainSwitch();
    startEarlyCollaboration({ ...brain, account: { ...brain.account, accountId: 'usr_2' } });
    expect(sockets).toHaveLength(0);
    startEarlyCollaboration(brain);
    beginPageAccountSignOut();
    expect(sockets[0].closed).toBe(true);
    startEarlyCollaboration(brain);
    endPageAccountSession();
    startEarlyCollaboration(brain);
    expect(sockets).toHaveLength(1);
  });
});

describe('collaboration socket opened at page load', () => {
  it('is handed open to the session for its brain, with what arrived before', async () => {
    const { answer, page } = startupPage();
    const [socket] = sockets;
    expect(socket?.url).toBe('wss://app.example.test/acme/notes/collab');
    socket.readyState = 1;
    socket.dispatchEvent(new Event('open'));
    socket.dispatchEvent(new MessageEvent('message', { data: 'hello' }));
    answer();
    await page.fetch('/v1/me');
    const adopting = earlyCollaborationSocket(COLLAB);
    if (adopting === undefined) throw new Error('no early socket');
    expect(adopting.traceparent).toBe(PAGE_TRACEPARENT);
    const adopted = new adopting.Socket(
      `wss://app.example.test/brains/${BRAIN}/collab?traceparent=${PAGE_TRACEPARENT}`,
    );
    expect(adopted).toBe(socket);
    const seen: unknown[] = [];
    socket.addEventListener('open', () => seen.push('open'));
    socket.addEventListener('message', (event) => seen.push((event as MessageEvent).data));
    await Promise.resolve();
    expect(seen).toEqual(['open', 'hello']);
    expect(earlyCollaborationSocket(COLLAB)).toBeUndefined();
  });

  it('is closed when the page turns out to name no brain the caller can open', async () => {
    const { answer, page } = startupPage();
    answer([part('/v1/me', { id: 'usr_1' }), part(LOOKUP, {}, 404)]);
    await page.fetch('/v1/me');
    expect(sockets[0]?.closed).toBe(true);
    expect(earlyCollaborationSocket(COLLAB)).toBeUndefined();
  });

  it('is closed when a session starts before the answer names the brain, since nothing can adopt it', async () => {
    startupPage();
    expect(earlyCollaborationSocket(COLLAB)).toBeUndefined();
    expect(sockets[0]?.closed).toBe(true);
  });

  it('is closed, and no brain read waits, when the account read did not answer', async () => {
    const { page, network, open } = startupPage();
    const stream = open();
    stream.send(part('/v1/me', {}, 401), part(LOOKUP, { id: BRAIN, status: 'ready' }));
    await page.fetch('/v1/me');
    expect(sockets[0]?.closed).toBe(true);
    await page.fetch(`/brains/${BRAIN}/v1/brains/${BRAIN}/bootstrap`);
    expect(network).toHaveBeenCalledWith(
      `/brains/${BRAIN}/v1/brains/${BRAIN}/bootstrap`,
      undefined,
    );
    stream.end();
  });

  it('is left alone when the page hands over something that is not its socket', () => {
    const page = {
      location: { pathname: '/acme/notes/', origin: ORIGIN },
      fetch: vi.fn(async () => Response.json({})),
      WebSocket: FakeSocket,
      [CLOUD_STARTUP_GLOBAL]: {
        path: '/acme/notes',
        answer: Promise.resolve(null),
        socket: {
          socket: new EventTarget(),
          traceparent: PAGE_TRACEPARENT,
          received: [],
          stop() {},
        },
      },
    } as unknown as Window & typeof globalThis;
    expect(() => installCloudStartup(page)).not.toThrow();
    expect(earlyCollaborationSocket(COLLAB)).toBeUndefined();
  });

  it('is opened by the app, with its own trace, when the page did not open it', () => {
    startupPage('/acme/notes', false);
    const [opened] = sockets.map((socket) => new URL(socket.url));
    expect(`${opened?.origin}${opened?.pathname}`).toBe('wss://app.example.test/acme/notes/collab');
    expect(opened?.searchParams.get('traceparent')).toMatch(TRACEPARENT);
  });

  it('is not opened for a page inside the brain other than the editor', () => {
    startupPage('/acme/notes/~/settings', false);
    expect(sockets).toEqual([]);
  });
});
