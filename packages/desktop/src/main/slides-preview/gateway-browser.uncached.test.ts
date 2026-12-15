import { once } from 'node:events';
import { mkdtemp, readdir } from 'node:fs/promises';
import { createServer, request, type Server } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, resolve as resolvePath } from 'node:path';
import { expect as browserExpect, chromium } from '@playwright/test';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { LocalSlidesRuntime } from '../cloud/local-deck.ts';
import { createLocalSlidevStarter } from '../cloud/local-slidev-starter.ts';
import { workspaceSlidevToolchain } from '../cloud/slidev-toolchain.test-helper.ts';
import { createPreviewGateway } from './gateway.ts';
import { type PreviewLease, PreviewManager } from './manager.ts';

async function listenOnLoopback(server: Server): Promise<number> {
  const listening = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  await listening;
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing loopback listener address');
  return address.port;
}
const source = (title: string, seq: number) => ({
  projectId: 'project-a',
  docId: 'doc-a',
  epoch: 'epoch-a',
  seq,
  name: 'deck',
  content: `---\nslides: true\ntheme: default\n---\n# ${title}\n\n![Pixel](/assets/pixel.png)\n\n$E = mc^2$\n\n\`\`\`mermaid\nflowchart LR\n A --> B\n\`\`\`\n\n---\n# Second\n`,
  assets: [
    {
      path: '/assets/pixel.png',
      mediaType: 'image/png',
      base64:
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jw1kAAAAASUVORK5CYII=',
    },
  ],
});
function get(
  port: number,
  host: string,
  path: string,
  method = 'GET',
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request(
      { hostname: '127.0.0.1', port, path, method, headers: { host } },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk) => chunks.push(chunk));
        response.on('end', () =>
          resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString() }),
        );
      },
    );
    req.on('error', reject);
    req.end();
  });
}
const unusedPreloadWarning =
  /^The resource \S+ was preloaded using link preload but not used within a few seconds from the window's load event\./;
const isUnusedPreloadWarning = (message: string) => unusedPreloadWarning.test(message);
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  const errors: unknown[] = [];
  for (const close of cleanup.splice(0).reverse()) {
    try {
      await close();
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length) throw new AggregateError(errors, 'Slidev browser fixture cleanup failed');
});

describe('browser console filter', () => {
  it("ignores only Chrome's unused-preload warning", () => {
    expect(
      isUnusedPreloadWarning(
        "The resource http://lease-a.preview.test:41234/assets/pixel.png was preloaded using link preload but not used within a few seconds from the window's load event. Please make sure it has an appropriate `as` value and it is preloaded intentionally.",
      ),
    ).toBe(true);
    expect(
      isUnusedPreloadWarning(
        "A preload for 'http://lease-a.preview.test:41234/assets/pixel.png' is found, but is not used because the request credentials mode does not match. Consider taking a look at crossorigin attribute.",
      ),
    ).toBe(false);
    expect(isUnusedPreloadWarning('[Vue warn]: Failed to resolve component: Mermaid')).toBe(false);
    expect(isUnusedPreloadWarning('404 /assets/pixel.png')).toBe(false);
  });
});

describe('real Slidev read-only gateway', () => {
  it('renders, updates and isolates viewer navigation without cookies, denies writes and closes revoked sockets', async () => {
    const leases = new Map<string, PreviewLease>();
    const app = createServer((req, res) => {
      const lease = leases.get(req.url ?? '');
      res.setHeader('content-type', 'text/html');
      res.end(
        `<iframe sandbox="allow-scripts allow-same-origin" width="1280" height="800" src="http://${lease?.hostname}${req.url === '/b' ? '/2' : '/1'}"></iframe>`,
      );
    });
    cleanup.push(async () => {
      app.closeAllConnections();
      await new Promise<void>((resolve) => app.close(() => resolve()));
    });
    const appPort = await listenOnLoopback(app);
    const previewSuffix = 'preview.test';
    let time = Date.now();
    const runtimes: LocalSlidesRuntime[] = [];
    const starter = createLocalSlidevStarter({
      toolchain: workspaceSlidevToolchain(),
      isPackaged: false,
      nodeExecutable: process.execPath,
    });
    const manager = new PreviewManager(
      previewSuffix,
      () => time,
      120_000,
      2,
      async (source) => {
        const runtime = await LocalSlidesRuntime.start(source, starter);
        runtimes.push(runtime);
        return runtime;
      },
    );
    const gateway = createPreviewGateway({
      manager,
      parentOrigin: `http://app.test:${appPort}`,
    });
    cleanup.push(() => gateway.close());
    const port = await listenOnLoopback(gateway.server);
    const initial = source('Initial', 1);
    initial.content = initial.content.replace(
      '$E = mc^2$\n\n```mermaid\nflowchart LR\n A --> B\n```\n\n',
      '',
    );
    await manager.publish(initial);
    const first = await manager.open('project-a', 'doc-a', 'alice');
    const second = await manager.open('project-a', 'doc-a', 'bob');
    leases.set('/a', first);
    leases.set('/b', second);
    const browser = await chromium.launch({
      args: [
        `--host-resolver-rules=MAP *.${previewSuffix} 127.0.0.1:${port}, MAP app.test 127.0.0.1`,
        '--no-proxy-server',
        '--test-third-party-cookie-phaseout',
      ],
    });
    cleanup.push(() => browser.close());
    const context = await browser.newContext();
    let a = await context.newPage();
    const cdp = await context.newCDPSession(a);
    await cdp.send('Network.enable');
    await cdp.send('Network.setCookieControls', {
      enableThirdPartyCookieRestriction: true,
      disableThirdPartyCookieMetadata: true,
      disableThirdPartyCookieHeuristics: true,
    });
    const errors: string[] = [];
    let mermaidEntry: string | undefined;
    const websocketMessages: string[] = [];
    a.on('websocket', (socket) => {
      socket.on('framereceived', (event) =>
        websocketMessages.push(`received ${String(event.payload).slice(0, 1500)}`),
      );
      socket.on('framesent', (event) =>
        websocketMessages.push(`sent ${String(event.payload).slice(0, 200)}`),
      );
      socket.on('socketerror', (error) => websocketMessages.push(`error ${error}`));
    });
    a.on('response', (answer) => {
      const path = new URL(answer.url()).pathname;
      if (path.endsWith('/mermaid/dist/mermaid.esm.mjs')) mermaidEntry = path;
      if (answer.status() >= 400)
        errors.push(`${answer.status()} ${new URL(answer.url()).pathname}`);
    });
    a.on('pageerror', (error) => errors.push(error.message));
    a.on('console', (message) => {
      if (message.type() === 'error' || message.type() === 'warning')
        errors.push(message.text().slice(0, 500));
    });
    await a.goto(`http://app.test:${appPort}/a`);
    try {
      await browserExpect(
        a.frameLocator('iframe').getByRole('heading', { name: 'Initial', exact: true }),
      ).toBeVisible({ timeout: 45_000 });
    } catch (error) {
      try {
        const directory = await mkdtemp(resolvePath(tmpdir(), 'ok-slidev-browser-failure-'));
        await a.screenshot({ path: resolvePath(directory, 'failed.png') });
      } catch (artifactError) {
        errors.push(`Screenshot unavailable: ${String(artifactError)}`);
      }
      throw new Error(
        JSON.stringify({
          errors: errors.slice(0, 5),
          text: await a.frames()[1].locator('body').textContent(),
          module: await a
            .frames()[1]
            .evaluate(async () =>
              (await (await fetch('/slides.md__slidev_1.md')).text()).slice(-5000),
            ),
          frames: a.frames().map((frame) => frame.url()),
        }),
        { cause: error },
      );
    }
    const image = a.frameLocator('iframe').getByAltText('Pixel');
    await browserExpect(image).toBeVisible();
    await browserExpect(image).toHaveJSProperty('naturalWidth', 1);
    await manager.publish(source('Initial', 2));
    await browserExpect(a.frameLocator('iframe').locator('.katex').first()).toBeVisible({
      timeout: 15_000,
    });
    try {
      await browserExpect(a.frameLocator('iframe').locator('.mermaid svg').first()).toBeVisible({
        timeout: 15_000,
      });
    } catch (error) {
      throw new Error(
        JSON.stringify({
          errors,
          html: await a.frames()[1].locator('body').innerHTML(),
          module: await a
            .frames()[1]
            .evaluate(async () =>
              (await (await fetch('/slides.md__slidev_1.md')).text()).slice(-7000),
            ),
        }),
        { cause: error },
      );
    }
    expect(mermaidEntry).toBeDefined();
    if (!mermaidEntry) throw new Error('The real Mermaid entry was not requested');
    const toolchainRequire = createRequire(
      import.meta.resolve('@inkeep/openknowledge-slidev-toolchain/package.json'),
    );
    const cliRequire = createRequire(toolchainRequire.resolve('@slidev/cli/package.json'));
    const clientRequire = createRequire(cliRequire.resolve('@slidev/client/package.json'));
    const mermaidRoot = dirname(clientRequire.resolve('mermaid/package.json'));
    const chunkDirectory = resolvePath(mermaidRoot, 'dist/chunks/mermaid.esm');
    const chunks = await readdir(chunkDirectory);
    expect(chunks.some((name) => /^elk-[\w-]+\.mjs$/.test(name))).toBe(false);
    const flowchart = chunks.find((name) => /^flowDiagram-[\w-]+\.mjs$/.test(name));
    if (!flowchart) throw new Error('The supported Mermaid flowchart renderer is absent');
    const diagramPath = `${mermaidEntry.slice(0, -'mermaid.esm.mjs'.length)}chunks/mermaid.esm/${flowchart}`;
    expect((await get(port, first.hostname, diagramPath)).status).toBe(200);
    expect(
      await a
        .frames()[1]
        .evaluate(`import(${JSON.stringify(diagramPath)}).then(module => typeof module.diagram)`),
    ).toBe('object');
    expect((await get(port, first.hostname, `${diagramPath}?raw`)).status).toBe(404);
    const packagePath = `${mermaidEntry.slice(0, -'dist/mermaid.esm.mjs'.length)}package.json`;
    expect((await get(port, first.hostname, packagePath)).status).toBe(404);
    const b = await context.newPage();
    await b.goto(`http://app.test:${appPort}/b`);
    try {
      await browserExpect(
        b.frameLocator('iframe').getByRole('heading', { name: 'Second', exact: true }),
      ).toBeVisible({ timeout: 45_000 });
    } catch (error) {
      throw new Error(
        JSON.stringify({
          state: manager.state(second.id, 'project-a', 'bob'),
          body: await b.frames()[1].locator('body').innerText(),
        }),
        { cause: error },
      );
    }
    await manager.publish(source('Updated by human', 3));
    try {
      await browserExpect(
        a.frameLocator('iframe').getByRole('heading', { name: 'Updated by human', exact: true }),
      ).toBeVisible({ timeout: 15_000 });
    } catch (error) {
      throw new Error(
        JSON.stringify({
          errors,
          websocketMessages,
          client: (
            await a.frames()[1].evaluate(async () => await (await fetch('/@vite/client')).text())
          ).match(/const (?:hmrPort|socketHost|wsToken).*$/gm),
        }),
        { cause: error },
      );
    }
    await manager.publish(source('Updated by agent', 4));
    expect(manager.state(first.id, 'project-a', 'alice')?.status).toBe('ready');
    await browserExpect(
      a.frameLocator('iframe').getByRole('heading', { name: 'Updated by agent', exact: true }),
    ).toBeVisible({ timeout: 15_000 });
    await browserExpect(
      b.frameLocator('iframe').getByRole('heading', { name: 'Second', exact: true }),
    ).toBeVisible({ timeout: 15_000 });
    expect(await context.cookies()).toEqual([]);
    expect(manager.renew(first.id, 'project-b', 'alice')).toBeUndefined();
    expect(manager.renew(first.id, 'project-a', 'bob')).toBeUndefined();
    expect((await get(port, `unknown.${previewSuffix}`, '/')).status).toBe(401);
    expect((await get(port, first.hostname, '/__mcp', 'POST')).status).toBe(405);
    expect((await get(port, first.hostname, '/__slidev/slides/1.json', 'POST')).status).toBe(405);
    expect(await get(port, first.hostname, '/@fs/etc/passwd')).toEqual({ status: 403, body: '' });
    expect(
      (await get(port, first.hostname, encodeURI(`/@fs${process.cwd()}/package.json`))).status,
    ).toBe(404);
    expect((await get(port, first.hostname, '/slides.md?raw')).status).toBe(404);
    expect((await get(port, first.hostname, '/control', 'POST')).status).toBe(405);
    await browserExpect(a.frameLocator('iframe').locator('.mermaid svg').first()).toBeVisible({
      timeout: 15_000,
    });
    expect(
      errors.filter((error) => !error.includes('favicon') && !isUnusedPreloadWarning(error)),
    ).toEqual([]);
    await a.close();
    const runtimeId = manager.state(first.id, 'project-a', 'alice')?.runtimeId;
    await runtimes[0].stop();
    expect(manager.state(first.id, 'project-a', 'alice')?.status).toBe('failed');
    const recovered = await manager.open('project-a', 'doc-a', 'alice', first.id);
    expect(recovered.hostname).toBe(first.hostname);
    expect(manager.state(first.id, 'project-a', 'alice')?.runtimeId).not.toBe(runtimeId);
    a = await context.newPage();
    a.on('pageerror', (error) => {
      throw error;
    });
    const recoveredCdp = await context.newCDPSession(a);
    await recoveredCdp.send('Network.enable');
    await recoveredCdp.send('Network.setCookieControls', {
      enableThirdPartyCookieRestriction: true,
      disableThirdPartyCookieMetadata: true,
      disableThirdPartyCookieHeuristics: true,
    });
    await a.goto(`http://app.test:${appPort}/a`);
    await browserExpect(
      a.frameLocator('iframe').getByRole('heading', { name: 'Updated by agent', exact: true }),
    ).toBeVisible({ timeout: 45_000 });
    const token = await a.frames()[1].evaluate(async () => {
      const text = await (await fetch('/@vite/client')).text();
      return /const wsToken = ["']([^"']+)/.exec(text)?.[1];
    });
    expect(
      token,
      JSON.stringify({
        state: manager.state(first.id, 'project-a', 'alice'),
        response: await get(port, first.hostname, '/@vite/client'),
      }),
    ).toBeTruthy();
    const socket = new WebSocket(`ws://127.0.0.1:${port}/?token=${token}`, 'vite-hmr', {
      headers: { host: first.hostname, origin: `http://${first.hostname}` },
    });
    await new Promise<void>((resolve, reject) => {
      socket.once('open', resolve);
      socket.once('error', reject);
    });
    const closed = new Promise<void>((resolve) => socket.once('close', () => resolve()));
    await browserExpect(a.frameLocator('iframe').locator('.mermaid svg').first()).toBeVisible({
      timeout: 15_000,
    });
    await manager.revoke('project-a', 'alice');
    await closed;
    expect((await get(port, first.hostname, '/')).status).toBe(401);
    expect((await get(port, second.hostname, '/')).status).toBe(200);
    time += 120_001;
    await manager.sweep();
    expect(manager.admit(second.hostname)).toBeUndefined();
  }, 120_000);
});
