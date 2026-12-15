import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { connect, createServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DESKTOP_PRODUCTS } from '@inkeep/openknowledge-core';
import {
  type BackgroundHostPaths,
  backgroundHostPaths,
  type ControlHandler,
  type ControlServer,
  ensurePrivateRunDir,
  GATEWAY_DISCOVERY_VERSION,
  serveControlSocket,
} from '@inkeep/openknowledge-core/server';
import { onTestFinished } from 'vitest';

type Hello = Readonly<Record<string, unknown>>;

export interface HelloRewrite {
  readonly hello: (hello: Hello) => Hello;
  readonly reply: (reply: Hello) => Hello;
}

export const olderProtocol: HelloRewrite = {
  hello: (hello) => {
    const params = hello.params as Hello;
    return { ...hello, params: { ...params, protocol: Number(params.protocol) - 1 } };
  },
  reply: (reply) => {
    const error = reply.error as { accepts?: { min: number; max: number } } | undefined;
    const accepts = error?.accepts;
    return accepts === undefined
      ? reply
      : { ...reply, error: { ...error, accepts: { min: accepts.min + 1, max: accepts.max + 1 } } };
  },
};

function forwardRewritingFirstLine(from: Socket, to: Socket, rewrite: (line: Hello) => Hello) {
  let pending: string | null = '';
  from.on('data', (chunk: Buffer) => {
    if (pending === null) {
      to.write(chunk);
      return;
    }
    pending += chunk.toString('utf8');
    const newline = pending.indexOf('\n');
    if (newline < 0) return;
    const first = rewrite(JSON.parse(pending.slice(0, newline)) as Hello);
    to.write(`${JSON.stringify(first)}\n${pending.slice(newline + 1)}`);
    pending = null;
  });
}

const LIVE_HOST_PORT = 24819;

async function serveLiveControlSocket(
  paths: BackgroundHostPaths,
  onConnection: (socket: Socket) => void,
): Promise<void> {
  ensurePrivateRunDir(paths);
  if (process.platform !== 'win32') {
    const socketDir = dirname(paths.controlSocketPath);
    if (!existsSync(socketDir)) {
      mkdirSync(socketDir, { recursive: true, mode: 0o700 });
      onTestFinished(() => rmSync(socketDir, { recursive: true, force: true }));
    }
  }
  const sockets = new Set<Socket>();
  const listener = createServer((socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
    onConnection(socket);
  });
  onTestFinished(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => listener.close(resolve));
  });
  await new Promise<void>((resolve, reject) => {
    listener.once('error', reject);
    listener.listen(paths.controlSocketPath, () => {
      listener.off('error', reject);
      resolve();
    });
  });
  if (process.platform !== 'win32') chmodSync(paths.controlSocketPath, 0o600);
  writeFileSync(
    paths.discoveryPath,
    JSON.stringify({
      discoveryVersion: GATEWAY_DISCOVERY_VERSION,
      pid: process.pid,
      port: LIVE_HOST_PORT,
      url: `http://127.0.0.1:${LIVE_HOST_PORT}`,
      startedAt: new Date().toISOString(),
      host: 'app',
      tokenPath: paths.tokenPath,
      controlSocket: paths.controlSocketPath,
    }),
    { mode: 0o600 },
  );
}

export async function serveLiveHostRewritingHello(
  paths: BackgroundHostPaths,
  rewrite: HelloRewrite,
  handlers: Readonly<Record<string, ControlHandler>> = {},
): Promise<ControlServer> {
  const upstreamHome = mkdtempSync(join(tmpdir(), 'ok-tray-up-'));
  chmodSync(upstreamHome, 0o700);
  onTestFinished(() => rmSync(upstreamHome, { recursive: true, force: true }));
  const upstream = backgroundHostPaths(DESKTOP_PRODUCTS.cloud, upstreamHome);
  ensurePrivateRunDir(upstream);
  const host = await serveControlSocket(upstream, {
    hello: () => ({ pid: process.pid, port: LIVE_HOST_PORT, version: 'test', host: 'app' }),
    handlers,
  });
  onTestFinished(() => host.close());
  await serveLiveControlSocket(paths, (client) => {
    const peer = connect(upstream.controlSocketPath);
    const end = () => {
      client.destroy();
      peer.destroy();
    };
    peer.on('error', end).once('close', end);
    client.on('error', end).once('close', end);
    forwardRewritingFirstLine(peer, client, rewrite.reply);
    forwardRewritingFirstLine(client, peer, rewrite.hello);
  });
  return host;
}

const unchanged: HelloRewrite = { hello: (hello) => hello, reply: (reply) => reply };

export function serveLiveHost(
  paths: BackgroundHostPaths,
  handlers: Readonly<Record<string, ControlHandler>>,
): Promise<ControlServer> {
  return serveLiveHostRewritingHello(paths, unchanged, handlers);
}

export async function serveLiveHostDroppingHello(paths: BackgroundHostPaths): Promise<void> {
  await serveLiveControlSocket(paths, (socket) => socket.once('data', () => socket.destroy()));
}
