import { createServer } from 'node:http';
import type { KeepaliveHandle } from '@inkeep/openknowledge-core/keepalive';
import { expect, onTestFinished, test, vi } from 'vitest';
import { startLockedServerKeepalive } from '../keepalive.ts';
import type { ShellWindowMain } from '../window-states/install.ts';
import { installWithStandIns, readyReply } from '../window-states/shell-window-main.test-helper.ts';
import { deckWith, deviceBrain } from './device-brain.test-helper.ts';
import { localSlidesFixture } from './local-slides.test-helper.ts';
import { presentationCopy, presentationWindow } from './presentation-window.test-helper.ts';
import { CloudSlidesCoordinator } from './slides.ts';

vi.mock('electron', () => ({ ipcMain: {} }));

const idleGate = vi.hoisted(() => ({
  armedThresholds: [] as number[],
  held: Promise.withResolvers<void>(),
}));

vi.mock('@inkeep/openknowledge-server', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@inkeep/openknowledge-server')>();
  const { defaultScheduler } = await import('@inkeep/openknowledge-core');
  return {
    ...actual,
    attachIdleShutdown: (options: Parameters<typeof actual.attachIdleShutdown>[0]) => {
      idleGate.armedThresholds.push(options.thresholdMs);
      return actual.attachIdleShutdown({
        ...options,
        scheduler: {
          ...defaultScheduler,
          setTimeout: (callback, ms) =>
            defaultScheduler.setTimeout(() => {
              void idleGate.held.promise.then(callback);
            }, ms),
        },
      });
    },
  };
});

const IDLE_MS = 3_000;
const HOLD_MS = 2.5 * IDLE_MS;
const SETTLE_MS = 10_000;

async function stubCompiler(): Promise<number> {
  const compiler = createServer((_request, response) => response.end('deck'));
  onTestFinished(() => new Promise<void>((resolve) => compiler.close(() => resolve())));
  await new Promise<void>((resolve) => compiler.listen(0, '127.0.0.1', resolve));
  const address = compiler.address();
  if (address === null || typeof address === 'string') throw new Error('Missing compiler port');
  return address.port;
}

const quiet = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

test('a local brain presented in a presentation window is held after its last shell window leaves and released when that window closes', async () => {
  const idled: number[] = [];
  const brain = await deviceBrain(
    { 'deck.md': deckWith('# Welcome') },
    { idleShutdownMs: IDLE_MS, onIdle: () => idled.push(Date.now()) },
  );
  const port = Number(new URL(brain.origin).port);
  const keepalive = startLockedServerKeepalive({ readServerLock: () => ({ port }), logger: quiet });
  const handles: KeepaliveHandle[] = [];
  onTestFinished(() => {
    for (const handle of handles) handle.close();
  });
  const startKeepalive = (lockDir: string) => {
    const handle = keepalive(lockDir);
    handles.push(handle);
    return handle;
  };

  const guard = startKeepalive('guard');
  await expect.poll(() => guard.isConnected(), { timeout: SETTLE_MS }).toBe(true);
  expect(idleGate.armedThresholds).toEqual([IDLE_MS]);
  idleGate.held.resolve();

  let main: ShellWindowMain | undefined;
  const slides = localSlidesFixture({
    compilerPort: await stubCompiler(),
    account: () => null,
    deviceOrigin: (device) => main?.localBrainServer(device)?.origin ?? null,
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
  const installed = installWithStandIns({ startKeepalive, presentations: coordinator });
  main = installed.main;
  onTestFinished(() => installed.main.dispose());

  const { registry, ipc, starts } = installed;
  const brainId = brain.brainId;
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
  (await starts.nextStart()).answer(readyReply('/Users/someone/Notes', port));
  await opened;
  const shown = handles[1];
  if (shown === undefined) throw new Error('Showing the started brain opened no keepalive');
  await expect.poll(() => shown.isConnected(), { timeout: SETTLE_MS }).toBe(true);
  guard.close();

  expect(
    await coordinator.open(
      { host: 'device', brainId },
      await brain.documentId('deck.md'),
      presentationCopy,
    ),
  ).toEqual({
    kind: 'open',
    ok: true,
  });
  expect(new URL(presentation.contents.getURL()).hostname).toMatch(/\.preview\.localhost$/);

  registry.close(1);
  await new Promise((resolve) => setTimeout(resolve, HOLD_MS));
  expect(idled, 'the brain idled while a presentation window still presented it').toEqual([]);

  presentation.window.close();
  await expect.poll(() => idled.length, { timeout: IDLE_MS + SETTLE_MS }).toBe(1);
}, 60_000);
