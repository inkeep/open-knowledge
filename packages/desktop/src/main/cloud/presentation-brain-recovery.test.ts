import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DeviceBrainIdSchema } from '@inkeep/openknowledge-core/names';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import {
  type LocalFolderHost,
  startLocalFolderHost,
} from '@inkeep/openknowledge-node-sqlite-host/local-folder';
import { expect, onTestFinished, test, vi } from 'vitest';
import type { BrainServerStartResult } from '../background/client/brain-server.ts';
import type { ShellWindowMain } from '../window-states/install.ts';
import {
  installWithStandIns,
  type PendingStart,
  readyReply,
} from '../window-states/shell-window-main.test-helper.ts';
import { deckWith, documentIdAt } from './device-brain.test-helper.ts';
import { localSlidesFixture } from './local-slides.test-helper.ts';
import { presentationCopy, presentationWindow } from './presentation-window.test-helper.ts';
import { CloudSlidesCoordinator } from './slides.ts';

vi.mock('electron', () => ({ ipcMain: {} }));

const STALE_WINDOW_MS = 30_000;
const SETTLE_MS = 15_000;
const RETRY_URL = 'https://ok-slidev-retry.invalid/';
const CRASH_LOOP: BrainServerStartResult = {
  kind: 'failed',
  failure: { kind: 'crash-loop', message: 'the brain server keeps exiting', retryInMs: 0 },
};

async function stubCompiler(): Promise<number> {
  const compiler = createServer((_request, response) => response.end('deck'));
  onTestFinished(() => new Promise<void>((resolve) => compiler.close(() => resolve())));
  await new Promise<void>((resolve) => compiler.listen(0, '127.0.0.1', resolve));
  const address = compiler.address();
  if (address === null || typeof address === 'string') throw new Error('Missing compiler port');
  return address.port;
}

async function holdPort(port: number): Promise<void> {
  const hold = createNetServer((socket) => socket.destroy());
  onTestFinished(() => new Promise<void>((resolve) => hold.close(() => resolve())));
  await new Promise<void>((resolve, reject) => {
    hold.once('error', reject);
    hold.listen(port, '127.0.0.1', resolve);
  });
}

async function restartableBrain() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-presented-recovery-')));
  const folder = join(root, 'notes');
  const write = async (path: string, bytes: string) => {
    await mkdir(dirname(join(folder, path)), { recursive: true });
    await writeFile(join(folder, path), bytes);
  };
  let host: LocalFolderHost | null = null;
  onTestFinished(async () => {
    try {
      await host?.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
  await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  await write('.openknowledge/config.yml', '');
  await write('deck.md', deckWith('# Welcome\n\n---\n\n# Again'));
  const start = async () => {
    host = await startLocalFolderHost({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      contentDir: folder,
      stateRoot: join(root, 'state'),
      authorityRegistryPath: join(root, 'authority', 'registry.sqlite'),
      skillsHome: join(root, 'home'),
      agentThreads: { globalDir: join(root, 'home', '.openknowledge') },
      idleShutdownMs: null,
    });
    await host.opening;
    return {
      origin: host.url,
      port: host.port,
      brainId: DeviceBrainIdSchema.parse(host.localBrain.project.projectId),
    };
  };
  const first = await start();
  return {
    folder,
    first,
    start,
    async stop() {
      const running = host;
      host = null;
      await running?.close();
    },
  };
}

async function presentedWithoutWindow() {
  const brain = await restartableBrain();
  const brainId = brain.first.brainId;
  let main: ShellWindowMain | undefined;
  const slides = localSlidesFixture({
    compilerPort: await stubCompiler(),
    account: () => null,
    deviceOrigin: (device) => main?.localBrainServer(device)?.origin ?? null,
    deviceUnreachable: (device) => main?.ensureLocalBrainServer(device),
  });
  onTestFinished(() => slides.service.close());
  const presentation = presentationWindow('about:blank');
  const coordinator = new CloudSlidesCoordinator({
    createWindow: presentation.createWindow,
    preview: (deck, command, owner, refusals) =>
      slides.service.request(deck, command, owner, { refusals }),
    deviceOrigin: (device) => main?.localBrainServer(device)?.origin ?? null,
  });
  onTestFinished(() => coordinator.closeAll());
  const installed = installWithStandIns({ presentations: coordinator });
  main = installed.main;
  onTestFinished(() => installed.main.dispose());
  const { registry, ipc, starts } = installed;
  registry.open(1);
  ipc.invoke('ok:shell-window:dispatch', registry.eventFrom(1), {
    kind: 'report',
    view: { kind: 'brain', brain: { host: 'device', brainId }, name: 'Notes' },
    toasts: null,
  });
  const opened = ipc.invoke('ok:local-brains:dispatch', registry.eventFrom(1), {
    kind: 'open',
    waiterId: 'w1',
    brainId,
  });
  (await starts.nextStart()).answer(readyReply(brain.folder, brain.first.port));
  await opened;
  expect(
    await coordinator.open(
      { host: 'device', brainId },
      await documentIdAt(brain.first.origin, brainId, 'deck.md'),
      presentationCopy,
    ),
  ).toEqual({
    kind: 'open',
    ok: true,
  });
  registry.close(1);

  const startsAfterClose = starts.requests.length;
  const brainStarts = () =>
    starts.requests
      .slice(startsAfterClose)
      .filter(
        (request) =>
          request.mode === 'start-or-reuse' &&
          request.target.kind === 'id' &&
          request.target.projectId === brainId,
      ).length;
  let answer: (start: PendingStart) => void = () => undefined;
  let answering = true;
  onTestFinished(() => {
    answering = false;
  });
  void (async () => {
    while (answering) {
      const start = await starts.nextStart();
      answer(start);
    }
  })();
  const loadedPages = () => presentation.window.loadURL.mock.calls.map(([url]) => url);
  const showing = () => {
    const url = presentation.contents.getURL();
    if (url.startsWith('data:text/html')) return 'failure-page';
    if (new URL(url).hostname.endsWith('.preview.localhost')) return 'deck';
    return url;
  };
  const title = () => presentation.window.setTitle.mock.lastCall?.[0];
  return {
    brain,
    brainStarts,
    answerStarts(next: (start: PendingStart) => void) {
      answer = next;
    },
    loadedPages,
    showing,
    title,
    tryAgain() {
      presentation.contents.emit('will-navigate', { preventDefault: () => undefined }, RETRY_URL);
    },
  };
}

test('a presented local deck whose brain server exits with no window on the brain has the brain started again and keeps showing the deck from the new server', async () => {
  const rig = await presentedWithoutWindow();
  const pending: PendingStart[] = [];
  rig.answerStarts((start) => pending.push(start));
  await expect.poll(rig.title, { timeout: SETTLE_MS }).toBe(presentationCopy.title);
  expect(rig.showing()).toBe('deck');

  await rig.brain.stop();
  await holdPort(rig.brain.first.port);
  await expect
    .poll(rig.title, { timeout: SETTLE_MS })
    .toBe(`${presentationCopy.title} — ${presentationCopy.offline}`);

  await expect
    .poll(rig.brainStarts, {
      timeout: STALE_WINDOW_MS - SETTLE_MS,
      message: 'the background host was never asked to start the presented brain',
    })
    .toBeGreaterThan(0);
  const restarted = await rig.brain.start();
  expect(restarted.port).not.toBe(rig.brain.first.port);
  for (const start of pending.splice(0)) start.answer(readyReply(rig.brain.folder, restarted.port));
  rig.answerStarts((start) => start.answer(readyReply(rig.brain.folder, restarted.port)));

  await expect.poll(rig.title, { timeout: SETTLE_MS }).toBe(presentationCopy.title);
  expect(rig.showing()).toBe('deck');
  expect(rig.loadedPages().filter((url) => url.startsWith('data:text/html'))).toEqual([]);
}, 90_000);

test('a presentation that failed after its brain server exited has the brain started again by its next retry, from Try again or its own timer, and shows the deck', async () => {
  const rig = await presentedWithoutWindow();
  rig.answerStarts((start) => start.answer(CRASH_LOOP));
  await expect.poll(rig.title, { timeout: SETTLE_MS }).toBe(presentationCopy.title);
  expect(rig.showing()).toBe('deck');

  await rig.brain.stop();
  await holdPort(rig.brain.first.port);
  await expect
    .poll(rig.showing, { timeout: STALE_WINDOW_MS + SETTLE_MS, interval: 250 })
    .toBe('failure-page');

  const restarted = await rig.brain.start();
  expect(restarted.port).not.toBe(rig.brain.first.port);
  rig.answerStarts((start) => start.answer(readyReply(rig.brain.folder, restarted.port)));
  const startsBeforeRetry = rig.brainStarts();
  rig.tryAgain();

  await expect
    .poll(rig.brainStarts, {
      timeout: SETTLE_MS,
      message: 'no retry asked the background host to start the presented brain',
    })
    .toBeGreaterThan(startsBeforeRetry);
  await expect.poll(rig.showing, { timeout: SETTLE_MS, interval: 250 }).toBe('deck');
  expect(rig.title()).toBe(presentationCopy.title);
}, 120_000);
