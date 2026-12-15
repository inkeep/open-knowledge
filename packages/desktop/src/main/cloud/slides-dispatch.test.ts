import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import { CLOUD_REQUEST_HEADER } from '@inkeep/openknowledge-core/cloud-request-headers';
import type { WindowView } from '@inkeep/openknowledge-core/shell-bridge';
import type { SlidePreviewDiagnostic } from '@inkeep/openknowledge-core/slides-preview';
import { expect, onTestFinished, test, vi } from 'vitest';
import { createAppWindowRegistry } from '../app-windows/registry.ts';
import { createAccountRead } from '../endpoint-client/account-read.ts';
import { createMainEndpointClient } from '../endpoint-client/main-endpoint-client.ts';
import { cloudBrain, cloudBrainRef, localBrainRef } from '../landing/references.test-helper.ts';
import { createShellWindowStates } from '../window-states/window-states.ts';
import { gatewayResponse, localSlidesFixture } from './local-slides.test-helper.ts';
import { accountForSlideSource, cloudDeckBrain } from './local-slides.ts';
import { presentationCopy, presentationWindow } from './presentation-window.test-helper.ts';
import { createShownCloudWindows } from './shown-cloud-windows.ts';
import { CloudSlidesCoordinator } from './slides.ts';
import { createCloudSlidesDispatch } from './slides-dispatch.ts';

vi.mock('electron', () => ({ ipcMain: {} }));

const log = vi.hoisted(() => ({ warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() }));
vi.mock('../desktop-logger.ts', () => ({ getLogger: () => log }));

function loggedCauses(): unknown[] {
  return log.warn.mock.calls.map(([fields]) => {
    const record = fields as { event?: string; handler?: string; cause?: unknown };
    if (record.handler === 'slidesOpen') return { open: record.cause };
    if (record.event === 'cloud.slides.request.failed') return { preview: record.cause };
    return {};
  });
}

const REFUSAL_EVENTS = [
  'cloud.slides.request.failed',
  'cloud.slides.request.recovered',
  'cloud.slides.presentation.failed',
  'cloud.slides.presentation.recovered',
  'cloud.slides.task.failed',
  'ipc.error',
] as const;

function refusalLogs() {
  const consoleLines = vi.spyOn(console, 'warn').mockImplementation(() => {});
  onTestFinished(() => consoleLines.mockRestore());
  for (const record of Object.values(log)) record.mockClear();
  return (): Record<(typeof REFUSAL_EVENTS)[number] | 'console', number> => {
    const records = [...log.warn.mock.calls, ...log.info.mock.calls, ...log.error.mock.calls].map(
      ([fields]) => fields as { event?: string; handler?: string; reason?: string },
    );
    return {
      ...Object.fromEntries(
        REFUSAL_EVENTS.map((event) => [
          event,
          records.filter((record) =>
            event === 'ipc.error'
              ? record.handler === 'slidesPreview' && record.reason === 'refused'
              : record.event === event,
          ).length,
        ]),
      ),
      console: consoleLines.mock.calls.filter(([line]) => String(line).includes('"ipc.error"'))
        .length,
    } as Record<(typeof REFUSAL_EVENTS)[number] | 'console', number>;
  };
}

function refusingSource(f: ReturnType<typeof shellDeck>) {
  const source: { refusal: SlidePreviewDiagnostic | null } = {
    refusal: { code: 'asset', clearedBy: 'image' },
  };
  f.slides.fetcher.mockImplementation(async () =>
    source.refusal === null
      ? Response.json(f.slides.snapshot)
      : Response.json(
          { code: 'BAD_REQUEST', data: { diagnostic: source.refusal } },
          { status: 400 },
        ),
  );
  return source;
}

function shellDeck({
  compilerPort,
  kind = 'main',
  sourceAccount,
}: {
  compilerPort?: number;
  kind?: 'main' | 'note';
  sourceAccount?: (brainUrl: string) => string | null;
} = {}) {
  const windows = createAppWindowRegistry();
  const states = createShellWindowStates();
  const sender = Object.assign(new EventEmitter(), {
    id: 20,
    mainFrame: { frameTreeNodeId: 1 },
    isDestroyed: () => false,
    getURL: () => 'ok-app://localhost/',
    send: () => {},
  });
  const window = windows.add({ id: 10, webContents: sender, isDestroyed: () => false }, kind, null);
  const report = (view: WindowView) => states.report(window.id, { view, toasts: null });
  const brain = cloudBrainRef(1);
  const otherAccountBrain = { ...brain, account: { ...brain.account, accountId: 'acct_two' } };
  if (kind === 'main') report({ kind: 'brain', brain, name: 'Slides' });
  const shown = createShownCloudWindows({
    windowByContents: windows.registry.byWebContents,
    view: (id) => states.window(id)?.view,
    showing: states.showing,
    noteBrain: (id) => (kind === 'note' && id === window.id ? cloudBrain(1) : undefined),
  });
  const account = sourceAccount ?? (() => brain.account.accountId);
  const slides = localSlidesFixture({ compilerPort, account });
  slides.snapshot.source.projectId = brain.brainId;
  const presentation = presentationWindow('about:blank');
  const coordinator = new CloudSlidesCoordinator({
    createWindow: presentation.createWindow,
    preview: (deck, command, owner, refusals) =>
      slides.service.request(deck, command, owner, { refusals }),
    deviceOrigin: () => null,
  });
  onTestFinished(async () => {
    await coordinator.closeAll();
    await slides.service.close();
  });
  const dispatch = createCloudSlidesDispatch({
    shown: shown.shown,
    account,
    onReport: states.onChange,
    preview: slides.service,
    open: (deck, documentId, copy) => coordinator.open(deck, documentId, copy),
  });
  const main = { sender, senderFrame: sender.mainFrame };
  const spec = shown.spec(sender.id);
  if (spec === null) throw new Error('Expected the shown Cloud brain');
  return { dispatch, main, report, brain, otherAccountBrain, slides, presentation, spec };
}

test('a main window reporting another account is refused a fresh deck preview', async () => {
  const f = shellDeck();
  f.report({ kind: 'brain', brain: f.otherAccountBrain, name: 'Slides' });
  expect(
    await f.dispatch(f.main, {
      kind: 'preview',
      command: { operation: 'open', viewerId: 'a'.repeat(48), documentId: 'deck' },
    }),
  ).toEqual({
    kind: 'preview',
    result: { ok: false, diagnostic: { code: 'runtime' }, retryable: false },
  });
  expect(f.slides.fetcher).not.toHaveBeenCalled();
  expect(loggedCauses()).toContainEqual({ preview: 'account-mismatch' });
});

test('a main window reporting another account is refused a deck presentation', async () => {
  const f = shellDeck();
  f.report({ kind: 'brain', brain: f.otherAccountBrain, name: 'Slides' });
  expect(
    await f.dispatch(f.main, { kind: 'cloud-open', documentId: 'deck', copy: presentationCopy }),
  ).toEqual({ kind: 'open', ok: false, reason: 'invalid-path' });
  expect(f.presentation.createWindow).not.toHaveBeenCalled();
  expect(f.slides.fetcher).not.toHaveBeenCalled();
  expect(loggedCauses()).toContainEqual({ open: 'account-mismatch' });
});

test('a signed-out account refuses both deck requests and logs that main has no account for the server', async () => {
  const f = shellDeck({ sourceAccount: () => null });
  expect(
    await f.dispatch(f.main, {
      kind: 'preview',
      command: { operation: 'open', viewerId: 'a'.repeat(48), documentId: 'deck' },
    }),
  ).toEqual({
    kind: 'preview',
    result: { ok: false, diagnostic: { code: 'access' }, retryable: false },
  });
  expect(
    await f.dispatch(f.main, { kind: 'cloud-open', documentId: 'deck', copy: presentationCopy }),
  ).toEqual({ kind: 'open', ok: false, reason: 'invalid-path' });
  expect(f.slides.fetcher).not.toHaveBeenCalled();
  expect(loggedCauses()).toContainEqual({ preview: 'no-account' });
  expect(loggedCauses()).toContainEqual({ open: 'no-account' });
});

test.each(['main', 'note'] as const)(
  'a %s window showing the Cloud brain can preview and present its deck under the current account',
  async (kind) => {
    const f = shellDeck({ kind });
    expect(
      await f.dispatch(f.main, { kind: 'cloud-open', documentId: 'deck', copy: presentationCopy }),
    ).toEqual({ kind: 'open', ok: true });
    expect(f.presentation.contents.getURL()).toMatch(/^http:\/\/[^/]+\.preview\.localhost:/);
    const [url, init] = f.slides.fetcher.mock.calls[0] ?? [];
    expect(new URL(String(url)).searchParams.get('brainId')).toBe(f.brain.brainId);
    expect(new URL(String(url)).searchParams.get('documentId')).toBe('deck');
    expect(new Headers(init?.headers).get(CLOUD_REQUEST_HEADER.expectedPrincipalId)).toBe(
      f.brain.account.accountId,
    );
    expect(
      await f.dispatch(f.main, {
        kind: 'preview',
        command: { operation: 'open', viewerId: 'a'.repeat(48), documentId: 'deck' },
      }),
    ).toMatchObject({ kind: 'preview', result: { ok: true, kind: 'session' } });
  },
);

test('an unknown account keeps both deck requests retryable', async () => {
  const current = () => null;
  const read = createAccountRead({
    endpoint: { current, subscribe: () => () => {} },
    client: createMainEndpointClient(current),
  });
  onTestFinished(() => read.dispose());
  const f = shellDeck({ sourceAccount: (url) => accountForSlideSource(read, url) });
  expect(
    await f.dispatch(f.main, {
      kind: 'preview',
      command: { operation: 'open', viewerId: 'a'.repeat(48), documentId: 'deck' },
    }),
  ).toEqual({
    kind: 'preview',
    result: { ok: false, diagnostic: { code: 'runtime' }, retryable: true },
  });
  expect(
    await f.dispatch(f.main, { kind: 'cloud-open', documentId: 'deck', copy: presentationCopy }),
  ).toEqual({ kind: 'open', ok: false, reason: 'load-failed' });
  expect(f.slides.fetcher).not.toHaveBeenCalled();
  expect(loggedCauses()).toContainEqual({ preview: 'account-unknown' });
  expect(loggedCauses()).toContainEqual({ open: 'account-unknown' });
});

test('a child frame of a Cloud brain window is refused a deck presentation', async () => {
  const f = shellDeck();
  expect(
    await f.dispatch(
      { ...f.main, senderFrame: { frameTreeNodeId: 2 } },
      { kind: 'cloud-open', documentId: 'deck', copy: presentationCopy },
    ),
  ).toEqual({ kind: 'open', ok: false, reason: 'invalid-path' });
  expect(f.presentation.createWindow.mock.calls.length).toBe(0);
});

test.each([
  {
    title: 'switching views releases the recorded inline lease and keeps the presentation running',
    change: 'brain',
  },
  {
    title:
      'a same-brain account change retires the live inline lease and keeps the presentation running',
    change: 'account',
  },
])('$title', async ({ change }) => {
  const compiler = createServer((_req, res) => res.end('deck'));
  onTestFinished(() => new Promise<void>((resolve) => compiler.close(() => resolve())));
  await new Promise<void>((resolve) => compiler.listen(0, '127.0.0.1', resolve));
  const address = compiler.address();
  if (address === null || typeof address === 'string') throw new Error('Missing compiler port');
  const f = shellDeck({ compilerPort: address.port });
  const id = 'a'.repeat(48);
  const opened = await f.dispatch(f.main, {
    kind: 'preview',
    command: { operation: 'open', viewerId: id, documentId: 'deck' },
  });
  if (opened.kind !== 'preview' || !opened.result.ok || opened.result.kind !== 'session')
    throw new Error('Expected an inline session');
  const inline = new URL(opened.result.session.previewUrl);
  expect((await gatewayResponse(inline)).statusCode).toBe(200);
  await f.dispatch(f.main, { kind: 'cloud-open', documentId: 'deck', copy: presentationCopy });
  const presented = new URL(f.presentation.contents.getURL());
  expect((await gatewayResponse(presented)).statusCode).toBe(200);
  f.report({
    kind: 'brain',
    brain: change === 'account' ? f.otherAccountBrain : localBrainRef(1),
    name: 'Current view',
  });
  expect((await gatewayResponse(inline)).statusCode).toBe(401);
  expect((await gatewayResponse(presented)).statusCode).toBe(200);
  expect(
    await f.dispatch(f.main, { kind: 'preview', command: { operation: 'release', leaseId: id } }),
  ).toEqual({ kind: 'preview', result: { ok: true, kind: 'released' } });
});

test.each([
  { title: 'a view change during a held inline read retires the opening lease', change: 'brain' },
  {
    title: 'a same-brain account change during a held inline read retires the opening lease',
    change: 'account',
  },
])('$title', async ({ change }) => {
  const f = shellDeck();
  const entered = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  f.slides.fetcher.mockImplementationOnce(async () => {
    entered.resolve();
    await held.promise;
    return Response.json(
      { ...f.slides.snapshot, assetTag: 'a'.repeat(64) },
      { headers: { etag: '"first"' } },
    );
  });
  const viewerId = 'b'.repeat(48);
  const opening = f.dispatch(f.main, {
    kind: 'preview',
    command: { operation: 'open', documentId: 'deck', viewerId },
  });
  try {
    const first = await Promise.race([entered.promise.then(() => 'reading'), opening]);
    expect(first).toBe('reading');
    f.report({
      kind: 'brain',
      brain: change === 'account' ? f.otherAccountBrain : cloudBrainRef(2),
      name: 'Current view',
    });
  } finally {
    held.resolve();
  }
  expect(await opening).toMatchObject({ kind: 'preview', result: { ok: false } });
  expect(f.slides.start.mock.calls.length).toBe(0);
  expect(
    await f.slides.service.request(
      cloudDeckBrain(f.spec),
      { operation: 'state', leaseId: viewerId },
      'renderer:20',
    ),
  ).toMatchObject({ ok: false });
  f.report({ kind: 'brain', brain: f.brain, name: 'Slides' });
  expect(
    await f.dispatch(f.main, {
      kind: 'preview',
      command: { operation: 'open', documentId: 'deck', viewerId: 'c'.repeat(48) },
    }),
  ).toMatchObject({ result: { kind: 'session' } });
  const next = new Headers(f.slides.fetcher.mock.calls.at(-1)?.[1]?.headers);
  expect(next.get('if-none-match')).toBeNull();
  expect(next.get('openknowledge-slide-assets')).toBeNull();
});

test('an editor preview logs an image refusal once per viewing however often it re-checks, again when it changes, and its recovery once', async () => {
  const counts = refusalLogs();
  let clock = Date.now();
  const now = vi.spyOn(Date, 'now').mockImplementation(() => clock);
  onTestFinished(() => now.mockRestore());
  const f = shellDeck();
  const source = refusingSource(f);
  const check = async (viewerId: string) => {
    clock += 2_000;
    return f.dispatch(f.main, {
      kind: 'preview',
      command: { operation: 'open', documentId: 'deck', viewerId },
    });
  };
  const first = 'a'.repeat(48);
  const quiet = {
    'cloud.slides.presentation.failed': 0,
    'cloud.slides.presentation.recovered': 0,
    'cloud.slides.task.failed': 0,
  };
  expect(await check(first)).toEqual({
    kind: 'preview',
    result: { ok: false, diagnostic: { code: 'asset', clearedBy: 'image' }, retryable: false },
  });
  const firstRefusal = {
    ...quiet,
    'cloud.slides.request.failed': 1,
    'cloud.slides.request.recovered': 0,
    'ipc.error': 1,
    console: 1,
  };
  expect(counts()).toEqual(firstRefusal);
  await check(first);
  await check(first);
  expect(f.slides.fetcher).toHaveBeenCalledTimes(3);
  expect(counts()).toEqual(firstRefusal);
  source.refusal = { code: 'limit', clearedBy: 'image' };
  await check(first);
  await check(first);
  const changed = {
    ...firstRefusal,
    'cloud.slides.request.failed': 2,
    'ipc.error': 2,
    console: 2,
  };
  expect(counts()).toEqual(changed);
  expect(
    await f.dispatch(f.main, {
      kind: 'preview',
      command: { operation: 'release', leaseId: first },
    }),
  ).toEqual({ kind: 'preview', result: { ok: true, kind: 'released' } });
  const reopened = 'b'.repeat(48);
  await check(reopened);
  await check(reopened);
  const nextViewing = {
    ...changed,
    'cloud.slides.request.failed': 3,
    'ipc.error': 3,
    console: 3,
  };
  expect(counts()).toEqual(nextViewing);
  source.refusal = null;
  expect(await check(reopened)).toMatchObject({ result: { ok: true, kind: 'session' } });
  expect(await check(reopened)).toMatchObject({ result: { ok: true, kind: 'session' } });
  expect(counts()).toEqual({ ...nextViewing, 'cloud.slides.request.recovered': 1 });
});

test('a presentation logs an image refusal once per showing however often it re-checks, again when it changes, and its recovery once on both the request and the presentation', async () => {
  const counts = refusalLogs();
  const f = shellDeck();
  const source = refusingSource(f);
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
  });
  onTestFinished(() => vi.useRealTimers());
  try {
    expect(
      await f.dispatch(f.main, { kind: 'cloud-open', documentId: 'deck', copy: presentationCopy }),
    ).toEqual({ kind: 'open', ok: true });
    const firstRefusal = {
      'cloud.slides.request.failed': 1,
      'cloud.slides.request.recovered': 0,
      'cloud.slides.presentation.failed': 1,
      'cloud.slides.presentation.recovered': 0,
      'cloud.slides.task.failed': 0,
      'ipc.error': 0,
      console: 0,
    };
    expect(counts()).toEqual(firstRefusal);
    await vi.advanceTimersByTimeAsync(6_500);
    expect(f.slides.fetcher).toHaveBeenCalledTimes(4);
    expect(counts()).toEqual(firstRefusal);
    source.refusal = { code: 'limit', clearedBy: 'image' };
    await vi.advanceTimersByTimeAsync(4_200);
    expect(f.slides.fetcher).toHaveBeenCalledTimes(6);
    const changed = {
      ...firstRefusal,
      'cloud.slides.request.failed': 2,
      'cloud.slides.presentation.failed': 2,
    };
    expect(counts()).toEqual(changed);
    f.presentation.events.emit('hide');
    f.presentation.events.emit('show');
    await vi.advanceTimersByTimeAsync(1_100);
    expect(f.slides.fetcher).toHaveBeenCalledTimes(7);
    const nextShowing = {
      ...changed,
      'cloud.slides.request.failed': 3,
      'cloud.slides.presentation.failed': 3,
    };
    expect(counts()).toEqual(nextShowing);
    source.refusal = null;
    await vi.waitFor(
      () =>
        expect(f.presentation.contents.getURL()).toMatch(/^http:\/\/[^/]+\.preview\.localhost:/),
      { timeout: 10_000 },
    );
    await vi.advanceTimersByTimeAsync(4_200);
    expect(counts()).toEqual({
      ...nextShowing,
      'cloud.slides.request.recovered': 1,
      'cloud.slides.presentation.recovered': 1,
    });
  } finally {
    f.presentation.window.close();
    await vi.advanceTimersByTimeAsync(2_000);
    vi.useRealTimers();
  }
});

test('an editor preview logs its recovery from a refusal no image change clears, as a presentation does', async () => {
  const counts = refusalLogs();
  let clock = Date.now();
  const now = vi.spyOn(Date, 'now').mockImplementation(() => clock);
  onTestFinished(() => now.mockRestore());
  const f = shellDeck();
  const source = refusingSource(f);
  source.refusal = { code: 'syntax', line: 2 };
  const viewerId = 'c'.repeat(48);
  const check = async () => {
    clock += 2_000;
    return f.dispatch(f.main, {
      kind: 'preview',
      command: { operation: 'open', documentId: 'deck', viewerId },
    });
  };
  expect(await check()).toMatchObject({ result: { ok: false, diagnostic: { code: 'syntax' } } });
  source.refusal = null;
  expect(await check()).toMatchObject({ result: { ok: true, kind: 'session' } });
  expect(counts()).toMatchObject({
    'cloud.slides.request.failed': 1,
    'cloud.slides.request.recovered': 1,
  });
});
