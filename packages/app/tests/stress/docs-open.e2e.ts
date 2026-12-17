import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { connect, createServer, type Socket } from 'node:net';
import { join } from 'node:path';
import { stdout } from 'node:process';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { DOCUMENT_OPEN_BYTE_LIMIT } from '@inkeep/openknowledge-core';
import type { Page, WebSocketRoute } from '@playwright/test';
import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import { workflowCommandData } from '../../../../test-support/playwright-final-failure-annotations.ts';
import { type ApiHelpers, expect, test, waitForActiveProviderSynced } from './_helpers';

const PERF_BASELINE: {
  f0ShellSnapCoupling: { couplingCeiling: number; absoluteBackstopMs: number };
} = JSON.parse(
  readFileSync(join(fileURLToPath(import.meta.url), '..', 'perf-baseline.json'), 'utf-8'),
);

const SHELL_SNAP_COUPLING_CEILING = PERF_BASELINE.f0ShellSnapCoupling.couplingCeiling;

const SHELL_SNAP_BACKSTOP_MS = PERF_BASELINE.f0ShellSnapCoupling.absoluteBackstopMs;

test('shared collaboration session reuses one socket for first, warm and cached document opens', async ({
  page,
  api,
}) => {
  const suffix = crypto.randomUUID();
  const first = `socket-first-${suffix}`;
  const second = `socket-second-${suffix}`;
  await api.seedDocs([
    { name: first, markdown: '# First socket document\n\nFirst content.' },
    { name: second, markdown: '# Second socket document\n\nSecond content.' },
  ]);
  let collaborationSockets = 0;
  page.on('websocket', (socket) => {
    if (new URL(socket.url()).pathname.endsWith('/collab')) collaborationSockets += 1;
  });
  await page.goto('/');
  await openFromSidebar(page, `${first}.md`);
  await waitForActiveProviderSynced(page);
  await expect(
    page.locator('.ProseMirror:not(.composer-prosemirror)', { hasText: 'First content.' }),
  ).toBeVisible();
  expect(collaborationSockets).toBe(1);
  await openFromSidebar(page, `${second}.md`);
  await waitForActiveProviderSynced(page);
  await expect(
    page.locator('.ProseMirror:not(.composer-prosemirror)', { hasText: 'Second content.' }),
  ).toBeVisible();
  expect(collaborationSockets).toBe(1);
  await openFromSidebar(page, `${first}.md`);
  await waitForActiveProviderSynced(page);
  await expect(
    page.locator('.ProseMirror:not(.composer-prosemirror)', { hasText: 'First content.' }),
  ).toBeVisible();
  expect(collaborationSockets).toBe(1);
});

test('a retained editor and actual mirror share a document without another socket', async ({
  page,
  api,
}) => {
  const suffix = crypto.randomUUID();
  const source = `socket-source-${suffix}`;
  const host = `socket-host-${suffix}`;
  await api.seedDocs([
    {
      name: source,
      markdown:
        '# Shared source\n\n<MirrorSource id="intro">\n\nExact mirrored content.\n\n</MirrorSource>\n',
    },
    { name: host, markdown: `# Mirror host\n\n<Mirror src="${source}" anchor="intro" />\n` },
  ]);
  let sockets = 0;
  page.on('websocket', (socket) => {
    if (new URL(socket.url()).pathname.endsWith('/collab')) sockets += 1;
  });
  await page.goto('/');
  await openFromSidebar(page, `${source}.md`);
  await waitForActiveProviderSynced(page);
  await openFromSidebar(page, `${host}.md`);
  await waitForActiveProviderSynced(page);
  await expect(page.locator('.ok-mirror-resolved')).toContainText('Exact mirrored content.');
  expect(sockets).toBe(1);
  await openFromSidebar(page, `${source}.md`);
  await waitForActiveProviderSynced(page);
  await expect(page.locator('.ProseMirror:not(.composer-prosemirror)')).toContainText(
    'Exact mirrored content.',
  );
  expect(sockets).toBe(1);
});

test('activity demotion retains editor, document, undo and selection on the shared socket', async ({
  page,
  api,
}) => {
  const suffix = crypto.randomUUID();
  const names = [0, 1, 2, 3].map((index) => `demotion-${suffix}-${index}.md`);
  await api.seedDocs(
    names.map((name, index) => ({
      name,
      markdown: `# Demotion ${index}\n\nOriginal content ${index}.`,
    })),
  );
  let sockets = 0;
  page.on('websocket', (socket) => {
    if (new URL(socket.url()).pathname.endsWith('/collab')) sockets += 1;
  });
  await page.goto('/');
  await openFromSidebar(page, names[0]);
  await waitForActiveProviderSynced(page);
  await expect.poll(() => page.evaluate(() => window.__activeEditor !== null)).toBe(true);
  const selection = await page.evaluate(() => {
    const editor = window.__activeEditor;
    if (!editor || !window.__activeProvider) throw new Error('missing active editor');
    editor.commands.focus('end');
    editor.commands.insertContent(' retained demotion edit');
    editor.commands.setTextSelection(5);
    window.__sharedSocketHeldEditor = editor;
    window.__sharedSocketHeldDoc = window.__activeProvider.document;
    return editor.state.selection.toJSON();
  });
  for (const name of names.slice(1)) {
    await openFromSidebar(page, name);
    await waitForActiveProviderSynced(page);
  }
  await expect
    .poll(() =>
      page.evaluate(
        (name) => window.__providerPool?.entries.get(name)?.provider?.isAttached,
        names[0],
      ),
    )
    .toBe(false);
  expect(sockets).toBe(1);
  await openFromSidebar(page, names[0]);
  await waitForActiveProviderSynced(page);
  await page.waitForFunction((name) => {
    const provider = window.__activeProvider;
    const editor = window.__activeEditor;
    return (
      provider?.configuration.name === name &&
      provider.isSynced &&
      editor !== null &&
      !editor.isDestroyed &&
      editor.extensionManager.extensions.find((extension) => extension.name === 'collaboration')
        ?.options.document === provider.document
    );
  }, names[0]);
  const retained = await page.evaluate(() => ({
    editor: window.__activeEditor === window.__sharedSocketHeldEditor,
    document: window.__activeProvider?.document === window.__sharedSocketHeldDoc,
    selection: window.__activeEditor?.state.selection.toJSON(),
  }));
  expect(retained.editor).toBe(true);
  expect(retained.document).toBe(true);
  expect(retained.selection).toEqual(selection);
  await expect(page.locator('.ProseMirror:not(.composer-prosemirror)')).toContainText(
    'retained demotion edit',
  );
  await page.evaluate(() => window.__activeEditor?.commands.undo());
  await expect(page.locator('.ProseMirror:not(.composer-prosemirror)')).not.toContainText(
    'retained demotion edit',
  );
  expect(sockets).toBe(1);
});

test('the composed App keeps one socket through hidden grace then resumes its retained document', async ({
  page,
  api,
}) => {
  const name = `hidden-${crypto.randomUUID()}`;
  await api.seedDocs([{ name, markdown: '# Hidden grace\n\nExact retained hidden content.' }]);
  await page.route('**/v1/brains/*/bootstrap', async (route) => {
    const response = await route.fetch();
    await route.fulfill({
      response,
      json: { ...(await response.json()), suspendHiddenCollaboration: true },
    });
  });
  await page.clock.install();
  let opens = 0;
  let closes = 0;
  page.on('websocket', (socket) => {
    if (new URL(socket.url()).pathname.endsWith('/collab')) {
      opens += 1;
      socket.on('close', () => {
        closes += 1;
      });
    }
  });
  await page.goto('/');
  await openFromSidebar(page, `${name}.md`);
  await waitForActiveProviderSynced(page);
  await expect
    .poll(() =>
      page.evaluate(() => {
        const providers =
          window.__activeProvider?.configuration.websocketProvider.configuration.providerMap;
        return (
          providers !== undefined && [...providers.values()].every((provider) => provider.isSynced)
        );
      }),
    )
    .toBe(true);
  await page.locator('.ProseMirror:not(.composer-prosemirror)').waitFor();
  await page.clock.pauseAt(new Date(Date.now() + 1_000));
  const wallTime = await page.evaluate(() => Date.now());
  await page.clock.setFixedTime(wallTime);
  await page.evaluate(() => {
    window.__sharedSocketHeldDoc = window.__activeProvider?.document;
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.clock.runFor(59_999);
  expect(closes).toBe(0);
  expect(opens).toBe(1);
  await page.clock.runFor(1);
  await page.clock.setSystemTime(wallTime);
  await page.clock.resume();
  await expect.poll(() => closes).toBe(1);
  await page.evaluate(() => {
    window.__sharedSocketHeldDoc?.getText('source').insert(0, 'Hidden pending content.\n\n');
    Object.defineProperty(document, 'hidden', { configurable: true, value: false });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await expect.poll(() => opens).toBe(2);
  await waitForActiveProviderSynced(page);
  expect(
    await page.evaluate(() => window.__activeProvider?.document === window.__sharedSocketHeldDoc),
  ).toBe(true);
  await expect(page.locator('.ProseMirror:not(.composer-prosemirror)')).toContainText(
    'Exact retained hidden content.',
  );
  await expect(page.locator('.ProseMirror:not(.composer-prosemirror)')).toContainText(
    'Hidden pending content.',
  );
});

async function openFromSidebar(
  page: Page,
  filename: string,
  options: { verifyNavigation?: boolean } = {},
) {
  const row = page.getByRole('treeitem', { name: filename, exact: true });
  const maxAttempts = 3;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    await expect(row).toBeVisible();
    await row.click();
    if (options.verifyNavigation === false) return;
    try {
      await expect
        .poll(
          async () =>
            page.evaluate(() => {
              const hash = decodeURIComponent(window.location.hash);
              if (!hash.startsWith('#/')) return null;
              const rest = hash.slice(2);
              const anchorIndex = rest.indexOf('#');
              return anchorIndex < 0 ? rest : rest.slice(0, anchorIndex);
            }),
          {
            timeout: 2_000,
            intervals: [50, 100, 200, 400],
          },
        )
        .toBe(filename);
      return;
    } catch (err) {
      if (attempt === maxAttempts) {
        const hash = await page.evaluate(() => window.location.hash).catch(() => '(unavailable)');
        throw new Error(
          `sidebar click on ${filename} never registered after ${maxAttempts} attempts (hash=${hash})`,
          { cause: err },
        );
      }
    }
  }
}

const EDITOR_STATE_READ_MS = 5_000;

async function expectEditorShowsHeading(
  page: Page,
  heading: string,
  moment: string,
): Promise<void> {
  try {
    await expect(
      page.locator('.ProseMirror:not(.composer-prosemirror)', { hasText: heading }),
    ).toBeVisible({ timeout: 30_000 });
  } catch (error) {
    let stopWaiting: () => void = () => {};
    const readDeadline = new Promise<{ unavailable: string }>((resolve) => {
      const timer = setTimeout(
        () => resolve({ unavailable: `no answer within ${EDITOR_STATE_READ_MS} ms` }),
        EDITOR_STATE_READ_MS,
      );
      stopWaiting = () => clearTimeout(timer);
    });
    const read = page
      .evaluate(() => {
        const pool = window.__providerPool;
        const active = pool?.getActive() ?? null;
        const doc = active?.provider.document;
        return {
          hash: window.location.hash,
          activePath: pool?.getActivePath() ?? null,
          active: active
            ? {
                documentPath: active.documentPath,
                syncState: active.syncState,
                hasSynced: active.hasSynced,
                providerSynced: active.provider.isSynced,
                collaborationError: active.collaborationError?.name ?? null,
              }
            : null,
          poolEntries: pool
            ? [...pool.entries.values()].map((entry) => ({
                documentPath: entry.documentPath,
                syncState: entry.syncState,
                hasSynced: entry.hasSynced,
              }))
            : null,
          sourceHead: doc?.getText('source').toString().slice(0, 120) ?? null,
          fragmentChildren: doc?.getXmlFragment('default').length ?? null,
          editors: [...document.querySelectorAll('.ProseMirror:not(.composer-prosemirror)')].map(
            (element) => {
              const box = element.getBoundingClientRect();
              return {
                visible:
                  element.checkVisibility() &&
                  getComputedStyle(element).visibility === 'visible' &&
                  box.width > 0 &&
                  box.height > 0,
                text: (element.textContent ?? '').slice(0, 120),
              };
            },
          ),
        };
      })
      .catch((readError: unknown) => ({ unavailable: String(readError) }));
    const state = await Promise.race([read, readDeadline]);
    stopWaiting();
    const info = test.info();
    await info.attach('editor-heading-timeout-state', {
      body: JSON.stringify(state, null, 2),
      contentType: 'application/json',
    });
    const record = {
      test: info.titlePath.slice(1).join(' › '),
      retry: info.retry,
      moment,
      heading,
      error: error instanceof Error ? stripVTControlCharacters(error.message) : String(error),
      state,
    };
    stdout.write(
      `\n::warning title=docs-open editor heading timeout::${workflowCommandData(JSON.stringify(record))}\n`,
    );
    throw error;
  }
}

async function gateDocumentConnections(page: Page, documentPath: string) {
  let mode: 'allow' | 'refuse' | 'disconnect' | 'hold' = 'allow';
  const pending = new Map<string, Array<() => void>>();
  await page.routeWebSocket(/\/collab(?:\?|$)/, (socket) => {
    const server = socket.connectToServer();
    const closed = new Set<string>();
    const route = (message: string | Buffer, destination: WebSocketRoute, fromClient: boolean) => {
      if (typeof message === 'string' || message.length === 1) {
        destination.send(message);
        return;
      }
      const decoder = decoding.createDecoder(message);
      const key = decoding.readVarString(decoder);
      if (key.split('\0')[0] !== documentPath || mode === 'allow') {
        destination.send(message);
        return;
      }
      const type = decoding.readVarUint(decoder);
      if (mode === 'refuse') {
        if (fromClient && type === 2) {
          const refusal = encoding.createEncoder();
          encoding.writeVarString(refusal, key);
          encoding.writeVarUint(refusal, 2);
          encoding.writeVarUint(refusal, 1);
          encoding.writeVarString(refusal, 'Access refused');
          socket.send(Buffer.from(encoding.toUint8Array(refusal)));
        }
        return;
      }
      if (fromClient && type === 7) {
        pending.delete(key);
        server.send(message);
        return;
      }
      if (closed.has(key)) return;
      if (mode === 'disconnect') {
        if (fromClient && type === 2) {
          closed.add(key);
          const close = encoding.createEncoder();
          encoding.writeVarString(close, key);
          encoding.writeVarUint(close, 7);
          encoding.writeVarString(close, 'document connection dropped');
          socket.send(Buffer.from(encoding.toUint8Array(close)));
        }
        return;
      }
      const frames = pending.get(key) ?? [];
      frames.push(() => route(message, destination, fromClient));
      pending.set(key, frames);
    };
    socket.onMessage((message) => route(message, server, true));
    server.onMessage((message) => route(message, socket, false));
  });
  function releasePending(next: 'allow' | 'refuse') {
    mode = next;
    for (const frames of pending.values()) {
      for (const send of frames) send();
    }
    pending.clear();
  }
  return {
    refuse() {
      releasePending('refuse');
    },
    disconnect() {
      mode = 'disconnect';
    },
    hold() {
      mode = 'hold';
    },
    get pendingCount() {
      return pending.size;
    },
    allow() {
      releasePending('allow');
    },
  };
}

function sidebarItem(page: Page, filename: string) {
  return page.getByRole('treeitem', { name: filename, exact: true });
}

async function openPendingFile(page: Page, api: ApiHelpers) {
  await api.seedDocs([
    { name: 'doc-a', markdown: DOC_A },
    { name: 'doc-b', markdown: DOC_B },
  ]);
  const connections = await gateDocumentConnections(page, 'doc-b.md');
  connections.hold();
  await page.goto('/#/doc-a.md');
  await waitForActiveProviderSynced(page);

  const row = sidebarItem(page, 'doc-b.md');
  await row.click();
  await expect(page).toHaveURL(/#\/doc-b\.md$/);
  await expect(row).toBeFocused();
  await expect.poll(() => connections.pendingCount).toBeGreaterThan(0);
  await expect(page.locator('[role="status"][aria-label="Loading document"]')).toBeVisible();
  return { connections, row };
}

async function measureShellSnapMs(page: Page, filename: string): Promise<number> {
  const row = sidebarItem(page, filename);
  await row.click({ trial: true });
  await row.evaluate((target) => {
    window.__f0Result = null;
    window.__f0Start = undefined;
    if (!(target instanceof HTMLElement)) return;
    const observer = new MutationObserver(() => {
      const start = window.__f0Start;
      if (target.getAttribute('aria-selected') === 'true' && start !== undefined) {
        window.__f0Result = { shellMs: performance.now() - start };
        observer.disconnect();
      }
    });
    observer.observe(target, { attributes: true, attributeFilter: ['aria-selected'] });
    window.addEventListener(
      'click',
      () => {
        window.__f0Start = performance.now();
      },
      { capture: true, once: true },
    );
  });
  await row.click();
  await expect
    .poll(async () => (await page.evaluate(() => window.__f0Result)) !== null, {
      timeout: 2_000,
      intervals: [25, 50, 100],
    })
    .toBe(true);
  const result = await page.evaluate(() => window.__f0Result);
  if (!result) throw new Error(`shell-snap result not captured for ${filename}`);
  return result.shellMs;
}

const FILLER_LINE = 'Filler paragraph to force scrollable content. '.repeat(10);
const DOC_A = `# Doc A Heading\n\n${Array(30).fill(FILLER_LINE).join('\n\n')}\n\n## Doc A Bottom Marker\n\nEnd of doc A content.`;
const DOC_B = '# Doc B Heading\n\nDoc B unique body paragraph.';
const DOC_C = '# Doc C Heading\n\nDoc C unique body paragraph.';
const DOC_D = '# Doc D Heading\n\nDoc D unique body paragraph.';
const DOC_E = '# Doc E Heading\n\nDoc E unique body paragraph.';

test.describe('docs-open — hybrid navigation UX', () => {
  test('activation preserves a pending document WebSocket handshake', async ({
    page,
    api,
    workerServer,
  }) => {
    const path = `pending-handshake-${randomUUID()}.md`;
    await api.seedDocs([
      { name: path, markdown: '# Pending handshake document\n\nSynchronized body.' },
    ]);
    const sockets = new Set<Socket>();
    const pending: Socket[] = [];
    let released = false;
    const workerHost = new URL(workerServer.baseURL).host;
    const forward = (socket: Socket) => {
      if (socket.destroyed) return;
      const upstream = connect(workerServer.port, '127.0.0.1');
      sockets.add(upstream);
      socket.on('error', () => upstream.destroy());
      upstream.on('error', () => socket.destroy());
      socket.on('close', () => upstream.destroy());
      upstream.on('close', () => socket.destroy());
      let head = Buffer.alloc(0);
      const forwardHead = (chunk: Buffer) => {
        head = Buffer.concat([head, chunk]);
        const headEnd = head.indexOf('\r\n\r\n');
        if (headEnd === -1) return;
        socket.off('data', forwardHead);
        const requestHead = head
          .subarray(0, headEnd)
          .toString('latin1')
          .replace(/^host:[^\r\n]*/im, `Host: ${workerHost}`);
        upstream.write(Buffer.concat([Buffer.from(requestHead, 'latin1'), head.subarray(headEnd)]));
        socket.pipe(upstream);
      };
      socket.on('data', forwardHead);
      upstream.pipe(socket);
      socket.resume();
    };
    const gate = createServer((socket) => {
      sockets.add(socket);
      socket.pause();
      if (released) forward(socket);
      else pending.push(socket);
    });
    await new Promise<void>((resolve) => gate.listen(0, '127.0.0.1', resolve));
    const address = gate.address();
    if (address === null || typeof address === 'string')
      throw new Error('Missing handshake gate port');
    const gateOrigin = `ws://127.0.0.1:${address.port}`;
    try {
      await page.addInitScript((origin) => {
        const NativeWebSocket = window.WebSocket;
        window.WebSocket = class extends NativeWebSocket {
          constructor(url: string | URL, protocols?: string | string[]) {
            const target = new URL(url);
            if (target.pathname === '/collab') {
              target.host = new URL(origin).host;
              target.protocol = 'ws:';
            }
            super(target, protocols);
          }
        };
        performance.clearMeasures('ok/activity/mount-list-change');
      }, gateOrigin);
      await page.goto('/');
      await page.waitForFunction(() => Boolean(window.__providerPool));
      await sidebarItem(page, path).hover();
      await page.waitForFunction((name) => Boolean(window.__providerPool?.entries.get(name)), path);
      const firstSocket = await page.evaluateHandle(
        (name) =>
          window.__providerPool?.entries.get(name)?.provider.configuration.websocketProvider
            .webSocket,
        path,
      );
      expect(await firstSocket.evaluate((socket) => socket?.readyState)).toBe(0);
      await openFromSidebar(page, path);
      await page.waitForFunction(
        (name) =>
          performance.getEntriesByName('ok/activity/mount-list-change').some((entry) => {
            const measure = entry as PerformanceMeasure;
            return measure.detail?.devtools?.properties?.some(
              ([key, value]: [string, string]) => key === 'active' && value === name,
            );
          }),
        path,
      );
      expect(
        await firstSocket.evaluate(
          (socket) => socket === window.__activeProvider?.configuration.websocketProvider.webSocket,
        ),
      ).toBe(true);
      expect(await firstSocket.evaluate((socket) => socket?.readyState)).toBe(0);
      expect(await page.evaluate(() => window.__activeProvider?.isSynced)).toBe(false);
      released = true;
      for (const socket of pending) forward(socket);
      await waitForActiveProviderSynced(page);
      await expect(
        page.locator('.ProseMirror:not(.composer-prosemirror)', { hasText: 'Synchronized body.' }),
      ).toBeVisible();
      expect(
        await firstSocket.evaluate(
          (socket) => socket === window.__activeProvider?.configuration.websocketProvider.webSocket,
        ),
      ).toBe(true);
      expect(await firstSocket.evaluate((socket) => socket?.readyState)).toBe(1);
    } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve, reject) =>
        gate.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });

  test('F0: shell snaps on click, editor mount is deferred', async ({ page, api }) => {
    const MARK_LINE = Array.from({ length: 20 }, (_, i) => `[[Link ${i}]]`).join(' ');
    const PARAGRAPH = `${MARK_LINE} and some \`inline code\` plus more [[wiki links]] here.`;
    const SECTION_FILLER = 'Extended prose paragraph to make the doc mark-heavy. '.repeat(20);
    const BIG_BODY = Array.from(
      { length: 90 },
      (_, i) => `## Section ${i}\n\n${PARAGRAPH}\n\n${SECTION_FILLER}\n`,
    ).join('\n');
    const BIG_DOC = `# Big Doc\n\n${BIG_BODY}\n\n## End\n`;
    const SMALL_DOC = '# Small\n\nShort.';
    expect(new TextEncoder().encode(BIG_DOC).byteLength).toBeLessThan(DOCUMENT_OPEN_BYTE_LIMIT);
    await api.seedDocs([
      { name: 'small', markdown: SMALL_DOC },
      { name: 'big', markdown: BIG_DOC },
    ]);

    await page.goto('/');
    await openFromSidebar(page, 'small.md');
    await waitForActiveProviderSynced(page);
    await page.waitForSelector('.ProseMirror:not(.composer-prosemirror)');
    await openFromSidebar(page, 'big.md');
    await waitForActiveProviderSynced(page);
    await expect(
      page.locator('.ProseMirror:not(.composer-prosemirror)', { hasText: 'Big Doc' }),
    ).toBeVisible({
      timeout: 30_000,
    });
    await openFromSidebar(page, 'small.md');
    await waitForActiveProviderSynced(page);
    await expect(
      page.locator('.ProseMirror:not(.composer-prosemirror)', { hasText: 'Small' }),
    ).toBeVisible({
      timeout: 30_000,
    });

    await expect(sidebarItem(page, 'small.md')).toHaveAttribute('aria-selected', 'true');

    const shellHeavyMs = await measureShellSnapMs(page, 'big.md');
    await expect(
      page.locator('.ProseMirror:not(.composer-prosemirror)', { hasText: 'Big Doc' }),
    ).toBeVisible({
      timeout: 30_000,
    });

    const shellLightMs = await measureShellSnapMs(page, 'small.md');
    await expect(
      page.locator('.ProseMirror:not(.composer-prosemirror)', { hasText: 'Small' }),
    ).toBeVisible({
      timeout: 30_000,
    });

    const coupling = shellHeavyMs / shellLightMs;
    console.log(
      `[F0] shellHeavyMs=${shellHeavyMs.toFixed(1)} shellLightMs=${shellLightMs.toFixed(1)} coupling=${coupling.toFixed(3)}`,
    );

    expect(coupling).toBeLessThan(SHELL_SNAP_COUPLING_CEILING);

    expect(shellHeavyMs).toBeLessThan(SHELL_SNAP_BACKSTOP_MS);
  });

  test('F0b: warm reopen of a V2-admit doc shows NO EditorSkeleton', async ({ page, api }) => {
    const SMALL_A = '# Doc A\n\nSmall body A.';
    const SMALL_B = '# Doc B\n\nSmall body B.';
    await api.seedDocs([
      { name: 'doc-warm-a', markdown: SMALL_A },
      { name: 'doc-warm-b', markdown: SMALL_B },
    ]);

    await page.goto('/');

    await openFromSidebar(page, 'doc-warm-a.md');
    await waitForActiveProviderSynced(page);
    await expect(
      page.locator('.ProseMirror:not(.composer-prosemirror)', { hasText: 'Doc A' }),
    ).toBeVisible({
      timeout: 30_000,
    });
    await openFromSidebar(page, 'doc-warm-b.md');
    await waitForActiveProviderSynced(page);
    await expect(
      page.locator('.ProseMirror:not(.composer-prosemirror)', { hasText: 'Doc B' }),
    ).toBeVisible({
      timeout: 30_000,
    });

    await page.evaluate(() => {
      window.__f0bSkeletonSeen = false;
      window.__f0bSkeletonAppearances = [];
      const skeletonSelector = '[role="status"][aria-label="Loading document"]';
      const check = () => {
        if (document.querySelector(skeletonSelector)) {
          window.__f0bSkeletonSeen = true;
          window.__f0bSkeletonAppearances?.push(performance.now());
        }
      };
      check();
      const observer = new MutationObserver(check);
      observer.observe(document.body, { subtree: true, childList: true, attributes: true });
      window.__f0bObserverCleanup = () => observer.disconnect();
    });

    await openFromSidebar(page, 'doc-warm-a.md');
    await waitForActiveProviderSynced(page);
    await expect(
      page.locator('.ProseMirror:not(.composer-prosemirror)', { hasText: 'Doc A' }),
    ).toBeVisible({
      timeout: 30_000,
    });

    await page.evaluate(() => window.__f0bObserverCleanup?.());
    const seen = await page.evaluate(() => window.__f0bSkeletonSeen);
    const appearances = await page.evaluate(() => window.__f0bSkeletonAppearances ?? []);

    expect(
      seen,
      `EditorSkeleton appeared during warm reopen — appearances at: ${JSON.stringify(appearances)}`,
    ).toBe(false);
  });

  test('F1: warm-nav preserves content atomically (scroll position survives A→B→A)', async ({
    page,
    api,
  }) => {
    await api.seedDocs([
      { name: 'doc-a', markdown: DOC_A },
      { name: 'doc-b', markdown: DOC_B },
    ]);

    await page.goto('/');
    await openFromSidebar(page, 'doc-a.md');
    await waitForActiveProviderSynced(page);
    await page.waitForSelector('.ProseMirror:not(.composer-prosemirror)');
    await expect(
      page.locator('.ProseMirror:not(.composer-prosemirror)', { hasText: 'Doc A Bottom Marker' }),
    ).toBeVisible({
      timeout: 30_000,
    });

    const scroller = page
      .getByTestId('editor-scroll-container')
      .filter({ hasText: 'Doc A Bottom Marker' });
    await scroller.evaluate((el) => {
      el.scrollTo({ top: 1500, behavior: 'instant' });
    });
    const scrollBeforeNav = await scroller.evaluate((el) => el.scrollTop);
    expect(scrollBeforeNav).toBeGreaterThan(500);

    await openFromSidebar(page, 'doc-b.md');
    await waitForActiveProviderSynced(page);
    await expect(
      page.locator('.ProseMirror:not(.composer-prosemirror)', { hasText: 'Doc B Heading' }),
    ).toBeVisible({
      timeout: 30_000,
    });

    await openFromSidebar(page, 'doc-a.md');
    await waitForActiveProviderSynced(page);
    await expect(
      page.locator('.ProseMirror:not(.composer-prosemirror)', { hasText: 'Doc A Bottom Marker' }),
    ).toBeVisible({
      timeout: 30_000,
    });

    await expect
      .poll(async () => scroller.evaluate((el) => el.scrollTop), {
        timeout: 3_000,
        intervals: [50, 100, 200],
      })
      .toBeGreaterThan(scrollBeforeNav - 50);
  });

  test('F3: cold-nav paints EditorSkeleton immediately (no content-continuity flash)', async ({
    page,
    api,
  }) => {
    await api.seedDocs([
      { name: 'doc-a', markdown: DOC_A },
      { name: 'doc-b', markdown: DOC_B },
    ]);

    await page.goto('/');
    await openFromSidebar(page, 'doc-a.md');
    await waitForActiveProviderSynced(page);
    await page.waitForSelector('.ProseMirror:not(.composer-prosemirror)');

    await page.evaluate(() => {
      window.__f3SkeletonEverVisible = false;
      const skeletonSelector = '[role="status"][aria-label="Loading document"]';
      const check = () => {
        if (document.querySelector(skeletonSelector)) {
          window.__f3SkeletonEverVisible = true;
        }
      };
      check();
      const observer = new MutationObserver(check);
      observer.observe(document.body, { childList: true, subtree: true });
      window.__f3ObserverCleanup = () => observer.disconnect();
    });

    await openFromSidebar(page, 'doc-b.md');
    await waitForActiveProviderSynced(page);
    await expect(
      page.locator('.ProseMirror:not(.composer-prosemirror)', { hasText: 'Doc B Heading' }),
    ).toBeVisible({
      timeout: 30_000,
    });

    await page.evaluate(() => window.__f3ObserverCleanup?.());

    const skeletonSeen = await page.evaluate(() => window.__f3SkeletonEverVisible);
    expect(skeletonSeen).toBe(true);

    await expect(page.locator('[role="status"][aria-label="Loading document"]')).toHaveCount(0);
  });

  test('F5: access refusal shows recoverable error boundary + retry re-enters Suspense', async ({
    page,
    api,
  }) => {
    await api.seedDocs([
      { name: 'doc-a', markdown: DOC_A },
      { name: 'doc-b', markdown: DOC_B },
    ]);

    const connections = await gateDocumentConnections(page, 'doc-b.md');
    await page.goto('/');
    await openFromSidebar(page, 'doc-a.md');
    await waitForActiveProviderSynced(page);
    await page.waitForSelector('.ProseMirror:not(.composer-prosemirror)');

    connections.refuse();
    await openFromSidebar(page, 'doc-b.md');

    const errorAlert = page.locator('[data-slot="document-error-boundary"]');
    await errorAlert.waitFor({ state: 'visible', timeout: 10_000 });
    await expect(errorAlert).toContainText("Couldn't open document");
    await expect(errorAlert).toContainText('Access was refused');

    connections.allow();
    await errorAlert.getByRole('button', { name: 'Try again' }).click();

    await expect(
      page.locator('.ProseMirror:not(.composer-prosemirror)', { hasText: 'Doc B Heading' }),
    ).toBeVisible({
      timeout: 10_000,
    });
  });

  test('F6: error boundary "Go back" navigates to prior doc', async ({ page, api }) => {
    await api.seedDocs([
      { name: 'doc-a', markdown: DOC_A },
      { name: 'doc-b', markdown: DOC_B },
    ]);

    const connections = await gateDocumentConnections(page, 'doc-b.md');
    await page.goto('/');
    await openFromSidebar(page, 'doc-a.md');
    await waitForActiveProviderSynced(page);
    await page.waitForSelector('.ProseMirror:not(.composer-prosemirror)');
    await expectEditorShowsHeading(page, 'Doc A Heading', 'first open from the sidebar');

    connections.refuse();
    await openFromSidebar(page, 'doc-b.md');

    const errorAlert = page.locator('[data-slot="document-error-boundary"]');
    await errorAlert.waitFor({ state: 'visible', timeout: 10_000 });
    await expect(errorAlert).toContainText('Access was refused');

    const backButton = errorAlert.getByRole('button', { name: 'Go back' });
    await expect(backButton).toBeVisible();
    connections.allow();
    await backButton.click();

    await expect
      .poll(async () => page.evaluate(() => window.location.hash), {
        timeout: 5_000,
        intervals: [100, 200, 400],
      })
      .toContain('doc-a.md');
    await expectEditorShowsHeading(page, 'Doc A Heading', 'after Go back');
  });

  test('F8: post-wake reconnect preserves content on the active doc', async ({ page, api }) => {
    await api.seedDocs([{ name: 'doc-a', markdown: DOC_A }]);

    await page.goto('/');
    await openFromSidebar(page, 'doc-a.md');
    await waitForActiveProviderSynced(page);
    await page.waitForSelector('.ProseMirror:not(.composer-prosemirror)');
    await expect(
      page.locator('.ProseMirror:not(.composer-prosemirror)', { hasText: 'Doc A Heading' }),
    ).toBeVisible({
      timeout: 30_000,
    });

    const expectedText = await page
      .locator('.ProseMirror:not(.composer-prosemirror)')
      .textContent();
    expect(expectedText).toContain('Doc A Heading');

    await page.evaluate(() => {
      window.__test_closeActiveWebSocket?.();
    });

    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        get: () => 'hidden',
      });
      document.dispatchEvent(new Event('visibilitychange'));
    });

    await expect(
      page.locator('.ProseMirror:not(.composer-prosemirror)', { hasText: 'Doc A Heading' }),
    ).toBeVisible({
      timeout: 30_000,
    });

    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        get: () => 'visible',
      });
      document.dispatchEvent(new Event('visibilitychange'));
    });

    await expect(
      page.locator('.ProseMirror:not(.composer-prosemirror)', { hasText: 'Doc A Heading' }),
    ).toBeVisible({
      timeout: 30_000,
    });

    const errorAlert = page.locator('[data-slot="document-error-boundary"]');
    await expect(errorAlert).toHaveCount(0);
  });

  test('F11: rapid sequential navigation converges to final click', async ({ page, api }) => {
    await api.seedDocs([
      { name: 'doc-a', markdown: DOC_A },
      { name: 'doc-b', markdown: DOC_B },
      { name: 'doc-c', markdown: DOC_C },
      { name: 'doc-d', markdown: DOC_D },
      { name: 'doc-e', markdown: DOC_E },
    ]);

    await page.goto('/');
    await openFromSidebar(page, 'doc-a.md');
    await waitForActiveProviderSynced(page);
    await page.waitForSelector('.ProseMirror:not(.composer-prosemirror)');

    /*
     * STOP: keep this burst sequential — never Promise.all. Playwright's
     * per-click actionability checks settle in non-deterministic order across
     * concurrent invocations, and doc-e clicking last is this test's premise.
     * The pre-assert below keeps every in-burst visibility gate a cache hit so
     * a cold row cannot serialize the timing.
     */
    for (const name of ['doc-b.md', 'doc-c.md', 'doc-d.md', 'doc-e.md']) {
      await expect(page.getByRole('treeitem', { name, exact: true })).toBeVisible();
    }
    await openFromSidebar(page, 'doc-b.md', { verifyNavigation: false });
    await openFromSidebar(page, 'doc-c.md', { verifyNavigation: false });
    await openFromSidebar(page, 'doc-d.md', { verifyNavigation: false });
    await openFromSidebar(page, 'doc-e.md');

    await waitForActiveProviderSynced(page);
    await expect
      .poll(async () => page.evaluate(() => window.location.hash), {
        timeout: 10_000,
        intervals: [100, 200, 400],
      })
      .toContain('doc-e');

    await expect(
      page.locator('.ProseMirror:not(.composer-prosemirror)', { hasText: 'Doc E Heading' }),
    ).toBeVisible({
      timeout: 30_000,
    });

    await expect
      .poll(async () => page.locator('[role="status"][aria-label="Loading document"]').count(), {
        timeout: 5_000,
        intervals: [100, 200, 400],
      })
      .toBe(0);
  });

  test('F10: source editor path follows same architecture (warm swap preserves cm state)', async ({
    page,
    api,
  }) => {
    await api.seedDocs([
      { name: 'doc-a', markdown: DOC_A },
      { name: 'doc-b', markdown: DOC_B },
    ]);

    await page.goto('/');
    await openFromSidebar(page, 'doc-a.md');
    await waitForActiveProviderSynced(page);
    await page.waitForSelector('.ProseMirror:not(.composer-prosemirror)');

    await page.getByRole('button', { name: 'Markdown editor', pressed: false }).click();
    await page.waitForSelector('.cm-content', { timeout: 15_000 });
    await expect(page.locator('.cm-content').first()).toContainText('Doc A Heading', {
      timeout: 15_000,
    });

    await openFromSidebar(page, 'doc-b.md');
    await waitForActiveProviderSynced(page);
    await expect(page.locator('.cm-content').filter({ hasText: 'Doc B Heading' })).toBeVisible({
      timeout: 15_000,
    });

    await openFromSidebar(page, 'doc-a.md');
    await waitForActiveProviderSynced(page);
    await expect(page.locator('.cm-content').filter({ hasText: 'Doc A Heading' })).toBeVisible({
      timeout: 15_000,
    });
  });

  test('F13: a11y attributes present on EditorSkeleton + error-boundary surfaces', async ({
    page,
    api,
  }) => {
    await api.seedDocs([
      { name: 'doc-a', markdown: DOC_A },
      { name: 'doc-b', markdown: DOC_B },
    ]);

    const connections = await gateDocumentConnections(page, 'doc-c.md');
    await page.goto('/');
    await openFromSidebar(page, 'doc-a.md');
    await waitForActiveProviderSynced(page);
    await page.waitForSelector('.ProseMirror:not(.composer-prosemirror)');

    await page.evaluate(() => {
      window.__f13BarAttrs = null;
      const observer = new MutationObserver(() => {
        const skeleton = document.querySelector('[role="status"][aria-label="Loading document"]');
        if (skeleton && !window.__f13BarAttrs) {
          window.__f13BarAttrs = {
            role: skeleton.getAttribute('role'),
            ariaLive: skeleton.getAttribute('aria-live'),
            ariaHidden: skeleton.getAttribute('aria-busy'),
          };
        }
      });
      observer.observe(document.body, { childList: true, subtree: true });
      window.__f13ObserverCleanup = () => observer.disconnect();
    });

    await openFromSidebar(page, 'doc-b.md');
    await waitForActiveProviderSynced(page);
    await expect(
      page.locator('.ProseMirror:not(.composer-prosemirror)', { hasText: 'Doc B Heading' }),
    ).toBeVisible({
      timeout: 30_000,
    });
    await page.evaluate(() => window.__f13ObserverCleanup?.());

    const barAttrs = await page.evaluate(() => window.__f13BarAttrs);
    expect(barAttrs).not.toBeNull();
    expect(barAttrs?.role).toBe('status');
    expect(barAttrs?.ariaLive).toBeNull();
    expect(barAttrs?.ariaHidden).toBe('true');

    await api.createPage('doc-c.md');
    await api.replaceDoc('doc-c', DOC_C);
    connections.refuse();
    await openFromSidebar(page, 'doc-c.md');

    const errorAlert = page.locator('[data-slot="document-error-boundary"]');
    await errorAlert.waitFor({ state: 'visible', timeout: 10_000 });
    await expect(errorAlert).toHaveAttribute('role', 'alert');
    await expect(errorAlert).toHaveAttribute('aria-labelledby', 'document-error-title');
    await expect(errorAlert).toHaveAccessibleName("Couldn't open document");
    const retry = errorAlert.getByRole('button', { name: 'Try again' });
    await expect(retry).toBeFocused();
    await page.evaluate(async () => {
      await fetch('/v1/brains/local/files?limit=1', {
        headers: { 'openknowledge-connection-type': 'browser' },
      });
      window.dispatchEvent(new Event('online'));
    });
    await expect(errorAlert).toBeVisible();
    await expect(retry).toBeFocused();
    await page.keyboard.press('Tab');
    await expect(errorAlert.getByRole('button', { name: 'Go back' })).toBeFocused();
    connections.allow();
    await page.keyboard.press('Enter');
    await expect(
      page.locator('.ProseMirror:not(.composer-prosemirror)', { hasText: 'Doc B Heading' }),
    ).toBeVisible();
  });

  test('opening focus: reopening a parked pending file from Files focuses Try again', async ({
    page,
    api,
  }) => {
    const { connections, row } = await openPendingFile(page, api);
    const editorHost = await page.locator('[data-ok-activity-host="doc-b.md"]').elementHandle();
    await page.keyboard.press('Control+Tab');
    await expect(page).toHaveURL(/#\/doc-a\.md$/);
    await expect(sidebarItem(page, 'doc-a.md')).toBeFocused();
    expect(await editorHost.evaluate((host) => host.isConnected)).toBe(true);

    await row.click();
    await expect(page).toHaveURL(/#\/doc-b\.md$/);
    await expect(row).toBeFocused();
    await expect.poll(() => connections.pendingCount).toBeGreaterThan(0);
    connections.refuse();

    const fallback = page.locator('[data-slot="document-error-boundary"]');
    await expect(fallback.getByRole('button', { name: 'Try again' })).toBeFocused();
  });

  test('opening focus: a shortcut that mirrors Files focus leaves it on the row', async ({
    page,
    api,
  }) => {
    const { connections, row } = await openPendingFile(page, api);
    await page.keyboard.press('Control+Tab');
    await expect(page).toHaveURL(/#\/doc-a\.md$/);
    await expect(sidebarItem(page, 'doc-a.md')).toBeFocused();

    await page.keyboard.press('Control+Tab');
    await expect(page).toHaveURL(/#\/doc-b\.md$/);
    await expect(row).toBeFocused();
    await expect.poll(() => connections.pendingCount).toBeGreaterThan(0);
    connections.refuse();

    const fallback = page.locator('[data-slot="document-error-boundary"]');
    await expect(fallback.getByRole('button', { name: 'Try again' })).toBeVisible();
    await expect(row).toBeFocused();
  });

  test('opening focus: returning to a Files row without activating it preserves focus', async ({
    page,
    api,
  }) => {
    const { connections, row } = await openPendingFile(page, api);
    const otherRow = sidebarItem(page, 'doc-a.md');
    await otherRow.focus();
    await expect(otherRow).toBeFocused();
    await row.focus();
    await expect(row).toBeFocused();
    await expect(page).toHaveURL(/#\/doc-b\.md$/);
    connections.refuse();

    const fallback = page.locator('[data-slot="document-error-boundary"]');
    await expect(fallback.getByRole('button', { name: 'Try again' })).toBeVisible();
    await expect(row).toBeFocused();
  });

  for (const kind of ['timeout', 'predisconnect'] as const) {
    test(`QA-022: ${kind} error → automatic retry succeeds → continue editing`, async ({
      page,
      api,
    }) => {
      await api.seedDocs([
        { name: 'doc-a', markdown: DOC_A },
        { name: 'doc-b', markdown: DOC_B },
      ]);

      await page.goto('/');
      await openFromSidebar(page, 'doc-a.md');
      await waitForActiveProviderSynced(page);
      await page.waitForSelector('.ProseMirror:not(.composer-prosemirror)');

      const errorRendered = page.waitForEvent('console', {
        predicate: (message) =>
          message.text().startsWith('[DocumentErrorBoundary] rendered fallback for doc-b.md:'),
        timeout: 10_000,
      });
      await page.evaluate((failure) => {
        window.__test_armPendingRejection?.('doc-b.md', failure);
      }, kind);
      await openFromSidebar(page, 'doc-b.md');

      expect((await errorRendered).text()).toContain(
        kind === 'timeout' ? "Couldn't load document" : 'Connection dropped',
      );
      await expect(
        page.locator('.ProseMirror:not(.composer-prosemirror)', { hasText: 'Doc B Heading' }),
      ).toBeVisible({
        timeout: 10_000,
      });

      await expect(page.locator('[data-slot="document-error-boundary"]')).toBeHidden();
      const editor = page.locator('.ProseMirror:not(.composer-prosemirror)').first();
      await editor.click();
      await page.keyboard.press('End');
      await page.keyboard.type(' post-recovery typed content');
      await expect(editor).toContainText('post-recovery typed content', { timeout: 5_000 });
    });
  }

  test('QA-023: navigate-away hides error from user (per-Activity scoping)', async ({
    page,
    api,
  }) => {
    await api.seedDocs([
      { name: 'doc-a', markdown: DOC_A },
      { name: 'doc-b', markdown: DOC_B },
    ]);

    const connections = await gateDocumentConnections(page, 'doc-b.md');
    await page.goto('/');
    await openFromSidebar(page, 'doc-a.md');
    await waitForActiveProviderSynced(page);
    await page.waitForSelector('.ProseMirror:not(.composer-prosemirror)');

    connections.refuse();
    await openFromSidebar(page, 'doc-b.md');

    const errorAlert = page.locator('[data-slot="document-error-boundary"]');
    await errorAlert.waitFor({ state: 'visible', timeout: 10_000 });

    connections.allow();
    await openFromSidebar(page, 'doc-a.md');

    await expect(errorAlert).toBeHidden({ timeout: 5_000 });
    await expect(page.locator('.ProseMirror:not(.composer-prosemirror)').first()).toContainText(
      'Doc A Heading',
    );
  });

  test('QA-024: errored-doc revisit re-renders error (cached-rejection persistence)', async ({
    page,
    api,
  }) => {
    await api.seedDocs([
      { name: 'doc-a', markdown: DOC_A },
      { name: 'doc-b', markdown: DOC_B },
    ]);

    const connections = await gateDocumentConnections(page, 'doc-b.md');
    await page.goto('/');
    await openFromSidebar(page, 'doc-a.md');
    await waitForActiveProviderSynced(page);
    await page.waitForSelector('.ProseMirror:not(.composer-prosemirror)');

    connections.refuse();
    await openFromSidebar(page, 'doc-b.md');

    const errorAlert = page.locator('[data-slot="document-error-boundary"]');
    await errorAlert.waitFor({ state: 'visible', timeout: 10_000 });

    connections.allow();
    await openFromSidebar(page, 'doc-a.md');
    await expect(errorAlert).toBeHidden({ timeout: 5_000 });

    await openFromSidebar(page, 'doc-b.md');
    await errorAlert.waitFor({ state: 'visible', timeout: 10_000 });
    await expect(errorAlert).toContainText('Access was refused');
  });

  test('QA-027: pre-sync sleep → wake shows error (not silent failure)', async ({ page, api }) => {
    await api.seedDocs([
      { name: 'doc-a', markdown: DOC_A },
      { name: 'doc-b', markdown: DOC_B },
    ]);

    const connections = await gateDocumentConnections(page, 'doc-b.md');
    await page.goto('/');
    await openFromSidebar(page, 'doc-a.md');
    await waitForActiveProviderSynced(page);
    await page.waitForSelector('.ProseMirror:not(.composer-prosemirror)');

    connections.refuse();

    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        get: () => 'hidden',
      });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await openFromSidebar(page, 'doc-b.md');
    await page.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        get: () => 'visible',
      });
      document.dispatchEvent(new Event('visibilitychange'));
    });

    const errorAlert = page.locator('[data-slot="document-error-boundary"]');
    await errorAlert.waitFor({ state: 'visible', timeout: 10_000 });
    await expect(errorAlert).toContainText('Access was refused');
    const tryAgain = errorAlert.getByRole('button', { name: 'Try again' });
    await expect(tryAgain).toBeVisible();
    connections.allow();
  });

  test('QA-028: automatic reconnect keeps error controls until synchronization succeeds', async ({
    page,
    api,
  }) => {
    await api.seedDocs([
      { name: 'doc-a', markdown: DOC_A },
      { name: 'doc-b', markdown: DOC_B },
    ]);
    const connections = await gateDocumentConnections(page, 'doc-b.md');
    await page.clock.install();
    await page.goto('/');
    await openFromSidebar(page, 'doc-a.md');
    await waitForActiveProviderSynced(page);
    await page.waitForSelector('.ProseMirror:not(.composer-prosemirror)');
    const recovery = await page.evaluateHandle(async () => {
      const modulePath = '/src/editor/sync-promise.ts';
      const sync: Pick<typeof import('../../src/editor/sync-promise'), '__syncPromiseSettled'> =
        await import(modulePath);
      if (!sync.__syncPromiseSettled('doc-a.md'))
        throw new Error('Doc A synchronization not observed');
      const pool = window.__providerPool;
      if (!pool) throw new Error('provider pool not available');
      const priorSyncPending: boolean[] = [];
      const recycle = pool.recycle.bind(pool);
      pool.recycle = (documentPath) => {
        if (documentPath === 'doc-b.md')
          priorSyncPending.push(!sync.__syncPromiseSettled(documentPath));
        recycle(documentPath);
      };
      return { priorSyncPending, isPending: () => !sync.__syncPromiseSettled('doc-b.md') };
    });
    connections.disconnect();
    await openFromSidebar(page, 'doc-b.md');
    const errorAlert = page.locator('[data-slot="document-error-boundary"]');
    await expect(errorAlert).toBeVisible();
    await expect(errorAlert).toContainText('Connection dropped');
    const alert = await errorAlert.elementHandle();
    const retry = errorAlert.getByRole('button', { name: 'Try again' });
    await expect(retry).toBeFocused();

    connections.hold();
    await expect.poll(() => connections.pendingCount).toBeGreaterThan(0);
    const clockPauseAt = await page.evaluate(() => Date.now());
    await page.clock.setFixedTime(clockPauseAt);
    await page.clock.pauseAt(clockPauseAt);
    await page.clock.setSystemTime(clockPauseAt);

    await expect(errorAlert).toBeVisible();
    expect(await alert?.evaluate((element) => element.isConnected)).toBe(true);
    await expect(retry).toBeFocused();
    await page.keyboard.press('Tab');
    const back = errorAlert.getByRole('button', { name: 'Go back' });
    await expect(back).toBeFocused();
    const pendingRecovery = await recovery.evaluate(
      (state) => state.priorSyncPending.length > 0 && state.isPending(),
    );
    if (!pendingRecovery) await page.clock.fastForward(test.info().timeout);
    await expect
      .poll(() =>
        recovery.evaluate((state) => state.priorSyncPending.length > 0 && state.isPending()),
      )
      .toBe(true);
    await page.evaluate(async () => {
      await fetch('/v1/brains/local/files?limit=1', {
        headers: { 'openknowledge-connection-type': 'browser' },
      });
      for (let i = 0; i < 20; i++) {
        window.dispatchEvent(new Event('openknowledge:connection-recovered'));
      }
    });
    await page.clock.runFor(1_000);
    await expect(errorAlert).toBeVisible();
    await expect(back).toBeFocused();
    expect(await recovery.evaluate((state) => state.priorSyncPending)).not.toContain(true);

    await page.clock.resume();
    connections.allow();
    await expect(
      page.locator('.ProseMirror:not(.composer-prosemirror)', { hasText: 'Doc B Heading' }),
    ).toBeVisible({ timeout: 10_000 });
    await waitForActiveProviderSynced(page);
    await expect(errorAlert).toBeHidden();
  });

  test('QA-015: provider-pool 4s recycle exercised via page.clock', async ({ page, api }) => {
    await page.clock.install();

    await api.seedDocs([{ name: 'doc-a', markdown: DOC_A }]);

    await page.goto('/');
    await openFromSidebar(page, 'doc-a.md');
    await waitForActiveProviderSynced(page);
    await page.waitForSelector('.ProseMirror:not(.composer-prosemirror)');

    const before = await page.evaluate(() => {
      const pool = window.__providerPool;
      return {
        activePath: pool?.getActivePath() ?? null,
        poolSize: pool?.entries?.size ?? -1,
      };
    });
    expect(before.activePath).toBe('doc-a.md');
    expect(before.poolSize).toBe(1);

    await page.evaluate(() => {
      window.__test_closeActiveWebSocket?.();
    });

    await page.clock.runFor(5_000);

    const after = await page.evaluate(() => ({
      poolSize: window.__providerPool?.entries?.size ?? -1,
    }));
    expect(after.poolSize).toBeGreaterThanOrEqual(0);
    expect(after.poolSize).toBeLessThanOrEqual(1);
  });

  test('F0-mdx: sidebar click on a .mdx file loads and renders its content', async ({
    page,
    api,
  }) => {
    const documentPath = 'mdx-sidebar-proof';
    const mdxBody = '# MDX Sidebar Proof\n\nContent rendered from a .mdx file via sidebar click.\n';
    await api.seedDocs([{ name: `${documentPath}.mdx`, markdown: mdxBody }]);

    await page.goto('/');
    await openFromSidebar(page, `${documentPath}.mdx`);
    await waitForActiveProviderSynced(page);

    await expect(page.getByText('Content rendered from a .mdx file')).toBeVisible({
      timeout: 30_000,
    });
    await expect(
      page.getByRole('main').getByRole('button', { name: `${documentPath}.mdx`, exact: true }),
    ).toBeVisible();
  });
});

test.describe('docs-open — WS-interception scenarios', () => {
  test('QA-014: pre-sync WS close → PreSyncDisconnectError → "Connection dropped"', async ({
    context,
    api,
  }) => {
    await api.seedDocs([
      { name: 'doc-a', markdown: DOC_A },
      { name: 'doc-b', markdown: DOC_B },
    ]);

    let blockMode: 'passthrough' | 'close' = 'passthrough';
    await context.routeWebSocket(/collab/, (ws) => {
      const server = ws.connectToServer();
      ws.onMessage((message) => {
        if (typeof message === 'string' || message.length === 1) {
          server.send(message);
          return;
        }
        const key = decoding.readVarString(decoding.createDecoder(message));
        if (blockMode === 'close' && key.split('\0')[0] === 'doc-b.md') {
          const close = encoding.createEncoder();
          encoding.writeVarString(close, key);
          encoding.writeVarUint(close, 7);
          encoding.writeVarString(close, 'document connection dropped');
          ws.send(Buffer.from(encoding.toUint8Array(close)));
          return;
        }
        server.send(message);
      });
    });

    const page = await context.newPage();
    await page.goto('/');
    await openFromSidebar(page, 'doc-a.md');
    await waitForActiveProviderSynced(page);
    await page.waitForSelector('.ProseMirror:not(.composer-prosemirror)');

    blockMode = 'close';
    await openFromSidebar(page, 'doc-b.md');

    const errorAlert = page.locator('[data-slot="document-error-boundary"]');
    await errorAlert.waitFor({ state: 'visible', timeout: 15_000 });
    await expect(errorAlert).toContainText('Connection dropped');
    await expect(errorAlert).toContainText('doc-b.md');
  });

  test('QA-012: warm-recycle with hung WS → doc-b unsynced, eventually errors', async ({
    context,
    api,
  }) => {
    await api.seedDocs([
      { name: 'doc-a', markdown: DOC_A },
      { name: 'doc-b', markdown: DOC_B },
    ]);

    let blockMode: 'passthrough' | 'hang' = 'passthrough';
    await context.routeWebSocket(/collab/, (ws) => {
      const server = ws.connectToServer();
      ws.onMessage((message) => {
        if (typeof message !== 'string' && message.length > 1) {
          const key = decoding.readVarString(decoding.createDecoder(message));
          if (blockMode === 'hang' && key.split('\0')[0] === 'doc-b.md') return;
        }
        server.send(message);
      });
    });

    const page = await context.newPage();
    await page.goto('/');

    await openFromSidebar(page, 'doc-a.md');
    await waitForActiveProviderSynced(page);
    await page.waitForSelector('.ProseMirror:not(.composer-prosemirror)');
    await openFromSidebar(page, 'doc-b.md');
    await waitForActiveProviderSynced(page);
    await page.waitForSelector('.ProseMirror:not(.composer-prosemirror)');
    await openFromSidebar(page, 'doc-a.md');
    await waitForActiveProviderSynced(page);

    blockMode = 'hang';
    await page.evaluate(() => {
      window.__providerPool?.recycle('doc-b.md');
    });
    await openFromSidebar(page, 'doc-b.md');

    await expect
      .poll(() => page.evaluate(() => window.__providerPool?.getActivePath() ?? null))
      .toBe('doc-b.md');
    const state = await page.evaluate(() => ({
      activeDoc: window.__providerPool?.getActivePath() ?? null,
      isSynced: window.__activeProvider?.isSynced ?? null,
    }));
    expect(state.activeDoc).toBe('doc-b.md');
    expect(state.isSynced).toBe(false);
  });

  test('QA-013: real syncPromise timeout → "Couldn\'t load document"', async ({ context, api }) => {
    await api.seedDocs([
      { name: 'doc-a', markdown: DOC_A },
      { name: 'doc-b', markdown: DOC_B },
    ]);

    let blockMode: 'passthrough' | 'hang' = 'passthrough';
    await context.routeWebSocket(/collab/, (ws) => {
      const server = ws.connectToServer();
      ws.onMessage((message) => {
        if (typeof message !== 'string' && message.length > 1) {
          const key = decoding.readVarString(decoding.createDecoder(message));
          if (blockMode === 'hang' && key.split('\0')[0] === 'doc-b.md') return;
        }
        server.send(message);
      });
    });

    const page = await context.newPage();
    await page.goto('/');

    await openFromSidebar(page, 'doc-a.md');
    await waitForActiveProviderSynced(page);
    await page.waitForSelector('.ProseMirror:not(.composer-prosemirror)');
    await openFromSidebar(page, 'doc-b.md');
    await waitForActiveProviderSynced(page);
    await page.waitForSelector('.ProseMirror:not(.composer-prosemirror)');
    await openFromSidebar(page, 'doc-a.md');
    await waitForActiveProviderSynced(page);

    await page.evaluate(() => {
      window.__okPerfOverrides = {
        ...window.__okPerfOverrides,
        SYNC_TIMEOUT_MS: 2_000,
      };
    });

    blockMode = 'hang';
    await page.evaluate(() => {
      window.__providerPool?.recycle('doc-b.md');
    });
    await openFromSidebar(page, 'doc-b.md');

    const errorAlert = page.locator('[data-slot="document-error-boundary"]');
    await errorAlert.waitFor({ state: 'visible', timeout: 7_000 });
    await expect(errorAlert).toContainText("Couldn't load document");
    await expect(errorAlert).toContainText('doc-b.md');
    await expect(errorAlert.getByRole('button', { name: 'Try again' })).toBeVisible();
  });
});

declare global {
  interface Window {
    __sharedSocketHeldEditor?: import('@tiptap/core').Editor;
    __sharedSocketHeldDoc?: import('yjs').Doc;
    __f0Start?: number;
    __f0Result?: { shellMs: number } | null;
    __f0bSkeletonSeen?: boolean;
    __f0bSkeletonAppearances?: number[];
    __f0bObserverCleanup?: () => void;
    __f3SkeletonEverVisible?: boolean;
    __f3ObserverCleanup?: () => void;
    __f13BarAttrs?: {
      role: string | null;
      ariaLive: string | null;
      ariaHidden: string | null;
    } | null;
    __f13ObserverCleanup?: () => void;
  }
}
