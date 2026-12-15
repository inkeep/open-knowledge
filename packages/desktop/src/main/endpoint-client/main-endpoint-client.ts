import type { IncomingHttpHeaders } from 'node:http';
import { request as requestOverTls } from 'node:https';
import { type Duplex, Readable } from 'node:stream';
import { connect as connectTls } from 'node:tls';
import { APP_SHELL_ORIGIN } from '@inkeep/openknowledge-core';
import {
  LOCAL_ENDPOINT_CAPABILITY_HEADER,
  LOCAL_ENDPOINT_HOST,
  type LocalEndpointClient,
  localEndpointContract,
} from '@inkeep/openknowledge-core/local-api';
import { publicApiCallNotSent } from '@inkeep/openknowledge-core/public-api';
import { createContractClient } from '@inkeep/openknowledge-core/public-api/contract-client';
import { localEndpointCertificateVerdict } from '@inkeep/openknowledge-core/server';

export interface MainEndpoint {
  readonly origin: string;
  readonly capability: string;
  readonly fingerprint256: string;
}

type SocketCreated = (error: Error | null, socket: Duplex) => void;

const ANSWERS_WITHOUT_BODY: ReadonlySet<number> = new Set([101, 204, 205, 304]);

function answerHeaders(incoming: IncomingHttpHeaders): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(incoming)) {
    if (value === undefined) continue;
    for (const one of Array.isArray(value) ? value : [value]) headers.append(name, one);
  }
  return headers;
}

function connectPinned(
  endpoint: MainEndpoint,
  target: URL,
  signal: AbortSignal | undefined,
  created: SocketCreated,
): void {
  const socket = connectTls({
    host: target.hostname,
    port: Number(target.port),
    rejectUnauthorized: false,
    ALPNProtocols: ['http/1.1'],
  });
  const abandon = () => socket.destroy(signal?.reason);
  const fail = (error: Error) => {
    signal?.removeEventListener('abort', abandon);
    socket.destroy();
    created(error, socket);
  };
  socket.once('error', fail);
  signal?.addEventListener('abort', abandon, { once: true });
  socket.once('secureConnect', () => {
    socket.off('error', fail);
    signal?.removeEventListener('abort', abandon);
    const presented = socket.getPeerX509Certificate();
    const verdict =
      presented === undefined
        ? 'refuse'
        : localEndpointCertificateVerdict(
            { hostname: target.hostname, pem: presented.toString() },
            { fingerprint256: endpoint.fingerprint256 },
          );
    if (verdict === 'accept') created(null, socket);
    else fail(new Error('The local endpoint presented a certificate it did not deliver.'));
  });
}

async function sendToEndpoint(
  endpoint: MainEndpoint,
  url: URL | string,
  init: RequestInit,
): Promise<Response> {
  const requested = new URL(url);
  const target = new URL(endpoint.origin);
  target.pathname = requested.pathname;
  target.search = requested.search;
  const headers = new Headers(init.headers);
  headers.set('origin', APP_SHELL_ORIGIN);
  headers.set(LOCAL_ENDPOINT_CAPABILITY_HEADER, endpoint.capability);
  const body =
    init.body === undefined || init.body === null
      ? undefined
      : new Uint8Array(await new Response(init.body).arrayBuffer());
  const signal = init.signal ?? undefined;
  return new Promise<Response>((resolve, reject) => {
    const outgoing = requestOverTls(
      target,
      {
        method: init.method ?? 'GET',
        headers: Object.fromEntries(headers),
        ...(signal === undefined ? {} : { signal }),
        createConnection: (_options, created: SocketCreated) => {
          connectPinned(endpoint, target, signal, created);
          return undefined;
        },
      },
      (incoming) => {
        const status = incoming.statusCode ?? 0;
        resolve(
          new Response(
            ANSWERS_WITHOUT_BODY.has(status)
              ? null
              : (Readable.toWeb(incoming) as ReadableStream<Uint8Array>),
            { status, headers: answerHeaders(incoming.headers) },
          ),
        );
      },
    );
    outgoing.once('error', reject);
    outgoing.end(body);
  });
}

export function mainEndpointFetch(
  endpoint: () => MainEndpoint | null,
): (url: URL | string, init: RequestInit) => Promise<Response> {
  return (url, init) => {
    const serving = endpoint();
    if (serving === null)
      return Promise.reject(
        publicApiCallNotSent(
          new Error('The local endpoint is not available, so the request was not sent.'),
        ),
      );
    return sendToEndpoint(serving, url, init);
  };
}

export function createMainEndpointClient(endpoint: () => MainEndpoint | null): LocalEndpointClient {
  return createContractClient(localEndpointContract, {
    validation: 'full',
    origin: `https://${LOCAL_ENDPOINT_HOST}`,
    connection: { connectionType: 'desktop' },
    fetch: mainEndpointFetch(endpoint),
  });
}

export interface MainSettingsClient {
  me: { settings: Pick<LocalEndpointClient['me']['settings'], 'get'> };
  device: LocalEndpointClient['device'];
}

export function createMainSettingsClient(endpoint: () => MainEndpoint | null): MainSettingsClient {
  return createContractClient(
    {
      me: { settings: { get: localEndpointContract.me.settings.get } },
      device: localEndpointContract.device,
    },
    {
      validation: 'except-outputs',
      origin: `https://${LOCAL_ENDPOINT_HOST}`,
      connection: { connectionType: 'desktop' },
      fetch: mainEndpointFetch(endpoint),
    },
  );
}
