import { createServer, request as upstreamRequest } from 'node:http';
import { APP_SHELL_ORIGIN } from '@inkeep/openknowledge-core';
import { WebSocket, WebSocketServer } from 'ws';
import { getLogger } from '../desktop-logger.ts';
import type { PreviewManager } from './manager.ts';

const UNOCSS_STYLESHEET_PATHS = new Set([
  '/__uno.css',
  '/__uno_preflights.css',
  '/__uno_typography.css',
  '/__uno_shortcuts.css',
]);

function previewRefusal(raw: string): 'path' | 'query' | 'malformed' | undefined {
  try {
    if (!raw.startsWith('/') || raw.startsWith('//') || /[\\\r\n]/.test(raw)) return 'malformed';
    const url = new URL(raw, 'http://preview.invalid');
    const path = decodeURIComponent(url.pathname);
    if (/[\\\0]/.test(path)) return 'path';
    if (
      (path.startsWith('/__') && !UNOCSS_STYLESHEET_PATHS.has(path)) ||
      path.startsWith('/@slidev-monaco-types/') ||
      /(?:^|\/)(?:package\.json|vite\.config\.[^/]+)$/.test(path) ||
      path.endsWith('.map') ||
      (path.endsWith('.md') &&
        path !== '/@slidev/title-renderer.md' &&
        (!/__slidev_\d+\.md$/.test(path) || /^\/@[^/]*\//.test(path)))
    )
      return 'path';
    if (
      ['raw', 'url', 'monaco-types'].some((key) => url.searchParams.has(key)) ||
      (path.endsWith('.md') &&
        [...url.searchParams.keys()].some((key) => key !== 'import' && key !== 't'))
    )
      return 'query';
    return undefined;
  } catch {
    return 'malformed';
  }
}

const UPSTREAM_LOG_INTERVAL_MS = 10_000;

export function createPreviewGateway(options: { manager: PreviewManager; parentOrigin: string }) {
  const { manager } = options;
  const parent = new URL(options.parentOrigin);
  if (
    options.parentOrigin !== APP_SHELL_ORIGIN &&
    (parent.origin !== options.parentOrigin || !/^https?:\/\/[a-z0-9.[\]:-]+$/.test(parent.origin))
  )
    throw new Error('Invalid parent origin');
  const logged = new Map<string, number>();
  const logUpstream = (event: string, fields: Record<string, unknown>, message: string) => {
    const key = JSON.stringify([
      event,
      fields.status ?? null,
      fields.cause ?? null,
      fields.path ?? null,
      fields.message ?? null,
    ]);
    const now = Date.now();
    if (now - (logged.get(key) ?? Number.NEGATIVE_INFINITY) < UPSTREAM_LOG_INTERVAL_MS) return;
    if (logged.size >= 256) logged.clear();
    logged.set(key, now);
    getLogger('cloud-slides').warn({ event, ...fields }, message);
  };
  const websocket = new WebSocketServer({ noServer: true, maxPayload: 1024 });
  const server = createServer(async (request, response) => {
    response.setHeader('cache-control', 'no-store');
    response.setHeader('referrer-policy', 'no-referrer');
    response.setHeader('x-content-type-options', 'nosniff');
    const host = request.headers.host ?? '';
    const admission = manager.admit(host);
    if (!admission) {
      response.writeHead(401).end();
      return;
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      response.writeHead(405).end();
      return;
    }
    const url = request.url ?? '/';
    if (!url.startsWith('/') || url.startsWith('//') || /[\\\r\n]/.test(url)) {
      response.writeHead(400).end();
      return;
    }
    const refusal = previewRefusal(url);
    if (refusal) {
      logUpstream(
        'cloud.slides.gateway.refused',
        { status: 404, cause: refusal, path: url.split('?')[0]?.slice(0, 256) },
        'Preview gateway refused a request path',
      );
      response.writeHead(404).end();
      return;
    }
    response.setHeader(
      'content-security-policy',
      "default-src 'self'; script-src 'self'; worker-src 'self' blob:; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-src 'none'; frame-ancestors " +
        options.parentOrigin,
    );
    const upstream = upstreamRequest(
      {
        hostname: '127.0.0.1',
        port: admission.port,
        path: url,
        method: request.method,
        headers: {
          accept: request.headers.accept ?? '*/*',
          'openknowledge-slidev-compiler': admission.token,
        },
      },
      (answer) => {
        const live = manager.admit(host);
        if (!live) {
          answer.destroy();
          response.writeHead(401).end();
          return;
        }
        response.statusCode = answer.statusCode ?? 502;
        if (response.statusCode >= 400) {
          logUpstream(
            'cloud.slides.upstream.status',
            { status: response.statusCode, path: url.split('?')[0]?.slice(0, 256) },
            'Preview compiler answered with an error status',
          );
          answer.resume();
          response.end();
          return;
        }
        for (const name of ['content-type', 'content-length']) {
          const value = answer.headers[name];
          if (value !== undefined) response.setHeader(name, value);
        }
        answer.pipe(response);
      },
    );
    upstream.on('error', (err) => {
      logUpstream(
        'cloud.slides.upstream.failed',
        { path: url.split('?')[0]?.slice(0, 256), err },
        'Preview compiler request failed',
      );
      if (!response.headersSent) response.writeHead(502);
      response.end();
    });
    request.once('aborted', () => upstream.destroy());
    upstream.end();
  });
  server.on('upgrade', (request, socket, head) => {
    const admission = manager.admit(request.headers.host ?? '');
    let url: URL;
    try {
      const raw = request.url ?? '/';
      if (!raw.startsWith('/') || raw.startsWith('//') || /[\\\r\n]/.test(raw)) throw new Error();
      url = new URL(raw, 'http://private.invalid');
    } catch {
      socket.destroy();
      return;
    }
    if (
      !admission ||
      url.pathname !== '/' ||
      [...url.searchParams.keys()].some((key) => key !== 'token') ||
      request.headers['sec-websocket-protocol'] !== 'vite-hmr' ||
      (request.headers.origin !== `http://${admission.lease.hostname}` &&
        request.headers.origin !== `https://${admission.lease.hostname}`)
    ) {
      socket.destroy();
      return;
    }
    websocket.handleUpgrade(request, socket, head, (downstream) => {
      manager.trackSocket(admission.lease.id, downstream);
      const upstream = new WebSocket(
        `ws://127.0.0.1:${admission.port}${request.url ?? '/'}`,
        'vite-hmr',
        { headers: { 'openknowledge-slidev-compiler': admission.token } },
      );
      manager.trackSocket(admission.lease.id, upstream);
      const failed = (err: Error) => {
        getLogger('cloud-slides').warn(
          { event: 'cloud.slides.websocket.failed', err },
          'Preview WebSocket failed',
        );
        downstream.terminate();
        upstream.terminate();
      };
      downstream.on('error', failed);
      upstream.on('error', failed);
      downstream.on('message', (data, binary) => {
        if (binary || Buffer.byteLength(data.toString()) > 1024) {
          downstream.close(1008);
          return;
        }
        try {
          const value: unknown = JSON.parse(data.toString());
          if (value && typeof value === 'object' && 'type' in value && value.type === 'custom') {
            if (
              'event' in value &&
              value.event === 'unocss:hmr' &&
              'data' in value &&
              Array.isArray(value.data) &&
              Object.keys(value).length === 3 &&
              value.data.length <= 4 &&
              value.data.every((layer) =>
                ['preflights', 'typography', 'shortcuts', '__ALL__'].includes(layer),
              ) &&
              upstream.readyState === WebSocket.OPEN
            )
              upstream.send(JSON.stringify(value));
            return;
          }
          if (
            !value ||
            typeof value !== 'object' ||
            !('type' in value) ||
            value.type !== 'ping' ||
            Object.keys(value).length !== 1
          ) {
            downstream.close(1008);
            return;
          }
          if (upstream.readyState === WebSocket.OPEN) upstream.send('{"type":"ping"}');
        } catch {
          downstream.close(1008);
        }
      });
      upstream.on('message', (data, binary) => {
        if (binary || downstream.readyState !== WebSocket.OPEN) return;
        let value: unknown;
        try {
          value = JSON.parse(data.toString());
        } catch {
          downstream.close(1008);
          return;
        }
        if (value && typeof value === 'object' && 'type' in value && value.type === 'error') {
          const reported =
            'err' in value && value.err && typeof value.err === 'object' ? value.err : {};
          logUpstream(
            'cloud.slides.compile.failed',
            {
              message:
                'message' in reported ? String(reported.message).slice(0, 500) : 'no message',
            },
            'Preview compiler reported an error',
          );
          downstream.send(
            JSON.stringify({
              type: 'error',
              err: { message: 'Slide preview unavailable', stack: '', plugin: 'ok-slide-preview' },
            }),
          );
          return;
        }
        if (
          value &&
          typeof value === 'object' &&
          'type' in value &&
          (['connected', 'update', 'full-reload', 'prune', 'error', 'pong'].includes(
            String(value.type),
          ) ||
            (value.type === 'custom' &&
              'event' in value &&
              ['unocss:hmr', 'file-changed'].includes(String(value.event))))
        )
          downstream.send(data.toString());
      });
      downstream.once('close', () => upstream.terminate());
      upstream.once('close', () => downstream.close());
    });
  });
  return {
    server,
    async close() {
      try {
        await manager.stop();
      } finally {
        for (const client of websocket.clients) client.terminate();
        websocket.close();
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    },
  };
}
