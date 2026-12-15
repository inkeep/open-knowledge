import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { OPENKNOWLEDGE_DIR } from '@inkeep/openknowledge-core';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';

type Middleware = (req: unknown, res: unknown, next: () => void) => void;

const SPA_FALLBACK = '<!-- spa fallback sentinel -->';

interface Rig {
  readonly baseUrl: string;
  readonly stop: () => Promise<void>;
}

function seedFixture(dir: string): void {
  mkdirSync(resolve(dir, OPENKNOWLEDGE_DIR), { recursive: true });
  writeFileSync(resolve(dir, OPENKNOWLEDGE_DIR, 'config.yml'), '', 'utf-8');
  writeFileSync(resolve(dir, OPENKNOWLEDGE_DIR, '.gitignore'), '', 'utf-8');
  writeFileSync(resolve(dir, 'quartz-note.md'), '# Quartz note\n\nThe quartz crystal vibrates.\n');
}

async function startDevRig(contentDir: string): Promise<Rig> {
  process.env.OK_TEST_CONTENT_DIR = contentDir;

  const { hocuspocusPlugin } = await import('./hocuspocus-plugin.ts?dev-public-api-routing');
  const plugin = hocuspocusPlugin();

  const registered: Middleware[] = [];
  const listener: Server = createHttpServer((req, res) => {
    const run = (index: number): void => {
      const middleware = registered[index];
      if (middleware === undefined) {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'text/html');
        res.end(SPA_FALLBACK);
        return;
      }
      middleware(req, res, () => run(index + 1));
    };
    run(0);
  });
  const viteServerStub = {
    httpServer: listener,
    middlewares: {
      use: (fn: Middleware) => {
        registered.push(fn);
        return viteServerStub.middlewares;
      },
    },
  };

  // biome-ignore lint/suspicious/noExplicitAny: minimal ViteDevServer stub around a real HTTP listener
  await (plugin.configureServer as any).call(plugin, viteServerStub);

  await new Promise<void>((done) => listener.listen(0, '127.0.0.1', done));
  const { port } = listener.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    stop: async () => {
      listener.closeAllConnections();
      await new Promise<void>((done) => listener.close(() => done()));
      await plugin.buildEnd?.call(plugin as never);
      delete process.env.OK_TEST_CONTENT_DIR;
    },
  };
}

describe('the dev server routes the public API namespace to the server', () => {
  let contentDir: string;
  let dev: Rig;

  beforeAll(async () => {
    contentDir = mkdtempSync(join(tmpdir(), 'ok-dev-public-api-'));
    seedFixture(contentDir);
    dev = await startDevRig(contentDir);
  }, 60_000);

  afterAll(async () => {
    await dev?.stop();
    rmSync(contentDir, { recursive: true, force: true });
  }, 60_000);

  test('QUERY /v1/brains/local/search answers ranked results', async () => {
    await expect
      .poll(
        async () => {
          const response = await fetch(`${dev.baseUrl}/v1/brains/local/search`, {
            method: 'QUERY',
            headers: {
              'Content-Type': 'application/json',
              'openknowledge-connection-type': 'cli',
            },
            body: JSON.stringify({ query: 'quartz', intent: 'full_text' }),
          });
          expect(response.status).toBe(200);
          expect(response.headers.get('content-type')).toContain('application/json');
          const body = (await response.json()) as { items: Array<{ path?: string }> };
          return body.items.map((entry) => entry.path);
        },
        { timeout: 20_000, intervals: [100, 250, 500] },
      )
      .toContain('quartz-note.md');
  });

  test('GET /v1/brains/local/documents/content reads a document', async () => {
    const response = await fetch(
      `${dev.baseUrl}/v1/brains/local/documents/content?path=quartz-note.md`,
      { headers: { 'openknowledge-connection-type': 'cli' } },
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { document: { path: string }; content: string };
    expect(body.document.path).toBe('quartz-note.md');
    expect(body.content).toContain('The quartz crystal vibrates.');
  });

  test('GET /v1/openapi.json reaches the server rather than the content asset layer', async () => {
    const response = await fetch(`${dev.baseUrl}/v1/openapi.json`);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { openapi?: string };
    expect(body.openapi).toEqual(expect.any(String));
  });

  test('an unknown /v1 route answers the public API not-found envelope', async () => {
    const response = await fetch(`${dev.baseUrl}/v1/brains/local/no-such-route`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(response.status).toBe(404);
    expect(response.headers.get('content-type')).toContain('application/json');
    expect(await response.json()).toEqual({
      defined: false,
      code: 'NOT_FOUND',
      message: 'Route not found',
      data: { type: 'urn:openknowledge:error:not-found' },
    });
  });
});
