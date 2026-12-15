import { X509Certificate } from 'node:crypto';
import type { AddressInfo, Socket } from 'node:net';
import { createServer as createTlsServer } from 'node:tls';
import { LOCAL_ENDPOINT_HOST } from '@inkeep/openknowledge-core/local-api';
import { makeLocalEndpointCertificate } from '@inkeep/openknowledge-core/server';
import { describe, expect, onTestFinished, test } from 'vitest';
import { SIGNED_IN, startAnsweringEndpoint } from './endpoint-client.test-helper.ts';
import { createMainEndpointClient } from './main-endpoint-client.ts';

interface ListeningServer {
  readonly origin: string;
  readonly fingerprint256: string;
  readonly connections: () => number;
  readonly received: () => string;
  readonly allClosed: () => Promise<void>;
}

async function startListeningServer(): Promise<ListeningServer> {
  const certificate = makeLocalEndpointCertificate();
  const chunks: Buffer[] = [];
  const closes: Promise<void>[] = [];
  const closeOf = (socket: Socket) =>
    new Promise<void>((resolve) => socket.once('close', () => resolve()));
  const server = createTlsServer(
    { key: certificate.keyPem, cert: certificate.certificatePem },
    (secured) => {
      closes.push(closeOf(secured));
      secured.on('error', () => undefined);
      secured.on('data', (chunk: Buffer) => {
        chunks.push(chunk);
        secured.destroy();
      });
    },
  );
  server.on('connection', (raw: Socket) => {
    closes.push(closeOf(raw));
  });
  server.on('tlsClientError', () => undefined);
  await new Promise<void>((resolve) => server.listen(0, LOCAL_ENDPOINT_HOST, resolve));
  onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const { port } = server.address() as AddressInfo;
  return {
    origin: `https://${LOCAL_ENDPOINT_HOST}:${port}`,
    fingerprint256: new X509Certificate(certificate.certificatePem).fingerprint256,
    connections: () => closes.length,
    received: () => Buffer.concat(chunks).toString('latin1'),
    allClosed: async () => {
      await Promise.all(closes);
    },
  };
}

describe("main's endpoint client", () => {
  test('reads who is signed in from the endpoint it is handed, which admits it', async () => {
    const { endpoint } = await startAnsweringEndpoint(async () => SIGNED_IN);
    const client = createMainEndpointClient(() => endpoint.value);

    await expect(client.account.get()).resolves.toEqual(SIGNED_IN);
  });

  test('sends the request, capability included, only to a server presenting the delivered certificate', async () => {
    const delivered = await startListeningServer();
    const client = createMainEndpointClient(() => ({
      origin: delivered.origin,
      capability: 'capability-for-the-delivered-server',
      fingerprint256: delivered.fingerprint256,
    }));

    await expect(client.account.get()).rejects.toThrow();
    await delivered.allClosed();
    expect(delivered.received()).toContain('capability-for-the-delivered-server');
  });

  test('sends nothing to a server presenting a certificate other than the delivered one', async () => {
    const other = await startListeningServer();
    const client = createMainEndpointClient(() => ({
      origin: other.origin,
      capability: 'capability-for-another-server',
      fingerprint256: new X509Certificate(makeLocalEndpointCertificate().certificatePem)
        .fingerprint256,
    }));

    await expect(client.account.get()).rejects.toThrow();
    await expect.poll(() => other.connections()).toBeGreaterThan(0);
    await other.allClosed();
    expect(other.received()).toBe('');
  });
});
