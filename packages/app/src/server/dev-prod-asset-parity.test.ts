import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { OPENKNOWLEDGE_DIR } from '@inkeep/openknowledge-core';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { startLocalFolderHost } from '@inkeep/openknowledge-node-sqlite-host/local-folder';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { testAuthorityRegistryPath } from '../../../../test-support/server-authority-registry.test-helper.ts';

type Middleware = (req: unknown, res: unknown, next: () => void) => void;

interface Rig {
  readonly baseUrl: string;
  readonly stop: () => Promise<void>;
}

const COMPARED_HEADERS = [
  'content-type',
  'content-length',
  'content-disposition',
  'content-security-policy',
  'x-content-type-options',
  'accept-ranges',
  'cache-control',
] as const;

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02]);

function seedFixture(dir: string): void {
  mkdirSync(resolve(dir, OPENKNOWLEDGE_DIR), { recursive: true });
  writeFileSync(resolve(dir, OPENKNOWLEDGE_DIR, 'config.yml'), '', 'utf-8');
  writeFileSync(resolve(dir, OPENKNOWLEDGE_DIR, '.gitignore'), '', 'utf-8');
  writeFileSync(resolve(dir, 'note.md'), '# note\n', 'utf-8');
  writeFileSync(resolve(dir, 'photo.png'), PNG_BYTES);
  writeFileSync(resolve(dir, 'doc.pdf'), 'fake-pdf-bytes');
  writeFileSync(
    resolve(dir, 'diagram.svg'),
    '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
  );
  writeFileSync(resolve(dir, 'page.html'), '<p>sandboxed</p>');
  writeFileSync(resolve(dir, '.gitignore'), 'secret/\n');
  mkdirSync(resolve(dir, 'secret'), { recursive: true });
  writeFileSync(resolve(dir, 'secret', 'token.png'), 'sensitive-bytes');
  symlinkSync(resolve(dir, 'secret', 'token.png'), resolve(dir, 'looks-public.png'));
}

async function startDevRig(contentDir: string): Promise<Rig> {
  process.env.OK_TEST_CONTENT_DIR = contentDir;

  const { hocuspocusPlugin } = await import('./hocuspocus-plugin.ts?dev-prod-parity');
  const plugin = hocuspocusPlugin();

  const registered: Middleware[] = [];
  const listener: Server = createHttpServer((req, res) => {
    const run = (index: number): void => {
      const middleware = registered[index];
      if (middleware === undefined) {
        res.statusCode = 200;
        res.setHeader('Content-Type', 'text/html');
        res.end('<!-- spa fallback sentinel -->');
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

async function startProdRig(contentDir: string): Promise<Rig> {
  const host = await startLocalFolderHost({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir,
    brainDir: contentDir,
    stateRoot: join(contentDir, OPENKNOWLEDGE_DIR, 'local', 'test-runtime'),
    authorityRegistryPath: testAuthorityRegistryPath,
    host: '127.0.0.1',
    port: 0,
    idleShutdownMs: null,
  });
  return {
    baseUrl: `http://127.0.0.1:${host.port}`,
    stop: () => host.close(),
  };
}

function snapshot(response: Response): Record<string, string | null> {
  const headers: Record<string, string | null> = { status: String(response.status) };
  for (const name of COMPARED_HEADERS) headers[name] = response.headers.get(name);
  return headers;
}

describe('dev plugin and production serve content assets through the same store-backed layer', () => {
  let devDir: string;
  let prodDir: string;
  let dev: Rig;
  let prod: Rig;

  beforeAll(async () => {
    devDir = mkdtempSync(join(tmpdir(), 'ok-parity-dev-'));
    prodDir = mkdtempSync(join(tmpdir(), 'ok-parity-prod-'));
    seedFixture(devDir);
    seedFixture(prodDir);
    dev = await startDevRig(devDir);
    prod = await startProdRig(prodDir);
  }, 60_000);

  afterAll(async () => {
    await dev?.stop();
    await prod?.stop();
    rmSync(devDir, { recursive: true, force: true });
    rmSync(prodDir, { recursive: true, force: true });
  }, 60_000);

  test.each(['/photo.png', '/doc.pdf', '/diagram.svg', '/page.html'])(
    'dev and production emit identical headers for %s',
    async (path) => {
      const [devResponse, prodResponse] = await Promise.all([
        fetch(`${dev.baseUrl}${path}`),
        fetch(`${prod.baseUrl}${path}`),
      ]);
      const [devBody, prodBody] = await Promise.all([
        devResponse.arrayBuffer(),
        prodResponse.arrayBuffer(),
      ]);
      expect(prodResponse.status).toBe(200);
      expect(snapshot(devResponse)).toEqual(snapshot(prodResponse));
      expect(Buffer.from(devBody).equals(Buffer.from(prodBody))).toBe(true);
    },
  );

  test('dev and production answer a byte range identically', async () => {
    const headers = { Range: 'bytes=2-5' };
    const [devResponse, prodResponse] = await Promise.all([
      fetch(`${dev.baseUrl}/photo.png`, { headers }),
      fetch(`${prod.baseUrl}/photo.png`, { headers }),
    ]);
    const [devBody, prodBody] = await Promise.all([
      devResponse.arrayBuffer(),
      prodResponse.arrayBuffer(),
    ]);
    expect(prodResponse.status).toBe(206);
    expect(prodResponse.headers.get('content-range')).toBe(`bytes 2-5/${PNG_BYTES.byteLength}`);
    expect(devResponse.headers.get('content-range')).toBe(
      prodResponse.headers.get('content-range'),
    );
    expect(snapshot(devResponse)).toEqual(snapshot(prodResponse));
    expect(Buffer.from(devBody).equals(PNG_BYTES.subarray(2, 6))).toBe(true);
    expect(Buffer.from(devBody).equals(Buffer.from(prodBody))).toBe(true);
  });

  test('dev and production both refuse an ignored file reached through an in-root alias', async () => {
    const [devResponse, prodResponse] = await Promise.all([
      fetch(`${dev.baseUrl}/looks-public.png`),
      fetch(`${prod.baseUrl}/looks-public.png`),
    ]);
    const [devBody, prodBody] = await Promise.all([devResponse.text(), prodResponse.text()]);
    expect(prodResponse.status).toBe(404);
    expect(snapshot(devResponse)).toEqual(snapshot(prodResponse));
    expect(devBody).not.toContain('sensitive-bytes');
    expect(prodBody).not.toContain('sensitive-bytes');
  });

  test('dev and production fail closed identically on a missing asset', async () => {
    const [devResponse, prodResponse] = await Promise.all([
      fetch(`${dev.baseUrl}/absent.png`),
      fetch(`${prod.baseUrl}/absent.png`),
    ]);
    expect(prodResponse.status).toBe(404);
    expect(snapshot(devResponse)).toEqual(snapshot(prodResponse));
    expect(await devResponse.text()).not.toContain('spa fallback sentinel');
  });
});
