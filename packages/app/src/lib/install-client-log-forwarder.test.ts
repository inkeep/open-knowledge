import {
  RENDERER_LOG_MAX_BATCH_BYTES,
  RENDERER_LOG_MAX_ENTRIES,
  RENDERER_LOG_MAX_MESSAGE_BYTES,
} from '@inkeep/openknowledge-core';
import type { ClientLogsRequest } from '@inkeep/openknowledge-core/schemas/api';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  type ClientLogForwarderHandle,
  installClientLogForwarder,
} from './install-client-log-forwarder';
import {
  __resetServerCapabilitiesStoreForTests,
  setAdvertisedServerCapabilities,
} from './server-capabilities-store';

const connectLocalApi = vi.hoisted(() => vi.fn());
vi.mock('./local-api-client', () => ({ connectLocalApi }));

let handle: ClientLogForwarderHandle | undefined;
afterEach(() => {
  handle?.uninstall();
  handle = undefined;
  __resetServerCapabilitiesStoreForTests();
});

type ConsoleLike = Record<'log' | 'info' | 'warn' | 'error', (...args: unknown[]) => void>;

function makeFakeConsole() {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const mk =
    (method: string) =>
    (...args: unknown[]) =>
      calls.push({ method, args });
  const obj: ConsoleLike & { calls: typeof calls } = {
    calls,
    log: mk('log'),
    info: mk('info'),
    warn: mk('warn'),
    error: mk('error'),
  };
  return obj;
}

function makeFakeWindow(opts: { okDesktop?: unknown } = {}) {
  const listeners = new Map<string, (event: Event) => void>();
  return {
    okDesktop: opts.okDesktop,
    addEventListener(type: string, listener: (event: Event) => void) {
      listeners.set(type, listener);
    },
    removeEventListener(type: string) {
      listeners.delete(type);
    },
    emit(type: string) {
      listeners.get(type)?.(new Event(type));
    },
  };
}

function makeFakeDocument(visibilityState = 'visible') {
  const listeners = new Map<string, () => void>();
  return {
    visibilityState,
    addEventListener(type: string, listener: () => void) {
      listeners.set(type, listener);
    },
    removeEventListener(type: string) {
      listeners.delete(type);
    },
    emit(type: string) {
      listeners.get(type)?.();
    },
  };
}

function makeSubmitSpy() {
  return vi.fn((_batch: ClientLogsRequest): Promise<unknown> => Promise.resolve({ accepted: 0 }));
}

function failingSubmit(failing: () => boolean) {
  return vi.fn(
    (_batch: ClientLogsRequest): Promise<unknown> =>
      failing() ? Promise.reject(new Error('network down')) : Promise.resolve({ accepted: 0 }),
  );
}

function bodyOf(spy: ReturnType<typeof makeSubmitSpy>): {
  entries: Array<Record<string, unknown>>;
} {
  return spy.mock.calls.at(-1)?.[0] as { entries: Array<Record<string, unknown>> };
}

function install(
  submitSpy: ReturnType<typeof makeSubmitSpy>,
  con = makeFakeConsole(),
  win = makeFakeWindow(),
  doc = makeFakeDocument(),
) {
  handle = installClientLogForwarder({
    submit: submitSpy,
    flushIntervalMs: 100_000,
    consoleObj: con,
    windowObj: win,
    documentObj: doc,
    now: () => 111,
  });
  return { con, win, doc };
}

describe('installClientLogForwarder', () => {
  test('no-op when no window is available', () => {
    expect(installClientLogForwarder({ submit: makeSubmitSpy() })).toBeUndefined();
  });

  test('no-op inside Electron (window.okDesktop present)', () => {
    const submitSpy = makeSubmitSpy();
    const con = makeFakeConsole();
    handle = installClientLogForwarder({
      submit: submitSpy,
      consoleObj: con,
      windowObj: makeFakeWindow({ okDesktop: {} }),
      documentObj: makeFakeDocument(),
    });
    expect(handle).toBeUndefined();
    con.warn('not captured');
    expect(submitSpy).not.toHaveBeenCalled();
  });

  test('captures a structured console.warn and flushes the lifted event + fields', () => {
    const submitSpy = makeSubmitSpy();
    const { con } = install(submitSpy);
    con.warn(
      JSON.stringify({
        event: 'ok-provider-server-driven-close-reauth',
        reason: 'Failed to connect',
      }),
    );
    handle?.flushNow();
    expect(submitSpy).toHaveBeenCalledTimes(1);
    const { entries } = bodyOf(submitSpy);
    expect(entries).toHaveLength(1);
    expect(entries[0]?.level).toBe('warn');
    expect(entries[0]?.event).toBe('ok-provider-server-driven-close-reauth');
    expect((entries[0]?.fields as Record<string, unknown>)?.reason).toBe('Failed to connect');
    expect(entries[0]?.loggedAt).toBe('1970-01-01T00:00:00.111Z');
  });

  test('drops the queue when the server reports no local files, and forwards once it does', () => {
    const submitSpy = makeSubmitSpy();
    const { con } = install(submitSpy);
    setAdvertisedServerCapabilities({ brainCapabilities: { localFs: false, localGit: false } });
    con.warn('dropped');
    handle?.flushNow();
    expect(submitSpy).not.toHaveBeenCalled();

    setAdvertisedServerCapabilities({ brainCapabilities: { localFs: true, localGit: false } });
    con.warn('forwarded');
    handle?.flushNow();
    expect(submitSpy).toHaveBeenCalledTimes(1);
    expect(bodyOf(submitSpy).entries.map((entry) => entry.message)).toEqual(['forwarded']);
  });

  test('scrubs credentials from the captured message before forwarding', () => {
    const submitSpy = makeSubmitSpy();
    const { con } = install(submitSpy);
    const secret = 'ghp_0123456789abcdefghijklmnopqrstuvwxyz';
    con.error(`push failed with token ${secret}`);
    handle?.flushNow();
    const { entries } = bodyOf(submitSpy);
    expect(entries[0]?.message).not.toContain(secret);
    expect(entries[0]?.message).toContain('[REDACTED-GH-PAT]');
  });

  test('scrubs credentials out of the LIFTED FIELDS too, which no later layer masks', () => {
    const submitSpy = makeSubmitSpy();
    const { con } = install(submitSpy);
    const secret = 'ghp_0123456789abcdefghijklmnopqrstuvwxyz';
    con.warn(JSON.stringify({ event: 'ok-pool-recycle-all', detail: `token ${secret}` }));
    handle?.flushNow();
    const { entries } = bodyOf(submitSpy);
    const fields = entries[0]?.fields as Record<string, unknown>;
    expect(fields?.detail).not.toContain(secret);
    expect(fields?.detail).toContain('[REDACTED-GH-PAT]');
  });

  test('keeps the 8192-byte message cap after scrubbing', () => {
    const submitSpy = makeSubmitSpy();
    const { con } = install(submitSpy);
    con.info('x'.repeat(RENDERER_LOG_MAX_MESSAGE_BYTES + 500));
    handle?.flushNow();
    const message = bodyOf(submitSpy).entries[0]?.message as string;
    expect(message.length).toBeGreaterThan(4096);
    expect(message.length).toBeLessThanOrEqual(RENDERER_LOG_MAX_MESSAGE_BYTES);
  });

  test('still calls the original console method', () => {
    const submitSpy = makeSubmitSpy();
    const { con } = install(submitSpy);
    con.warn('hello');
    expect((con as ReturnType<typeof makeFakeConsole>).calls).toContainEqual({
      method: 'warn',
      args: ['hello'],
    });
  });

  test('maps log/info/warn/error to info/info/warn/error', () => {
    const submitSpy = makeSubmitSpy();
    const { con } = install(submitSpy);
    con.log('a');
    con.info('b');
    con.warn('c');
    con.error('d');
    handle?.flushNow();
    expect(bodyOf(submitSpy).entries.map((e) => e.level)).toEqual([
      'info',
      'info',
      'warn',
      'error',
    ]);
  });

  test('re-entrancy guard: a console call during flush does not recurse', () => {
    let conRef: ConsoleLike | undefined;
    const submitSpy = vi.fn((_url: string, _init?: RequestInit) => {
      conRef?.error('error raised while flushing');
      return Promise.resolve(new Response(null, { status: 200 }));
    });
    const { con } = install(submitSpy);
    conRef = con;
    con.warn('trigger');
    handle?.flushNow();
    expect(submitSpy).toHaveBeenCalledTimes(1);
  });

  test('flushes early at the entry cap', () => {
    const submitSpy = makeSubmitSpy();
    const { con } = install(submitSpy);
    for (let i = 0; i < RENDERER_LOG_MAX_ENTRIES; i++) con.info(`m${i}`);
    expect(submitSpy).toHaveBeenCalledTimes(1);
  });

  test('flushes early at the byte budget (well under the entry cap)', () => {
    const submitSpy = makeSubmitSpy();
    const { con } = install(submitSpy);
    const big = 'x'.repeat(8000);
    const needed = Math.ceil(RENDERER_LOG_MAX_BATCH_BYTES / 8000) + 1;
    expect(needed).toBeLessThan(RENDERER_LOG_MAX_ENTRIES);
    for (let i = 0; i < needed; i++) con.warn(big);
    expect(submitSpy).toHaveBeenCalled();
  });

  test('flushes on pagehide', () => {
    const submitSpy = makeSubmitSpy();
    const { con, win } = install(submitSpy);
    con.warn('before unload');
    win.emit('pagehide');
    expect(submitSpy).toHaveBeenCalledTimes(1);
  });

  test('flushes on visibilitychange when hidden', () => {
    const submitSpy = makeSubmitSpy();
    const con = makeFakeConsole();
    const win = makeFakeWindow();
    const doc = makeFakeDocument('hidden');
    install(submitSpy, con, win, doc);
    con.warn('going hidden');
    doc.emit('visibilitychange');
    expect(submitSpy).toHaveBeenCalledTimes(1);
  });

  test('captures window error and unhandledrejection as error-level entries', () => {
    const submitSpy = makeSubmitSpy();
    const { win } = install(submitSpy);
    win.emit('error');
    win.emit('unhandledrejection');
    handle?.flushNow();
    const levels = bodyOf(submitSpy).entries.map((e) => e.level);
    expect(levels).toEqual(['error', 'error']);
  });

  test('drops oversized structured fields but keeps the event + message', () => {
    const submitSpy = makeSubmitSpy();
    const { con } = install(submitSpy);
    con.warn(JSON.stringify({ event: 'big-event', big: 'y'.repeat(9000) }));
    handle?.flushNow();
    const entry = bodyOf(submitSpy).entries[0];
    expect(entry?.event).toBe('big-event');
    expect(entry?.fields).toBeUndefined();
    expect((entry?.message as string | undefined)?.length).toBeLessThanOrEqual(8192);
  });

  test('a rejected batch is counted and carried as droppedSinceLastFlush on the next batch', async () => {
    let failNext = true;
    const submitSpy = failingSubmit(() => failNext);
    const { con } = install(submitSpy);

    con.warn('lost-1');
    con.warn('lost-2');
    handle?.flushNow();
    await new Promise((r) => setTimeout(r, 0));

    failNext = false;
    con.warn('delivered');
    handle?.flushNow();
    expect(submitSpy).toHaveBeenCalledTimes(2);
    const body = bodyOf(submitSpy) as { entries: unknown[]; droppedSinceLastFlush?: number };
    expect(body.entries).toHaveLength(1);
    expect(body.droppedSinceLastFlush).toBe(2);
  });

  test('a sustained failing burst past the entry cap preserves the accumulated drop count on recovery', async () => {
    let failNext = true;
    const submitSpy = failingSubmit(() => failNext);
    const { con } = install(submitSpy);

    for (let i = 0; i < RENDERER_LOG_MAX_ENTRIES * 2; i++) con.warn(`storm-${i}`);
    await new Promise((r) => setTimeout(r, 0));

    failNext = false;
    con.warn('delivered');
    handle?.flushNow();
    const body = bodyOf(submitSpy) as { entries: unknown[]; droppedSinceLastFlush?: number };
    expect(body.entries).toHaveLength(1);
    expect(body.droppedSinceLastFlush).toBe(RENDERER_LOG_MAX_ENTRIES * 2);
  });

  test('drop count resets after a delivered batch (field absent when zero)', async () => {
    let failNext = true;
    const submitSpy = failingSubmit(() => failNext);
    const { con } = install(submitSpy);

    con.warn('lost');
    handle?.flushNow();
    await new Promise((r) => setTimeout(r, 0));

    failNext = false;
    con.warn('carries the count');
    handle?.flushNow();
    await new Promise((r) => setTimeout(r, 0));

    con.warn('clean batch');
    handle?.flushNow();
    const body = bodyOf(submitSpy) as { entries: unknown[]; droppedSinceLastFlush?: number };
    expect(body.entries).toHaveLength(1);
    expect(body.droppedSinceLastFlush).toBeUndefined();
  });

  test('no droppedSinceLastFlush field when nothing was dropped', () => {
    const submitSpy = makeSubmitSpy();
    const { con } = install(submitSpy);
    con.warn('all good');
    handle?.flushNow();
    const body = bodyOf(submitSpy) as { droppedSinceLastFlush?: number };
    expect(body.droppedSinceLastFlush).toBeUndefined();
  });

  test('the local server path retries a failed client load on the next flush and counts the lost batch', async () => {
    const submit = makeSubmitSpy();
    connectLocalApi
      .mockReset()
      .mockRejectedValueOnce(new Error('stale chunk'))
      .mockResolvedValue({ clientLogs: { submit } });
    const con = makeFakeConsole();
    handle = installClientLogForwarder({
      flushIntervalMs: 100_000,
      consoleObj: con,
      windowObj: makeFakeWindow(),
      documentObj: makeFakeDocument(),
      now: () => 111,
    });

    con.warn('lost');
    handle?.flushNow();
    await new Promise((r) => setTimeout(r, 0));

    con.warn('delivered');
    handle?.flushNow();
    await new Promise((r) => setTimeout(r, 0));

    expect(connectLocalApi).toHaveBeenCalledTimes(2);
    expect(submit).toHaveBeenCalledTimes(1);
    const body = bodyOf(submit) as { entries: unknown[]; droppedSinceLastFlush?: number };
    expect(body.entries).toHaveLength(1);
    expect(body.droppedSinceLastFlush).toBe(1);
  });

  test('the local server path counts a batch the server refuses as dropped', async () => {
    let failNext = true;
    const submit = failingSubmit(() => failNext);
    connectLocalApi.mockReset().mockResolvedValue({ clientLogs: { submit } });
    const con = makeFakeConsole();
    handle = installClientLogForwarder({
      flushIntervalMs: 100_000,
      consoleObj: con,
      windowObj: makeFakeWindow(),
      documentObj: makeFakeDocument(),
      now: () => 111,
    });

    con.warn('refused');
    handle?.flushNow();
    await new Promise((r) => setTimeout(r, 0));

    failNext = false;
    con.warn('delivered');
    handle?.flushNow();
    await new Promise((r) => setTimeout(r, 0));

    expect(connectLocalApi).toHaveBeenCalledTimes(1);
    const body = bodyOf(submit) as { entries: unknown[]; droppedSinceLastFlush?: number };
    expect(body.entries).toHaveLength(1);
    expect(body.droppedSinceLastFlush).toBe(1);
  });

  test('without a local server the forwarder looks for one once and sends nothing', async () => {
    connectLocalApi.mockReset().mockResolvedValue(undefined);
    const con = makeFakeConsole();
    handle = installClientLogForwarder({
      flushIntervalMs: 100_000,
      consoleObj: con,
      windowObj: makeFakeWindow(),
      documentObj: makeFakeDocument(),
      now: () => 111,
    });

    for (const message of ['first', 'second']) {
      con.warn(message);
      handle?.flushNow();
      await new Promise((r) => setTimeout(r, 0));
    }

    expect(connectLocalApi).toHaveBeenCalledTimes(1);
  });

  test('uninstall restores console and clears the marker (fresh install works)', () => {
    const submitSpy = makeSubmitSpy();
    const con = makeFakeConsole();
    const win = makeFakeWindow();
    const h1 = installClientLogForwarder({
      submit: submitSpy,
      consoleObj: con,
      windowObj: win,
      documentObj: makeFakeDocument(),
    });
    expect(h1).toBeDefined();
    h1?.uninstall();
    con.warn('after uninstall');
    h1?.flushNow();
    expect(submitSpy).not.toHaveBeenCalled();
    handle = installClientLogForwarder({
      submit: submitSpy,
      consoleObj: con,
      windowObj: win,
      documentObj: makeFakeDocument(),
    });
    expect(handle).toBeDefined();
  });
});
