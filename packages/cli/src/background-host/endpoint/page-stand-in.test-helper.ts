import type { IncomingHttpHeaders } from 'node:http';
import http2 from 'node:http2';
import tls, { type TLSSocket } from 'node:tls';
import { APP_SHELL_ORIGIN } from '@inkeep/openknowledge-core';
import {
  LOCAL_ENDPOINT_CAPABILITY_HEADER,
  LOCAL_ENDPOINT_HOST,
  localEndpointSubprotocols,
} from '@inkeep/openknowledge-core/local-api';
import {
  type LocalEndpointValue,
  localEndpointCertificateVerdict,
} from '@inkeep/openknowledge-core/server';
import WebSocket from 'ws';

export const UNSERVED_PATH = '/v1/local/nothing-serves-this';

export const CERTIFICATE_MISMATCH =
  'The endpoint presented a certificate other than the one main read.';

export interface StandInAnswer {
  readonly status: number;
  readonly headers: IncomingHttpHeaders;
  readonly body: string;
}

export interface StandInRequest {
  readonly method?: string;
  readonly path?: string;
  readonly headers?: Readonly<Record<string, string | undefined>>;
  readonly body?: string | Buffer;
  readonly unfinishedBody?: string | Buffer;
}

export type PageCallOutcome =
  | { readonly kind: 'ended'; readonly body: Buffer }
  | { readonly kind: 'failed'; readonly code: string };

export interface PageCall {
  readonly head: Promise<IncomingHttpHeaders>;
  received(): Buffer;
  readonly outcome: Promise<PageCallOutcome>;
  finish(rest: string | Buffer): void;
  abort(): void;
}

export interface PageSession {
  request(request?: StandInRequest): Promise<StandInAnswer>;
  open(request?: StandInRequest): PageCall;
  close(): Promise<void>;
  drop(): void;
}

export type PageSocket =
  | { readonly kind: 'open'; readonly socket: WebSocket }
  | { readonly kind: 'refused'; readonly status: number };

function endpointPort(endpoint: LocalEndpointValue): number {
  return Number(new URL(endpoint.origin).port);
}

export function connectPinned(
  endpoint: LocalEndpointValue,
  alpn: 'h2' | 'http/1.1',
): Promise<TLSSocket> {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({
      host: LOCAL_ENDPOINT_HOST,
      port: endpointPort(endpoint),
      ALPNProtocols: [alpn],
      rejectUnauthorized: false,
    });
    socket.once('error', reject);
    socket.once('secureConnect', () => {
      const presented = socket.getPeerX509Certificate();
      if (
        presented === undefined ||
        localEndpointCertificateVerdict(
          { hostname: LOCAL_ENDPOINT_HOST, pem: presented.toString() },
          endpoint,
        ) !== 'accept'
      ) {
        socket.destroy();
        reject(new Error(CERTIFICATE_MISMATCH));
        return;
      }
      socket.off('error', reject);
      resolve(socket);
    });
  });
}

function definedHeaders(
  headers: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(headers).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
}

export async function openPageSession(endpoint: LocalEndpointValue): Promise<PageSession> {
  const socket = await connectPinned(endpoint, 'h2');
  const session = http2.connect(endpoint.origin, { createConnection: () => socket });
  session.on('error', () => {});
  const open = (request: StandInRequest = {}): PageCall => {
    const stream = session.request(
      definedHeaders({
        ':method': request.method ?? 'GET',
        ':path': request.path ?? UNSERVED_PATH,
        origin: APP_SHELL_ORIGIN,
        [LOCAL_ENDPOINT_CAPABILITY_HEADER]: endpoint.capability,
        ...request.headers,
      }),
      { endStream: request.body === undefined && request.unfinishedBody === undefined },
    );
    if (request.body !== undefined) stream.end(request.body);
    if (request.unfinishedBody !== undefined) stream.write(request.unfinishedBody);
    const chunks: Buffer[] = [];
    let ended = false;
    let failure = 'closed-without-end';
    stream.on('data', (chunk: Buffer) => chunks.push(chunk));
    stream.once('end', () => {
      ended = true;
    });
    stream.on('error', (error: NodeJS.ErrnoException) => {
      failure = error.code ?? error.name;
    });
    const head = new Promise<IncomingHttpHeaders>((resolve, reject) => {
      stream.once('response', resolve);
      stream.once('close', () =>
        reject(new Error(`the call closed without an answer (${failure})`)),
      );
    });
    head.catch(() => undefined);
    return {
      head,
      received: () => Buffer.concat(chunks),
      outcome: new Promise((resolve) =>
        stream.once('close', () =>
          resolve(
            ended && stream.rstCode === http2.constants.NGHTTP2_NO_ERROR
              ? { kind: 'ended', body: Buffer.concat(chunks) }
              : { kind: 'failed', code: failure },
          ),
        ),
      ),
      finish: (rest) => {
        stream.end(rest);
      },
      abort: () => stream.close(http2.constants.NGHTTP2_CANCEL),
    };
  };
  return {
    open,
    request: async (request = {}) => {
      const call = open(request);
      const headers = await call.head;
      const outcome = await call.outcome;
      if (outcome.kind === 'failed') throw new Error(`the call failed (${outcome.code})`);
      return {
        status: Number(headers[':status']),
        headers,
        body: outcome.body.toString('utf8'),
      };
    },
    close: () =>
      new Promise((resolve) => {
        if (session.destroyed) return resolve();
        session.once('close', () => resolve());
        session.close();
      }),
    drop: () => socket.destroy(),
  };
}

export async function openPageSocket(
  endpoint: LocalEndpointValue,
  options: {
    readonly path: string;
    readonly protocols?: readonly string[];
    readonly headers?: Readonly<Record<string, string | undefined>>;
  },
): Promise<PageSocket> {
  const socket = await connectPinned(endpoint, 'http/1.1');
  const { origin = APP_SHELL_ORIGIN, ...headers } = options.headers ?? {};
  return new Promise((resolve, reject) => {
    const page = new WebSocket(
      `${endpoint.origin.replace(/^https:/, 'wss:')}${options.path}`,
      [...(options.protocols ?? localEndpointSubprotocols(endpoint.capability))],
      { createConnection: () => socket, origin, headers: definedHeaders(headers) },
    );
    page.once('open', () => resolve({ kind: 'open', socket: page }));
    page.once('unexpected-response', (request, response) => {
      response.resume();
      request.destroy();
      resolve({ kind: 'refused', status: response.statusCode ?? 0 });
    });
    page.once('error', reject);
  });
}
