import { randomBytes } from 'node:crypto';
import {
  createServer,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type Server,
  type ServerResponse,
  STATUS_CODES,
} from 'node:http';
import type { Socket } from 'node:net';
import type { Duplex } from 'node:stream';
import type WebSocket from 'ws';
import { WebSocketServer } from 'ws';

export interface StandInAccount {
  readonly accountId: string;
  readonly email: string;
}

export interface CloudCall {
  readonly method: string;
  readonly target: string;
  readonly headers: IncomingHttpHeaders;
  readonly headerNames: readonly string[];
  readonly body: Buffer;
  readonly connection: number;
  readonly closedBeforeAnswered: Promise<void>;
}

export interface CloudReply {
  send(status: number, body?: string | Buffer, headers?: OutgoingHttpHeaders): void;
  head(status: number, headers?: OutgoingHttpHeaders): void;
  write(part: string | Buffer): void;
  end(): void;
  cut(): void;
  writeBytes(bytes: string): void;
  raw(statusLine: string): void;
}

export type CloudApiHandler = (call: CloudCall, reply: CloudReply) => void;

export interface ArrivingCloudCall {
  readonly method: string;
  readonly target: string;
  readonly headers: IncomingHttpHeaders;
  received(): Buffer;
  readonly whole: Promise<Buffer>;
}

export type CloudArrivalHandler = (call: ArrivingCloudCall, reply: CloudReply) => void;

export interface CloudSocketMessage {
  readonly data: Buffer;
  readonly binary: boolean;
}

export interface CloudSocketClose {
  readonly code: number;
  readonly reason: string;
}

export interface CloudSocket {
  readonly socket: WebSocket;
  readonly received: readonly CloudSocketMessage[];
  readonly closed: Promise<CloudSocketClose>;
}

export interface CloudUpgrade {
  readonly target: string;
  readonly headers: IncomingHttpHeaders;
  readonly headerNames: readonly string[];
  readonly ended: Promise<void>;
  readonly accepted: CloudSocket | undefined;
  accept(): CloudSocket;
  acceptInvalidly(): void;
  refuse(status: number, headers?: OutgoingHttpHeaders, body?: string): void;
}

export type CloudUpgradeHandler = (upgrade: CloudUpgrade) => void;

export interface CloudStandIn {
  readonly origin: string;
  readonly issuer: string;
  readonly calls: readonly CloudCall[];
  readonly upgrades: readonly CloudUpgrade[];
  readonly accessTokens: readonly string[];
  readonly refreshTokens: readonly string[];
  readonly renewals: number;
  readonly revoked: readonly string[];
  answerApi(handler: CloudApiHandler): void;
  answerApiAsItArrives(handler: CloudArrivalHandler): void;
  answerUpgrades(handler: CloudUpgradeHandler): void;
  upgradesArrive(count: number): Promise<readonly CloudUpgrade[]>;
  revocationsArrive(token: string, count: number): Promise<void>;
  authorize(authorizeUrl: string): string;
  signInAs(account: StandInAccount): void;
  accountOf(accessToken: string): string | undefined;
  refuseRenewals(error?: 'invalid_grant' | 'invalid_client'): void;
  failRenewals(): void;
  leaveRevocationsUnanswered(): void;
  failRevocations(): void;
  up(): Promise<void>;
  down(): Promise<void>;
}

const JSON_HEADERS = { 'content-type': 'application/json' };

function idToken(claims: Record<string, unknown>): string {
  return `header.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.signature`;
}

function unguessable(kind: string): string {
  return `ok-stand-in-${kind}-${randomBytes(16).toString('hex')}`;
}

function answerJson(response: ServerResponse, body: unknown, status = 200): void {
  response.writeHead(status, JSON_HEADERS).end(JSON.stringify(body));
}

async function readBody(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk as Uint8Array));
  return Buffer.concat(chunks);
}

function headerNames(request: IncomingMessage): string[] {
  return request.rawHeaders.filter((_, index) => index % 2 === 0).map((name) => name.toLowerCase());
}

function bytesOf(data: WebSocket.RawData): Buffer {
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.isBuffer(data) ? data : Buffer.from(data);
}

export function recordedSocket(socket: WebSocket): CloudSocket {
  const received: CloudSocketMessage[] = [];
  socket.on('message', (data, binary) => received.push({ data: bytesOf(data), binary }));
  socket.on('error', () => undefined);
  const closed = new Promise<CloudSocketClose>((resolve) =>
    socket.once('close', (code, reason) => resolve({ code, reason: reason.toString('utf8') })),
  );
  return { socket, received, closed };
}

export function messagesArrive(
  socket: WebSocket,
  received: readonly CloudSocketMessage[],
  count: number,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const check = () => {
      if (received.length < count) return;
      stop();
      resolve();
    };
    const closedEarly = () => {
      stop();
      reject(new Error(`the socket closed after ${received.length} of ${count} messages`));
    };
    const stop = () => {
      socket.off('message', check);
      socket.off('close', closedEarly);
    };
    socket.on('message', check);
    socket.once('close', closedEarly);
    check();
    if (received.length < count && socket.readyState === socket.CLOSED) closedEarly();
  });
}

function upgradeOf(
  request: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  sockets: WebSocketServer,
): CloudUpgrade {
  socket.on('error', () => undefined);
  const ended = new Promise<void>((resolve) => socket.once('close', () => resolve()));
  const leaveWithTheRelay = () => socket.end();
  socket.once('end', leaveWithTheRelay);
  let accepted: CloudSocket | undefined;
  return {
    target: request.url ?? '/',
    headers: request.headers,
    headerNames: headerNames(request),
    ended,
    get accepted() {
      return accepted;
    },
    accept: () => {
      socket.off('end', leaveWithTheRelay);
      sockets.handleUpgrade(request, socket, head, (opened) => {
        accepted = recordedSocket(opened);
      });
      if (accepted === undefined) throw new Error('the upgrade was gone before it was accepted');
      return accepted;
    },
    acceptInvalidly: () => {
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: not-the-key-digest\r\n\r\n',
      );
    },
    refuse: (status, headers = {}, body = '') => {
      const lines = Object.entries({
        ...headers,
        'content-length': String(Buffer.byteLength(body)),
        connection: 'close',
      }).map(([name, value]) => `${name}: ${String(value)}`);
      socket.end(
        `HTTP/1.1 ${status} ${STATUS_CODES[status]}\r\n${lines.join('\r\n')}\r\n\r\n${body}`,
      );
    },
  };
}

function replyTo(response: ServerResponse, socket: Socket): CloudReply {
  return {
    send: (status, body, headers = JSON_HEADERS) => {
      response.writeHead(status, headers).end(body);
    },
    head: (status, headers = JSON_HEADERS) => {
      response.writeHead(status, headers);
      response.flushHeaders();
    },
    write: (part) => {
      response.write(part);
    },
    end: () => {
      response.end();
    },
    cut: () => {
      socket.destroy();
    },
    writeBytes: (bytes) => {
      socket.write(bytes);
    },
    raw: (statusLine) => {
      socket.end(`${statusLine}\r\ncontent-type: application/json\r\ncontent-length: 2\r\n\r\n{}`);
    },
  };
}

export async function startCloudStandIn(
  account: StandInAccount = { accountId: 'usr_standinaccount', email: 'person@example.com' },
): Promise<CloudStandIn> {
  let port = 0;
  let server: Server | undefined;
  let renewing: 'answers' | 'invalid_grant' | 'invalid_client' | 'fails' = 'answers';
  let revoking: 'answers' | 'leaves-unanswered' | 'fails' = 'answers';
  let renewals = 0;
  let connections = 0;
  let handler: CloudApiHandler = (_call, reply) => reply.send(200, '{}');
  let arrival: CloudArrivalHandler | undefined;
  let upgradeHandler: CloudUpgradeHandler = (upgrade) => upgrade.accept();
  const sockets = new Set<Socket>();
  const connectionIds = new WeakMap<Socket, number>();
  const calls: CloudCall[] = [];
  const upgrades: CloudUpgrade[] = [];
  const upgradeWaiters = new Set<() => void>();
  const upgradedSockets = new WebSocketServer({ noServer: true });
  const accessTokens: string[] = [];
  const refreshTokens: string[] = [];
  const revoked: string[] = [];
  const revocationWaiters = new Set<() => void>();
  const nonces = new Map<string, string | null>();
  const refreshAccounts = new Map<string, StandInAccount>();
  const accessAccounts = new Map<string, string>();
  let signingIn = account;
  const origin = () => `http://127.0.0.1:${port}`;
  const issuer = () => `${origin()}/auth`;

  const serveIssuer = async (request: IncomingMessage, response: ServerResponse, path: string) => {
    if (path === '/auth/.well-known/openid-configuration')
      return answerJson(response, {
        issuer: issuer(),
        authorization_endpoint: `${issuer()}/authorize`,
        token_endpoint: `${issuer()}/token`,
        revocation_endpoint: `${issuer()}/revoke`,
        code_challenge_methods_supported: ['S256'],
      });
    const form = new URLSearchParams((await readBody(request)).toString('utf8'));
    if (path === '/auth/revoke') {
      revoked.push(form.get('token') ?? '');
      for (const check of revocationWaiters) check();
      if (revoking === 'leaves-unanswered') return;
      return void response.writeHead(revoking === 'fails' ? 503 : 200).end();
    }
    if (path !== '/auth/token') return void response.writeHead(404).end();
    const signIn = form.get('grant_type') === 'authorization_code';
    if (!signIn && (renewing === 'invalid_grant' || renewing === 'invalid_client'))
      return answerJson(response, { error: renewing }, 400);
    if (!signIn && renewing === 'fails')
      return answerJson(response, { error: 'temporarily_unavailable' }, 503);
    if (!signIn) renewals += 1;
    const grantedTo = signIn
      ? signingIn
      : (refreshAccounts.get(form.get('refresh_token') ?? '') ?? signingIn);
    const accessToken = unguessable('access');
    const refreshToken = unguessable('refresh');
    accessTokens.push(accessToken);
    refreshTokens.push(refreshToken);
    accessAccounts.set(accessToken, grantedTo.accountId);
    refreshAccounts.set(refreshToken, grantedTo);
    return answerJson(response, {
      access_token: accessToken,
      refresh_token: refreshToken,
      expires_in: 600,
      id_token: idToken({
        iss: issuer(),
        aud: form.get('client_id'),
        exp: Math.floor(Date.now() / 1000) + 3600,
        sub: grantedTo.accountId,
        email: grantedTo.email,
        nonce: signIn ? nonces.get(form.get('code') ?? '') : undefined,
      }),
    });
  };

  const serveApi = async (request: IncomingMessage, response: ServerResponse) => {
    const socket = request.socket;
    let answered = false;
    response.once('finish', () => {
      answered = true;
    });
    const closedBeforeAnswered = new Promise<void>((resolve) =>
      response.once('close', () => {
        if (!answered) resolve();
      }),
    );
    const arrived = {
      method: request.method ?? 'GET',
      target: request.url ?? '/',
      headers: request.headers,
      headerNames: headerNames(request),
      connection: connectionIds.get(socket) ?? 0,
      closedBeforeAnswered,
    };
    const answerAsItArrives = arrival;
    if (answerAsItArrives === undefined) {
      const call: CloudCall = { ...arrived, body: await readBody(request) };
      calls.push(call);
      handler(call, replyTo(response, socket));
      return;
    }
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    const whole = new Promise<Buffer>((resolve) =>
      request.once('end', () => resolve(Buffer.concat(chunks))),
    );
    request.once('close', () => calls.push({ ...arrived, body: Buffer.concat(chunks) }));
    answerAsItArrives(
      { ...arrived, received: () => Buffer.concat(chunks), whole },
      replyTo(response, socket),
    );
  };

  const listen = async () => {
    const listening = createServer((request, response) => {
      const path = new URL(request.url ?? '/', origin()).pathname;
      void (
        path.startsWith('/auth/')
          ? serveIssuer(request, response, path)
          : serveApi(request, response)
      ).catch(() => response.destroy());
    });
    listening.on('connection', (socket) => {
      connections += 1;
      connectionIds.set(socket, connections);
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
    });
    listening.on('upgrade', (request, socket, head) => {
      const upgrade = upgradeOf(request, socket, head, upgradedSockets);
      upgrades.push(upgrade);
      upgradeHandler(upgrade);
      for (const check of upgradeWaiters) check();
    });
    await new Promise<void>((resolve) => listening.listen(port, '127.0.0.1', resolve));
    const address = listening.address();
    if (address && typeof address !== 'string') port = address.port;
    server = listening;
  };

  await listen();
  return {
    get origin() {
      return origin();
    },
    get issuer() {
      return issuer();
    },
    calls,
    upgrades,
    accessTokens,
    refreshTokens,
    get renewals() {
      return renewals;
    },
    revoked,
    answerApi: (next) => {
      handler = next;
      arrival = undefined;
    },
    answerApiAsItArrives: (next) => {
      arrival = next;
    },
    upgradesArrive: (count) =>
      new Promise((resolve) => {
        const check = () => {
          if (upgrades.length < count) return;
          upgradeWaiters.delete(check);
          resolve(upgrades);
        };
        upgradeWaiters.add(check);
        check();
      }),
    revocationsArrive: (token, count) =>
      new Promise((resolve) => {
        const check = () => {
          if (revoked.filter((each) => each === token).length < count) return;
          revocationWaiters.delete(check);
          resolve();
        };
        revocationWaiters.add(check);
        check();
      }),
    answerUpgrades: (next) => {
      upgradeHandler = next;
    },
    authorize: (authorizeUrl) => {
      const authorize = new URL(authorizeUrl);
      const code = `code-${nonces.size + 1}`;
      nonces.set(code, authorize.searchParams.get('nonce'));
      const callback = new URL(authorize.searchParams.get('redirect_uri') ?? '');
      callback.searchParams.set('code', code);
      callback.searchParams.set('state', authorize.searchParams.get('state') ?? '');
      return callback.href;
    },
    signInAs: (next) => {
      signingIn = next;
    },
    accountOf: (accessToken) => accessAccounts.get(accessToken),
    refuseRenewals: (error = 'invalid_grant') => {
      renewing = error;
    },
    failRenewals: () => {
      renewing = 'fails';
    },
    leaveRevocationsUnanswered: () => {
      revoking = 'leaves-unanswered';
    },
    failRevocations: () => {
      revoking = 'fails';
    },
    up: async () => {
      if (server === undefined) await listen();
    },
    down: async () => {
      const listening = server;
      server = undefined;
      if (listening === undefined) return;
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => listening.close(resolve));
    },
  };
}
