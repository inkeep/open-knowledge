import http, {
  type ClientRequest,
  type IncomingHttpHeaders,
  type OutgoingHttpHeaders,
} from 'node:http';
import https from 'node:https';
import { type Duplex, pipeline, Readable, type Writable } from 'node:stream';
import type { NativeAccountHolder } from '@inkeep/openknowledge-core/cloud-auth';
import { CLOUD_REQUEST_HEADER } from '@inkeep/openknowledge-core/cloud-request-headers';
import { cloudCheckedReleaseVersion } from '@inkeep/openknowledge-core/constants/product';
import {
  LOCAL_ENDPOINT_CAPABILITY_HEADER,
  LOCAL_ENDPOINT_STATE_HEADER,
  type LocalEndpointState,
} from '@inkeep/openknowledge-core/local-api';
import type { LocalEndpointHeaders } from '@inkeep/openknowledge-core/server';
import { PUBLIC_API_LARGEST_BODY_BYTES } from '@inkeep/openknowledge-server/public-api-handler';
import { failureCode } from './failure-code.ts';
import type { ForwardedCall } from './local-endpoint.ts';

export type ForwardAccount = Pick<
  NativeAccountHolder,
  'apiToken' | 'rejectToken' | 'endRefusedSession' | 'signedInAccount'
>;

export interface CloudForward {
  forward(call: ForwardedCall): void;
  endCallsInFlight(): void;
  close(): void;
}

export const CONNECTION_IDLE_MS = 5_000;

const CONNECTION_HEADERS: ReadonlySet<string> = new Set([
  'connection',
  'keep-alive',
  'proxy-connection',
  'transfer-encoding',
  'upgrade',
  'te',
  'trailer',
  'http2-settings',
]);

const PAGE_HEADERS_KEPT_FROM_THE_CLOUD: ReadonlySet<string> = new Set([
  'cookie',
  'authorization',
  'origin',
  'referer',
  'host',
  'content-length',
  LOCAL_ENDPOINT_CAPABILITY_HEADER,
]);

const CLOUD_HEADERS_KEPT_FROM_THE_PAGE: ReadonlySet<string> = new Set([
  'set-cookie',
  'alt-svc',
  'nel',
  'report-to',
  'cache-control',
  LOCAL_ENDPOINT_STATE_HEADER,
]);

const REFUSED_TOKEN_CHALLENGE =
  /(?:^|[\s,])error\s*=\s*(?:"invalid_token"|invalid_token)\s*(?:,|$)/i;

type Phase = 'unsent' | 'sent' | 'answering';

type KeptBody =
  | { readonly kept: true; readonly bytes: Buffer }
  | { readonly kept: false; readonly stream: Readable };

type SendOutcome =
  | { readonly kind: 'passed' }
  | { readonly kind: 'refused' }
  | { readonly kind: 'not-sent'; readonly failure: string }
  | { readonly kind: 'no-status'; readonly failure: string };

type UnsentState = Exclude<LocalEndpointState, 'outcome_unknown'>;

type Bearer =
  | { readonly kind: 'token'; readonly accessToken: string }
  | { readonly kind: 'state'; readonly state: UnsentState };

const GONE = Symbol('gone');

const SIMULATED_OFFLINE = 'simulated-offline';

function connectionListed(value: string | readonly string[] | undefined): ReadonlySet<string> {
  const listed = typeof value === 'string' ? value : (value ?? []).join(',');
  return new Set(
    listed
      .split(',')
      .map((name) => name.trim().toLowerCase())
      .filter((name) => name !== ''),
  );
}

function cloudRequestHeaders(
  page: LocalEndpointHeaders,
  bearer: string,
  appVersion: string | undefined,
  contentLength: number | undefined,
): OutgoingHttpHeaders {
  const listed = connectionListed(page.connection);
  const headers: OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(page)) {
    if (value === undefined || name.startsWith(':') || name.startsWith('sec-')) continue;
    if (CONNECTION_HEADERS.has(name) || listed.has(name)) continue;
    if (PAGE_HEADERS_KEPT_FROM_THE_CLOUD.has(name)) continue;
    headers[name] = typeof value === 'string' ? value : [...value];
  }
  headers.authorization = `Bearer ${bearer}`;
  if (appVersion !== undefined) headers[CLOUD_REQUEST_HEADER.appVersion] = appVersion;
  if (contentLength !== undefined) headers['content-length'] = String(contentLength);
  return headers;
}

function pageAnswerHeaders(cloud: IncomingHttpHeaders): OutgoingHttpHeaders {
  const listed = connectionListed(cloud.connection);
  const headers: OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(cloud)) {
    if (value === undefined || CONNECTION_HEADERS.has(name) || listed.has(name)) continue;
    if (CLOUD_HEADERS_KEPT_FROM_THE_PAGE.has(name) || name.startsWith('access-control-')) continue;
    headers[name] = value;
  }
  headers['cache-control'] = 'no-store';
  return headers;
}

export function refusesToken(status: number | undefined, challenge: string | null | undefined) {
  return status === 401 && typeof challenge === 'string' && REFUSED_TOKEN_CHALLENGE.test(challenge);
}

async function* continued(read: readonly Buffer[], rest: AsyncIterator<unknown>) {
  yield* read;
  for (;;) {
    const next = await rest.next();
    if (next.done) return;
    yield Buffer.from(next.value as Uint8Array);
  }
}

async function keepBody(body: Readable, bound: number): Promise<KeptBody> {
  const read: Buffer[] = [];
  let size = 0;
  const chunks = body[Symbol.asyncIterator]();
  for (;;) {
    const next = await chunks.next();
    if (next.done) return { kept: true, bytes: Buffer.concat(read, size) };
    const chunk = Buffer.from(next.value as Uint8Array);
    read.push(chunk);
    size += chunk.byteLength;
    if (size > bound) return { kept: false, stream: Readable.from(continued(read, chunks)) };
  }
}

function pageContentLength(headers: LocalEndpointHeaders): number | undefined {
  const value = headers['content-length'];
  return typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : undefined;
}

class Flight {
  phase: Phase = 'unsent';
  done = false;
  upstream: ClientRequest | undefined;
  sink: Writable | undefined;
  readonly ended = new AbortController();
  readonly call: ForwardedCall;

  constructor(call: ForwardedCall) {
    this.call = call;
    const options = { once: true, signal: this.ended.signal };
    call.page.gone.addEventListener('abort', () => this.leave(), options);
    call.page.closing.addEventListener('abort', () => this.fail('local-endpoint-closed'), options);
  }

  answer(state: LocalEndpointState, failure?: string): void {
    if (this.done) return;
    this.done = true;
    this.upstream?.destroy();
    this.call.page.state(state, failure);
  }

  fail(failure: string): void {
    if (this.done) return;
    if (this.phase !== 'answering') {
      this.answer(this.phase === 'sent' ? 'outcome_unknown' : 'cloud_unreachable', failure);
      return;
    }
    this.done = true;
    this.sink?.destroy(new Error(failure));
    this.upstream?.destroy();
  }

  leave(): void {
    this.done = true;
    this.upstream?.destroy();
  }

  untilLeft<T>(work: Promise<T>): Promise<T | typeof GONE> {
    if (this.done) return Promise.resolve(GONE);
    return new Promise((resolve) => {
      const left = () => resolve(GONE);
      this.call.page.gone.addEventListener('abort', left, {
        once: true,
        signal: this.ended.signal,
      });
      this.call.page.closing.addEventListener('abort', left, {
        once: true,
        signal: this.ended.signal,
      });
      work.then(resolve, () => resolve(GONE));
    });
  }
}

export function createCloudForward(options: {
  readonly origin: string;
  readonly account: ForwardAccount;
  readonly appVersion?: string | undefined;
  readonly now?: () => number;
  readonly simulatingOffline: () => boolean;
}): CloudForward {
  const { origin, account, simulatingOffline } = options;
  const appVersion = 'appVersion' in options ? options.appVersion : cloudCheckedReleaseVersion();
  const now = options.now ?? Date.now;
  const secure = new URL(origin).protocol === 'https:';
  const freedAt = new WeakMap<Duplex, number>();
  const connections = () => {
    const pool = { keepAlive: true, scheduling: 'lifo' as const, timeout: CONNECTION_IDLE_MS };
    const opened = secure ? new https.Agent(pool) : new http.Agent(pool);
    const keep = opened.keepSocketAlive.bind(opened);
    opened.keepSocketAlive = (socket) => {
      freedAt.set(socket, now());
      return keep(socket);
    };
    return opened;
  };
  const idle = (pool: http.Agent) =>
    Object.values(pool.freeSockets).flatMap((sockets) => sockets ?? []);
  const idleTooLong = (socket: Duplex) => now() - (freedAt.get(socket) ?? 0) > CONNECTION_IDLE_MS;
  let agent = connections();
  const flights = new Set<Flight>();
  const agentToSendOn = () => {
    if (idle(agent).some(idleTooLong)) {
      const retired = agent;
      retired.keepSocketAlive = () => false;
      for (const socket of idle(retired)) socket.destroy();
      agent = connections();
    }
    return agent;
  };

  const stateFromTheAccountRead = async (): Promise<UnsentState> => {
    const held = await account.signedInAccount(origin).catch(() => undefined);
    return held?.status === 'signed-out' ? 'signed_out' : 'cloud_unreachable';
  };

  const bearer = async (flight: Flight): Promise<Bearer | typeof GONE> => {
    const result = await flight.untilLeft(
      account
        .apiToken(origin, { interactive: false })
        .catch(() => ({ kind: 'unavailable' }) as const),
    );
    if (result === GONE) return GONE;
    if (result.kind === 'token') return { kind: 'token', accessToken: result.token.accessToken };
    return { kind: 'state', state: await stateFromTheAccountRead() };
  };

  const send = (flight: Flight, token: string, body: KeptBody): Promise<SendOutcome> => {
    if (simulatingOffline())
      return Promise.resolve({ kind: 'not-sent', failure: SIMULATED_OFFLINE });
    return new Promise((resolve) => {
      const { call } = flight;
      const request = (secure ? https : http).request(call.address, {
        method: call.method,
        agent: agentToSendOn(),
        headers: cloudRequestHeaders(
          call.headers,
          token,
          appVersion,
          body.kept
            ? body.bytes.byteLength > 0 || pageContentLength(call.headers) !== undefined
              ? body.bytes.byteLength
              : undefined
            : pageContentLength(call.headers),
        ),
      });
      flight.upstream = request;
      request.once('socket', (socket) => {
        if (request.reusedSocket) flight.phase = 'sent';
        else
          socket.once(secure ? 'secureConnect' : 'connect', () => {
            flight.phase = 'sent';
          });
      });
      request.on('error', (error) =>
        resolve(
          flight.phase === 'unsent'
            ? { kind: 'not-sent', failure: failureCode(error) }
            : { kind: 'no-status', failure: failureCode(error) },
        ),
      );
      request.once('response', (answer) => {
        if (refusesToken(answer.statusCode, answer.headers['www-authenticate'])) {
          answer.on('error', () => resolve({ kind: 'refused' }));
          answer.once('end', () => resolve({ kind: 'refused' }));
          answer.resume();
          return;
        }
        const status = answer.statusCode;
        if (status === undefined || status < 200 || status > 599) {
          request.destroy();
          resolve({ kind: 'no-status', failure: 'status-out-of-range' });
          return;
        }
        flight.phase = 'answering';
        const sink = call.page.begin(status, pageAnswerHeaders(answer.headers));
        flight.sink = sink;
        pipeline(answer, sink, () => {
          flight.done = true;
          resolve({ kind: 'passed' });
        });
      });
      if (body.kept) request.end(body.bytes);
      else pipeline(body.stream, request, () => undefined);
    });
  };

  const run = async (flight: Flight): Promise<void> => {
    const body: KeptBody = flight.call.resendable
      ? await keepBody(flight.call.body, PUBLIC_API_LARGEST_BODY_BYTES)
      : { kept: false, stream: flight.call.body };
    let refusedOnce = false;
    for (;;) {
      const token = await bearer(flight);
      if (token === GONE || flight.done) return;
      if (token.kind === 'state') return flight.answer(token.state);
      const outcome = await send(flight, token.accessToken, body);
      if (flight.done) return;
      if (outcome.kind === 'passed') return;
      if (outcome.kind === 'not-sent') return flight.answer('cloud_unreachable', outcome.failure);
      if (outcome.kind === 'no-status') return flight.answer('outcome_unknown', outcome.failure);
      flight.phase = 'unsent';
      if (refusedOnce) {
        await account.endRefusedSession(origin, token.accessToken);
        return flight.answer(await stateFromTheAccountRead());
      }
      account.rejectToken(origin, token.accessToken);
      if (!body.kept) {
        await flight.untilLeft(account.apiToken(origin, { interactive: false }));
        return flight.answer(await stateFromTheAccountRead());
      }
      refusedOnce = true;
    }
  };

  return {
    forward(call) {
      const flight = new Flight(call);
      flights.add(flight);
      run(flight)
        .catch((error: unknown) => flight.fail(failureCode(error)))
        .finally(() => {
          flights.delete(flight);
          flight.ended.abort();
          if (!call.body.readableEnded) call.body.resume();
        });
    },
    endCallsInFlight() {
      for (const flight of flights) flight.fail(SIMULATED_OFFLINE);
    },
    close() {
      agent.destroy();
    },
  };
}
