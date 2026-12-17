import {
  createServer,
  type IncomingHttpHeaders,
  type Server,
  type ServerResponse,
} from 'node:http';
import { afterEach, expect, test, vi } from 'vitest';
import { isSandboxBlockedError } from '../../cloud-token-client.ts';
import { CONTROL_PROTOCOL_VERSION } from '../control/control.ts';
import {
  answerGatewayOwnerProof,
  GATEWAY_OWNER_PROOF_PATH,
  proveGatewayOwnerOverHttp,
} from './owner-proof.ts';

const servers: Server[] = [];
const PROTOCOL = { protocol: CONTROL_PROTOCOL_VERSION };
afterEach(async () => {
  vi.restoreAllMocks();
  for (const server of servers.splice(0))
    await new Promise((resolve) => server.close(() => resolve(undefined)));
});

function expectAnswer(answer: string | null): string {
  if (answer === null) throw new Error('the answerer refused a valid nonce');
  return answer;
}

interface Seen {
  readonly url: string;
  readonly headers: IncomingHttpHeaders;
}

async function gateway(
  owner: (port: number) => { token: string; pid: number; port: number; protocol: number },
  nonceFor: (requested: string) => string = (requested) => requested,
  answered: (answer: string) => string = (answer) => answer,
) {
  const seen: Seen[] = [];
  const server = createServer((request, response) => {
    seen.push({ url: request.url ?? '', headers: request.headers });
    const url = new URL(request.url ?? '', 'http://127.0.0.1');
    if (url.pathname !== GATEWAY_OWNER_PROOF_PATH) {
      response.writeHead(404).end();
      return;
    }
    const port = (server.address() as { port: number }).port;
    const nonce = nonceFor(url.searchParams.get('nonce') ?? '');
    const answer = answerGatewayOwnerProof(
      `${GATEWAY_OWNER_PROOF_PATH}?nonce=${nonce}`,
      owner(port),
    );
    if (answer === null) response.writeHead(400).end();
    else response.writeHead(200, { 'content-type': 'application/json' }).end(answered(answer));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  return { url: `http://127.0.0.1:${port}`, port, seen };
}

test('a gateway that holds the token proves it owns the listed process and port, and the token never leaves the client', async () => {
  const { url, port, seen } = await gateway((port) => ({
    token: 'gateway-secret',
    pid: 4242,
    port,
    ...PROTOCOL,
  }));
  expect(
    await proveGatewayOwnerOverHttp({ url, pid: 4242, port }, 'gateway-secret', PROTOCOL),
  ).toBe('owner');
  expect(seen).toHaveLength(1);
  expect(JSON.stringify(seen)).not.toContain('gateway-secret');
  expect(seen[0]?.headers.authorization).toBeUndefined();
});

test('a process without the token, answering for another process or port, or replaying an old answer, is not the owner', async () => {
  const impostor = await gateway((port) => ({
    token: 'other-secret',
    pid: 4242,
    port,
    ...PROTOCOL,
  }));
  expect(
    await proveGatewayOwnerOverHttp(
      { url: impostor.url, pid: 4242, port: impostor.port },
      'gateway-secret',
      PROTOCOL,
    ),
  ).toBe('not-owner');
  const other = await gateway((port) => ({
    token: 'gateway-secret',
    pid: 9999,
    port,
    ...PROTOCOL,
  }));
  expect(
    await proveGatewayOwnerOverHttp(
      { url: other.url, pid: 4242, port: other.port },
      'gateway-secret',
      PROTOCOL,
    ),
  ).toBe('not-owner');
  expect(
    await proveGatewayOwnerOverHttp(
      { url: other.url, pid: 9999, port: 1 },
      'gateway-secret',
      PROTOCOL,
    ),
  ).toBe('not-owner');
  const replay = await gateway(
    (port) => ({ token: 'gateway-secret', pid: 4242, port, ...PROTOCOL }),
    () => 'c'.repeat(64),
  );
  expect(
    await proveGatewayOwnerOverHttp(
      { url: replay.url, pid: 4242, port: replay.port },
      'gateway-secret',
      PROTOCOL,
    ),
  ).toBe('not-owner');
});

test('a gateway that proves it owns the listed process but names no control protocol, as an earlier build answers, or an earlier protocol, is older; a later protocol is the owner', async () => {
  const withoutProtocol = (answer: string) => {
    const { protocol: _named, ...earlier } = JSON.parse(answer) as Record<string, unknown>;
    return JSON.stringify(earlier);
  };
  const earlierBuild = await gateway(
    (port) => ({ token: 'gateway-secret', pid: 4242, port, ...PROTOCOL }),
    undefined,
    withoutProtocol,
  );
  expect(
    await proveGatewayOwnerOverHttp(
      { url: earlierBuild.url, pid: 4242, port: earlierBuild.port },
      'gateway-secret',
      PROTOCOL,
    ),
  ).toBe('older');
  const earlierProtocol = await gateway((port) => ({
    token: 'gateway-secret',
    pid: 4242,
    port,
    protocol: CONTROL_PROTOCOL_VERSION - 1,
  }));
  expect(
    await proveGatewayOwnerOverHttp(
      { url: earlierProtocol.url, pid: 4242, port: earlierProtocol.port },
      'gateway-secret',
      PROTOCOL,
    ),
  ).toBe('older');
  const laterProtocol = await gateway((port) => ({
    token: 'gateway-secret',
    pid: 4242,
    port,
    protocol: CONTROL_PROTOCOL_VERSION + 1,
  }));
  expect(
    await proveGatewayOwnerOverHttp(
      { url: laterProtocol.url, pid: 4242, port: laterProtocol.port },
      'gateway-secret',
      PROTOCOL,
    ),
  ).toBe('owner');
  const impostor = await gateway(
    (port) => ({ token: 'other-secret', pid: 4242, port, ...PROTOCOL }),
    undefined,
    withoutProtocol,
  );
  expect(
    await proveGatewayOwnerOverHttp(
      { url: impostor.url, pid: 4242, port: impostor.port },
      'gateway-secret',
      PROTOCOL,
    ),
  ).toBe('not-owner');
});

test('nothing listening, or a malformed challenge, is not a proof', async () => {
  expect(
    await proveGatewayOwnerOverHttp({ url: 'http://127.0.0.1:9', pid: 1, port: 9 }, 'secret', {
      ...PROTOCOL,
      timeoutMs: 500,
    }),
  ).toBe('unanswered');
  expect(
    answerGatewayOwnerProof(`${GATEWAY_OWNER_PROOF_PATH}?nonce=short`, {
      token: 't',
      pid: 1,
      port: 2,
      ...PROTOCOL,
    }),
  ).toBeNull();
});

test('a challenge the agent sandbox refuses is reported as blocked, not as a missing owner', async () => {
  const proxyRefusal = new TypeError('fetch failed', {
    cause: Object.assign(
      new Error('Request was cancelled.', {
        cause: Object.assign(new Error('Proxy response (403) !== 200 when HTTP Tunneling'), {
          code: 'UND_ERR_ABORTED',
        }),
      }),
      { code: 0 },
    ),
  });
  const denied = new TypeError('fetch failed', {
    cause: Object.assign(new Error('connect EPERM'), { code: 'EPERM' }),
  });
  expect(isSandboxBlockedError(proxyRefusal)).toBe(true);
  expect(isSandboxBlockedError(denied)).toBe(true);
  expect(
    isSandboxBlockedError(
      new TypeError('fetch failed', {
        cause: Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }),
      }),
    ),
  ).toBe(false);
  vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(proxyRefusal);
  expect(
    await proveGatewayOwnerOverHttp(
      { url: 'http://127.0.0.1:1', pid: 1, port: 1 },
      'secret',
      PROTOCOL,
    ),
  ).toBe('blocked');
});

test("a relay that replays the gateway's genuine answer to an earlier challenge is not the owner", async () => {
  let recorded: string | undefined;
  const server = createServer((request, response) => {
    const port = (server.address() as { port: number }).port;
    recorded ??= expectAnswer(
      answerGatewayOwnerProof(request.url ?? '', {
        token: 'gateway-secret',
        pid: 4242,
        port,
        ...PROTOCOL,
      }),
    );
    response.writeHead(200, { 'content-type': 'application/json' }).end(recorded);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const discovery = { url: `http://127.0.0.1:${port}`, pid: 4242, port };
  expect(await proveGatewayOwnerOverHttp(discovery, 'gateway-secret', PROTOCOL)).toBe('owner');
  expect(await proveGatewayOwnerOverHttp(discovery, 'gateway-secret', PROTOCOL)).toBe('not-owner');
});

test('an answer that names the listed pid and port but was signed for another process is not the owner', async () => {
  const server = createServer((request, response) => {
    const port = (server.address() as { port: number }).port;
    const signedElsewhere = JSON.parse(
      expectAnswer(
        answerGatewayOwnerProof(request.url ?? '', {
          token: 'gateway-secret',
          pid: 7,
          port: 8,
          ...PROTOCOL,
        }),
      ),
    ) as { proof: string };
    response
      .writeHead(200, { 'content-type': 'application/json' })
      .end(JSON.stringify({ pid: 4242, port, proof: signedElsewhere.proof }));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  expect(
    await proveGatewayOwnerOverHttp(
      { url: `http://127.0.0.1:${port}`, pid: 4242, port },
      'gateway-secret',
      PROTOCOL,
    ),
  ).toBe('not-owner');
});

test('a proof answer whose body stops arriving before the deadline is unanswered, like one whose headers never came', async () => {
  const held: ServerResponse[] = [];
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.write('{"pid":');
    held.push(response);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const deadline = new AbortController();
  vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
  const realFetch = globalThis.fetch;
  const headersArrived = Promise.withResolvers<void>();
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (...args) => {
    const response = await realFetch(...args);
    headersArrived.resolve();
    return response;
  });
  const proof = proveGatewayOwnerOverHttp(
    { url: `http://127.0.0.1:${port}`, pid: 4242, port },
    'gateway-secret',
    PROTOCOL,
  );
  await headersArrived.promise;
  deadline.abort(new DOMException('The operation timed out.', 'TimeoutError'));
  const answered = await proof;
  for (const response of held) response.destroy();
  expect(held).toHaveLength(1);
  expect(answered).toBe('unanswered');
});
