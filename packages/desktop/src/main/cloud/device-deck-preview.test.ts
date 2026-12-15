import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { APP_SHELL_ORIGIN } from '@inkeep/openknowledge-core';
import type { OkDesktopWindowKind } from '@inkeep/openknowledge-core/desktop-bridge';
import type { WindowView } from '@inkeep/openknowledge-core/shell-bridge';
import type {
  LocalSlidePreviewResult,
  SlidePreviewCopy,
} from '@inkeep/openknowledge-core/slides-preview';
import { expect, onTestFinished, test, vi } from 'vitest';
import { type AppWindowId, createAppWindowRegistry } from '../app-windows/registry.ts';
import type { DeviceBrainIdentity } from '../brain-opening/brain-opener.ts';
import { cloudBrainRef, localBrain } from '../landing/references.test-helper.ts';
import { createShellWindowStates } from '../window-states/window-states.ts';
import {
  type DeviceBrain,
  deckWith,
  deviceBrain,
  OTHER_PNG,
  PNG,
} from './device-brain.test-helper.ts';
import { gatewayResponse, localSlidesFixture } from './local-slides.test-helper.ts';
import { createLocalSlidevStarter } from './local-slidev-starter.ts';
import { presentationCopy, presentationWindow } from './presentation-window.test-helper.ts';
import { createShownCloudWindows } from './shown-cloud-windows.ts';
import { CloudSlidesCoordinator } from './slides.ts';
import { createCloudSlidesDispatch } from './slides-dispatch.ts';
import { slidevPluginToolchain } from './slidev-toolchain.ts';

vi.mock('electron', () => ({ ipcMain: {} }));

const DECK = deckWith('# Welcome\n\n---\n\n# Again');
const IMAGE_DECK = deckWith('# Welcome\n\n![Logo](./images/logo.png)');
const SETTLE_MS = 15_000;
const VERDICT_MARGIN_MS = 2_000;

function settleWithin(deadline: number): number {
  const left = deadline - Date.now();
  if (left <= 0) throw new Error('This test has no time left for its next settle wait');
  return Math.min(SETTLE_MS, left);
}

async function stubCompiler(): Promise<number> {
  const compiler = createServer((_request, response) => response.end('deck'));
  onTestFinished(() => new Promise<void>((resolve) => compiler.close(() => resolve())));
  await new Promise<void>((resolve) => compiler.listen(0, '127.0.0.1', resolve));
  const address = compiler.address();
  if (address === null || typeof address === 'string') throw new Error('Missing compiler port');
  return address.port;
}

async function deviceShell(
  brain: DeviceBrain,
  {
    account = () => null,
    origin = () => brain.origin,
  }: { account?: () => string | null; origin?: () => string | null } = {},
) {
  const windows = createAppWindowRegistry();
  const states = createShellWindowStates();
  const identity = { host: 'device', brainId: brain.brainId } as const;
  const noteBrains = new Map<AppWindowId, typeof identity>();
  const shown = createShownCloudWindows({
    windowByContents: windows.registry.byWebContents,
    view: (id) => states.window(id)?.view,
    showing: states.showing,
    noteBrain: (id) => noteBrains.get(id),
  });
  const deviceOrigin = (device: DeviceBrainIdentity) =>
    device.brainId === brain.brainId ? origin() : null;
  const slides = localSlidesFixture({ compilerPort: await stubCompiler(), account, deviceOrigin });
  onTestFinished(() => slides.service.close());
  const presentation = presentationWindow('about:blank');
  const coordinator = new CloudSlidesCoordinator({
    createWindow: presentation.createWindow,
    preview: (deck, command, owner, refusals) =>
      slides.service.request(deck, command, owner, { refusals }),
    deviceOrigin,
  });
  onTestFinished(() => coordinator.closeAll());
  const dispatch = createCloudSlidesDispatch({
    shown: shown.shown,
    account,
    onReport: states.onChange,
    preview: slides.service,
    open: (deck, documentId, copy) => coordinator.open(deck, documentId, copy),
  });
  let nextId = 10;
  const open = (kind: OkDesktopWindowKind, view: WindowView | null = null) => {
    const id = nextId++;
    const sender = Object.assign(new EventEmitter(), {
      id: id + 1000,
      mainFrame: { frameTreeNodeId: 1 },
      isDestroyed: () => false,
      getURL: () => `${APP_SHELL_ORIGIN}/`,
      send: () => {},
    });
    const window = windows.add({ id, webContents: sender, isDestroyed: () => false }, kind, null);
    const report = (next: WindowView) => states.report(window.id, { view: next, toasts: null });
    if (view !== null) report(view);
    if (kind === 'note') noteBrains.set(window.id, identity);
    const main = { sender, senderFrame: sender.mainFrame };
    const preview = async (
      command: Extract<Parameters<typeof dispatch>[1], { kind: 'preview' }>['command'],
    ): Promise<LocalSlidePreviewResult> => {
      const answer = await dispatch(main, { kind: 'preview', command });
      if (answer.kind !== 'preview') throw new Error('Expected a preview answer');
      return answer.result;
    };
    const present = (documentId: string, copy: SlidePreviewCopy = presentationCopy) =>
      dispatch(main, { kind: 'cloud-open', documentId, copy });
    return { main, report, preview, present };
  };
  const shows = { kind: 'brain', brain: identity, name: 'Notes' } as const;
  return { dispatch, slides, presentation, open, shows };
}

function presentedPage(presentation: ReturnType<typeof presentationWindow>): string {
  const url = presentation.contents.getURL();
  if (!url.startsWith('data:text/html')) throw new Error(`Expected the failure page, got ${url}`);
  return decodeURIComponent(url.split(',').slice(1).join(','));
}

function presentedDeck(presentation: ReturnType<typeof presentationWindow>): URL {
  const url = new URL(presentation.contents.getURL());
  if (!url.hostname.endsWith('.preview.localhost'))
    throw new Error(`Expected a gateway deck, got ${url.href}`);
  return url;
}

function sessionUrl(result: LocalSlidePreviewResult): URL {
  if (!result.ok || result.kind !== 'session')
    throw new Error(`Expected a preview session, got ${JSON.stringify(result)}`);
  return new URL(result.session.previewUrl);
}

async function compilerDirectory(start: ReturnType<typeof localSlidesFixture>['start']) {
  const [deckPath] = start.mock.lastCall ?? [];
  if (deckPath === undefined) throw new Error('The compiler was never started');
  return dirname(deckPath);
}

test.each(['main', 'note'] as const)(
  'a %s window showing a device brain previews its deck through the preview gateway with no Cloud account signed in',
  async (kind) => {
    const brain = await deviceBrain({ 'deck.md': DECK });
    const shell = await deviceShell(brain);
    const window = shell.open(kind, kind === 'main' ? shell.shows : null);
    const leaseId = 'a'.repeat(48);

    const previewUrl = sessionUrl(
      await window.preview({
        operation: 'open',
        viewerId: leaseId,
        documentId: await brain.documentId('deck.md'),
      }),
    );

    expect(previewUrl.hostname).toMatch(/\.preview\.localhost$/);
    expect(await window.preview({ operation: 'state', leaseId })).toMatchObject({
      ok: true,
      state: { status: 'ready' },
    });
    const served = await gatewayResponse(previewUrl);
    expect(served.statusCode).toBe(200);
    expect(served.headers['content-security-policy']).toContain(
      `frame-ancestors ${APP_SHELL_ORIGIN}`,
    );
    const directory = await compilerDirectory(shell.slides.start);
    expect(await readFile(join(directory, 'deck.md'), 'utf8')).toContain('# Welcome');
    expect(shell.slides.fetcher).not.toHaveBeenCalled();
  },
);

test('a device deck picks up a text edit and a replaced image on later state reads under the same lease', async ({
  task,
}) => {
  const deadline = Date.now() + task.timeout - VERDICT_MARGIN_MS;
  const brain = await deviceBrain({ 'deck.md': IMAGE_DECK, 'images/logo.png': PNG });
  const shell = await deviceShell(brain);
  const window = shell.open('main', shell.shows);
  const leaseId = 'b'.repeat(48);
  sessionUrl(
    await window.preview({
      operation: 'open',
      viewerId: leaseId,
      documentId: await brain.documentId('deck.md'),
    }),
  );
  const directory = await compilerDirectory(shell.slides.start);
  const compiled = (path: string) => readFile(join(directory, path));
  expect(await compiled('public/images/logo.png')).toEqual(PNG);

  await brain.write('deck.md', IMAGE_DECK.replace('# Welcome', '# Revised'));
  await expect
    .poll(
      async () => {
        expect(await window.preview({ operation: 'state', leaseId })).toMatchObject({ ok: true });
        return (await compiled('deck.md')).toString('utf8');
      },
      { timeout: settleWithin(deadline), interval: 250 },
    )
    .toContain('# Revised');

  await brain.write('images/logo.png', OTHER_PNG);
  await expect
    .poll(
      async () => {
        expect(await window.preview({ operation: 'state', leaseId })).toMatchObject({ ok: true });
        return compiled('public/images/logo.png');
      },
      { timeout: settleWithin(deadline), interval: 250 },
    )
    .toEqual(OTHER_PNG);
  expect(shell.slides.start).toHaveBeenCalledTimes(1);
});

const REFUSED_DECKS = [
  { feature: 'a custom Vue component', body: '<script setup>fetch("/secrets")</script>' },
  { feature: 'custom HTML', body: '<img src=x onerror=alert(1)>' },
  { feature: 'an npm dependency', frontmatter: 'addons: [evil]', body: '# Deck' },
  { feature: 'a code runner', body: '```ts {monaco}\nalert(1)\n```' },
  { feature: 'a src: import', body: '# One\n\n---\nsrc: other.md\n---\n' },
  { feature: 'a remote image', body: '![external](https://example.com/a.png)' },
] as const;

test('a device deck with a refused feature gets the diagnostic code the Cloud path gives for the same text', async () => {
  const decks = REFUSED_DECKS.map((deck, index) => ({
    ...deck,
    name: `refused-${index}`,
    content: `---\nslides: true\n${'frontmatter' in deck ? `${deck.frontmatter}\n` : ''}---\n\n${deck.body}\n`,
  }));
  const brain = await deviceBrain(
    Object.fromEntries(decks.map((deck) => [`${deck.name}.md`, deck.content])),
  );
  const shell = await deviceShell(brain);
  const window = shell.open('main', shell.shows);
  const codes = [];
  for (const [index, deck] of decks.entries()) {
    const cloud = localSlidesFixture({ account: () => 'account-a' });
    onTestFinished(() => cloud.service.close());
    cloud.snapshot.source.content = deck.content;
    cloud.snapshot.source.name = `${deck.name}.md`;
    const viewerId = String(index).repeat(48);
    const documentId = await brain.documentId(`${deck.name}.md`);
    const fromCloud = await cloud.service.request(
      cloud.spec,
      { operation: 'open', viewerId, documentId },
      'renderer:1',
    );
    const fromDevice = await window.preview({ operation: 'open', viewerId, documentId });
    codes.push({
      feature: deck.feature,
      cloud: fromCloud.ok ? 'admitted' : fromCloud.diagnostic.code,
      device: fromDevice.ok ? 'admitted' : fromDevice.diagnostic.code,
    });
  }
  expect(codes).toEqual([
    { feature: 'a custom Vue component', cloud: 'syntax', device: 'syntax' },
    { feature: 'custom HTML', cloud: 'syntax', device: 'syntax' },
    { feature: 'an npm dependency', cloud: 'frontmatter', device: 'frontmatter' },
    { feature: 'a code runner', cloud: 'syntax', device: 'syntax' },
    { feature: 'a src: import', cloud: 'frontmatter', device: 'frontmatter' },
    { feature: 'a remote image', cloud: 'asset', device: 'asset' },
  ]);
  expect(shell.slides.start).not.toHaveBeenCalled();
});

test('a device deck preview without the managed toolchain answers the toolchain diagnostic', async () => {
  const brain = await deviceBrain({ 'deck.md': DECK });
  const shell = await deviceShell(brain);
  const empty = await mkdtemp(join(tmpdir(), 'ok-no-slidev-toolchain-'));
  onTestFinished(() => rm(empty, { recursive: true, force: true }));
  shell.slides.start.mockImplementation(
    createLocalSlidevStarter({
      toolchain: slidevPluginToolchain({
        isPackaged: true,
        resourcesPath: empty,
        plugin: { payloadRoot: async () => join(empty, 'plugin'), suspect: async () => {} },
      }),
      isPackaged: true,
      nodeExecutable: process.execPath,
    }),
  );
  const window = shell.open('main', shell.shows);

  expect(
    await window.preview({
      operation: 'open',
      viewerId: 'c'.repeat(48),
      documentId: await brain.documentId('deck.md'),
    }),
  ).toMatchObject({ ok: false, diagnostic: { code: 'toolchain' } });
});

test('device and Cloud decks share one gateway listener and its two-deck capacity', async () => {
  const brain = await deviceBrain({ 'deck.md': DECK, 'second.md': DECK });
  const shell = await deviceShell(brain, { account: () => 'account-a' });
  shell.slides.fetcher.mockImplementation(async () => Response.json(shell.slides.snapshot));
  const window = shell.open('main', shell.shows);

  const cloudUrl = sessionUrl(
    await shell.slides.service.request(
      shell.slides.spec,
      {
        operation: 'open',
        viewerId: 'd'.repeat(48),
        documentId: await brain.documentId('deck.md'),
      },
      'renderer:cloud',
    ),
  );
  const deviceUrl = sessionUrl(
    await window.preview({
      operation: 'open',
      viewerId: 'e'.repeat(48),
      documentId: await brain.documentId('deck.md'),
    }),
  );

  expect(deviceUrl.port).toBe(cloudUrl.port);
  expect(deviceUrl.hostname).not.toBe(cloudUrl.hostname);
  expect(
    await window.preview({
      operation: 'open',
      viewerId: 'f'.repeat(48),
      documentId: await brain.documentId('second.md'),
    }),
  ).toMatchObject({ ok: false, diagnostic: { code: 'capacity' }, retryable: true });
});

test('a device lease answers only the window that opened it and is released when that window switches brains', async () => {
  const brain = await deviceBrain({ 'deck.md': DECK });
  const shell = await deviceShell(brain);
  const opener = shell.open('main', shell.shows);
  const other = shell.open('main', shell.shows);
  const leaseId = 'a'.repeat(48);
  const previewUrl = sessionUrl(
    await opener.preview({
      operation: 'open',
      viewerId: leaseId,
      documentId: await brain.documentId('deck.md'),
    }),
  );
  expect((await gatewayResponse(previewUrl)).statusCode).toBe(200);

  expect(await other.preview({ operation: 'state', leaseId })).toMatchObject({ ok: false });
  expect(await opener.preview({ operation: 'state', leaseId })).toMatchObject({ ok: true });

  opener.report({ kind: 'brain', brain: localBrain(9), name: 'Elsewhere' });
  await expect.poll(async () => (await gatewayResponse(previewUrl)).statusCode).toBe(401);
  expect(await opener.preview({ operation: 'state', leaseId })).toMatchObject({ ok: false });
});

test('switching a window from a device brain to a Cloud brain releases its device lease', async () => {
  const brain = await deviceBrain({ 'deck.md': DECK });
  const shell = await deviceShell(brain);
  const window = shell.open('main', shell.shows);
  const previewUrl = sessionUrl(
    await window.preview({
      operation: 'open',
      viewerId: 'b'.repeat(48),
      documentId: await brain.documentId('deck.md'),
    }),
  );

  window.report({ kind: 'brain', brain: cloudBrainRef(1), name: 'Cloud' });

  await expect.poll(async () => (await gatewayResponse(previewUrl)).statusCode).toBe(401);
});

test('a device brain whose server is not running yet keeps its preview retryable', async () => {
  const brain = await deviceBrain({ 'deck.md': DECK });
  const shell = await deviceShell(brain, { origin: () => null });
  const window = shell.open('main', shell.shows);

  expect(
    await window.preview({
      operation: 'open',
      viewerId: 'a'.repeat(48),
      documentId: await brain.documentId('deck.md'),
    }),
  ).toEqual({ ok: false, diagnostic: { code: 'runtime' }, retryable: true });
});

async function serverWithoutSlideRoutes(): Promise<string> {
  const server = createServer((_request, response) => {
    response.writeHead(404, { 'content-type': 'application/json' });
    response.end(
      JSON.stringify({
        defined: false,
        code: 'NOT_FOUND',
        message: 'Route not found',
        data: { type: 'urn:openknowledge:error:not-found' },
      }),
    );
  });
  onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('Missing server port');
  return `http://127.0.0.1:${address.port}`;
}

test('a device brain served by an older build without slide routes answers the outdated diagnostic and starts no compile', async () => {
  const brain = await deviceBrain({ 'deck.md': DECK });
  const origin = await serverWithoutSlideRoutes();
  const shell = await deviceShell(brain, { origin: () => origin });
  const window = shell.open('main', shell.shows);

  expect(
    await window.preview({
      operation: 'open',
      viewerId: 'a'.repeat(48),
      documentId: await brain.documentId('deck.md'),
    }),
  ).toEqual({ ok: false, diagnostic: { code: 'outdated' }, retryable: false });
  expect(shell.slides.start).not.toHaveBeenCalled();
});

test('a device deck presented from an older build server names the outdated server and where to restart it on the failure page', async () => {
  const brain = await deviceBrain({ 'deck.md': DECK });
  const origin = await serverWithoutSlideRoutes();
  const shell = await deviceShell(brain, { origin: () => origin });
  const window = shell.open('main', shell.shows);

  expect(await window.present(await brain.documentId('deck.md'))).toEqual({
    kind: 'open',
    ok: true,
  });

  const page = presentedPage(shell.presentation);
  expect(page).toContain(`<p>${presentationCopy.outdated}</p>`);
  expect(page).toContain(`<p>${presentationCopy.outdatedRestart}</p>`);
});

test('a deck the current brain server does not have is not taken for an outdated server', async () => {
  const brain = await deviceBrain({ 'deck.md': DECK });
  const shell = await deviceShell(brain);
  const window = shell.open('main', shell.shows);

  const answer = await window.preview({
    operation: 'open',
    viewerId: 'a'.repeat(48),
    documentId: randomUUID(),
  });

  expect(answer).toMatchObject({ ok: false, retryable: false });
  expect(answer).not.toMatchObject({ diagnostic: { code: 'outdated' } });
});

test.each([
  { title: 'a lone-file window', kind: 'lone-file', view: null, frame: 1 },
  { title: 'a terminal window', kind: 'terminal', view: null, frame: 1 },
  { title: 'a main window showing no brain', kind: 'main', view: null, frame: 1 },
  { title: 'a sub-frame of a device brain window', kind: 'main', view: 'brain', frame: 2 },
] as const)(
  '$title is refused a device deck preview and presentation',
  async ({ kind, view, frame }) => {
    const brain = await deviceBrain({ 'deck.md': DECK });
    const shell = await deviceShell(brain);
    const window = shell.open(kind, view === null ? null : shell.shows);
    const sender = { ...window.main, senderFrame: { frameTreeNodeId: frame } };

    const answer = await shell.dispatch(sender, {
      kind: 'preview',
      command: {
        operation: 'open',
        viewerId: 'a'.repeat(48),
        documentId: await brain.documentId('deck.md'),
      },
    });
    const presented = await shell.dispatch(sender, {
      kind: 'cloud-open',
      documentId: await brain.documentId('deck.md'),
      copy: presentationCopy,
    });

    expect(answer).toEqual({
      kind: 'preview',
      result: {
        ok: false,
        diagnostic: { code: frame === 1 ? 'runtime' : 'access' },
        retryable: false,
      },
    });
    expect(presented).toEqual({ kind: 'open', ok: false, reason: 'invalid-path' });
    expect(shell.presentation.createWindow).not.toHaveBeenCalled();
    expect(shell.slides.start).not.toHaveBeenCalled();
  },
);

test.each(['main', 'note'] as const)(
  'a %s window showing a device brain presents its deck in a contained presentation window with no Cloud account signed in',
  async (kind) => {
    const brain = await deviceBrain({ 'deck.md': DECK });
    const shell = await deviceShell(brain);
    const window = shell.open(kind, kind === 'main' ? shell.shows : null);

    expect(await window.present(await brain.documentId('deck.md'))).toEqual({
      kind: 'open',
      ok: true,
    });

    const presented = presentedDeck(shell.presentation);
    expect((await gatewayResponse(presented)).statusCode).toBe(200);
    const [partition] = shell.presentation.createWindow.mock.calls[0] ?? [];
    expect(partition).toBeTruthy();
    expect(partition?.startsWith('persist:')).toBe(false);
    for (const target of [`${brain.origin}/`, `${APP_SHELL_ORIGIN}/`, 'https://example.com/']) {
      const preventDefault = vi.fn();
      shell.presentation.contents.emit('will-navigate', { preventDefault }, target);
      expect(preventDefault).toHaveBeenCalled();
    }
    const nextSlide = vi.fn();
    shell.presentation.contents.emit(
      'will-navigate',
      { preventDefault: nextSlide },
      new URL('/2', presented).href,
    );
    expect(nextSlide).not.toHaveBeenCalled();
    const directory = await compilerDirectory(shell.slides.start);
    expect(await readFile(join(directory, 'deck.md'), 'utf8')).toContain('# Welcome');
    expect(shell.slides.fetcher).not.toHaveBeenCalled();
  },
);

test('a refused device deck shows the Cloud failure page with its reason, location and retry link', async () => {
  const brain = await deviceBrain({
    'deck.md': deckWith('# Welcome\n\n<img src=x onerror=alert(1)>'),
  });
  const shell = await deviceShell(brain);
  const window = shell.open('main', shell.shows);

  expect(await window.present(await brain.documentId('deck.md'))).toEqual({
    kind: 'open',
    ok: true,
  });

  const page = presentedPage(shell.presentation);
  expect(page).toContain(presentationCopy.unavailable);
  expect(page).toContain(presentationCopy.syntax);
  expect(page).toMatch(/Line \d+, column \d+/);
  expect(page).toContain(
    `<a href="https://ok-slidev-retry.invalid/">${presentationCopy.retry}</a>`,
  );
  expect(shell.slides.start).not.toHaveBeenCalled();
});

test('a device presentation refused for a missing image shows the deck once the image is written, without Try again', async () => {
  const brain = await deviceBrain({ 'deck.md': IMAGE_DECK });
  const shell = await deviceShell(brain);
  const window = shell.open('main', shell.shows);

  expect(await window.present(await brain.documentId('deck.md'))).toEqual({
    kind: 'open',
    ok: true,
  });
  expect(presentedPage(shell.presentation)).toContain(presentationCopy.asset);

  await brain.write('images/logo.png', PNG);
  await expect
    .poll(() => presentedDeck(shell.presentation).hostname, {
      timeout: SETTLE_MS,
      interval: 250,
    })
    .toMatch(/\.preview\.localhost$/);
  const directory = await compilerDirectory(shell.slides.start);
  expect(await readFile(join(directory, 'public/images/logo.png'))).toEqual(PNG);
});

test('a device deck presented without the managed toolchain names the missing toolchain on the failure page', async () => {
  const brain = await deviceBrain({ 'deck.md': DECK });
  const shell = await deviceShell(brain);
  const empty = await mkdtemp(join(tmpdir(), 'ok-no-slidev-toolchain-'));
  onTestFinished(() => rm(empty, { recursive: true, force: true }));
  shell.slides.start.mockImplementation(
    createLocalSlidevStarter({
      toolchain: slidevPluginToolchain({
        isPackaged: true,
        resourcesPath: empty,
        plugin: { payloadRoot: async () => join(empty, 'plugin'), suspect: async () => {} },
      }),
      isPackaged: true,
      nodeExecutable: process.execPath,
    }),
  );
  const window = shell.open('main', shell.shows);

  expect(await window.present(await brain.documentId('deck.md'))).toEqual({
    kind: 'open',
    ok: true,
  });

  const page = presentedPage(shell.presentation);
  expect(page).toContain(`<p>${presentationCopy.toolchain}</p>`);
  expect(page).toContain(presentationCopy.retry);
  expect(page).not.toContain(`${presentationCopy.outdatedRestart}`);
});

test.each([
  { away: 'hide', back: 'show' },
  { away: 'minimize', back: 'restore' },
] as const)(
  'a device presentation releases its lease on $away, reopens the deck on $back and releases it again when closed',
  async ({ away, back }) => {
    const brain = await deviceBrain({ 'deck.md': DECK });
    const shell = await deviceShell(brain);
    const window = shell.open('main', shell.shows);
    expect(await window.present(await brain.documentId('deck.md'))).toEqual({
      kind: 'open',
      ok: true,
    });
    const first = presentedDeck(shell.presentation);
    expect((await gatewayResponse(first)).statusCode).toBe(200);

    shell.presentation.window.emit(away);
    await expect.poll(async () => (await gatewayResponse(first)).statusCode).toBe(401);

    shell.presentation.window.emit(back);
    await expect
      .poll(
        () => {
          const url = shell.presentation.contents.getURL();
          return url.startsWith('http://') && new URL(url).host !== first.host;
        },
        { timeout: SETTLE_MS, interval: 100 },
      )
      .toBe(true);
    const reopened = presentedDeck(shell.presentation);
    expect((await gatewayResponse(reopened)).statusCode).toBe(200);

    shell.presentation.window.close();
    await expect.poll(async () => (await gatewayResponse(reopened)).statusCode).toBe(401);
  },
);

const REVISED_DECK = DECK.replace('# Welcome', '# Revised');

async function compiledDeck(start: ReturnType<typeof localSlidesFixture>['start']) {
  return readFile(join(await compilerDirectory(start), 'deck.md'), 'utf8');
}

test('a device editor preview follows its brain to a new server origin and picks up a later edit under the same lease', async () => {
  const brain = await deviceBrain({ 'deck.md': DECK });
  const shell = await deviceShell(brain);
  const window = shell.open('main', shell.shows);
  const leaseId = 'a'.repeat(48);
  sessionUrl(
    await window.preview({
      operation: 'open',
      viewerId: leaseId,
      documentId: await brain.documentId('deck.md'),
    }),
  );
  expect(await compiledDeck(shell.slides.start)).toContain('# Welcome');

  await brain.restartOnAnotherPort();
  await brain.write('deck.md', REVISED_DECK);

  await expect
    .poll(
      async () => {
        const answer = await window.preview({ operation: 'state', leaseId });
        return {
          stale: answer.ok && answer.kind === 'state' ? answer.state.stale : answer,
          revised: (await compiledDeck(shell.slides.start)).includes('# Revised'),
        };
      },
      { timeout: SETTLE_MS, interval: 250 },
    )
    .toEqual({ stale: false, revised: true });
});

test('an open device presentation follows its brain to a new server origin and picks up a later edit', async () => {
  const brain = await deviceBrain({ 'deck.md': DECK });
  const shell = await deviceShell(brain);
  const window = shell.open('main', shell.shows);
  expect(await window.present(await brain.documentId('deck.md'))).toEqual({
    kind: 'open',
    ok: true,
  });
  const presented = presentedDeck(shell.presentation);
  expect(await compiledDeck(shell.slides.start)).toContain('# Welcome');

  await brain.restartOnAnotherPort();
  await brain.write('deck.md', REVISED_DECK);

  await expect
    .poll(
      async () => ({
        title: shell.presentation.window.setTitle.mock.lastCall?.[0],
        revised: (await compiledDeck(shell.slides.start)).includes('# Revised'),
      }),
      { timeout: SETTLE_MS, interval: 250 },
    )
    .toEqual({ title: presentationCopy.title, revised: true });
  expect(presentedDeck(shell.presentation).origin).toBe(presented.origin);
});
