import { type ChildProcess, execFileSync, fork } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import {
  closeSync,
  constants,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChatAttachmentResult } from '@inkeep/openknowledge-core/desktop-bridge';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import type { AttachmentSourceCommand } from '../shared/chat-attachment-source-protocol.ts';
import {
  AttachmentRefusal,
  type SourceNotes,
  type SourceProgress,
} from './chat-attachment-source.ts';
import {
  type AttachmentSourceProcess,
  createProcessAttachmentSources,
} from './chat-attachment-source-process.ts';
import { createChatAttachments } from './chat-attachments.ts';
import { errnoCode } from './errno-code.ts';

const touched = vi.hoisted(() => new Set<string>());

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return Object.fromEntries(
    Object.entries(actual).map(([name, value]) => [
      name,
      typeof value === 'function'
        ? (...args: unknown[]) => {
            for (const arg of args) if (typeof arg === 'string') touched.add(arg);
            return (value as (...values: unknown[]) => unknown)(...args);
          }
        : value,
    ]),
  );
});

type Listener = (...values: never[]) => void;

interface FakeHelper {
  readonly sent: AttachmentSourceCommand[];
  pid: number | undefined;
  pidReads: number;
  send(message: unknown): void;
  exit(code: number | null): void;
  spawn(pid: number): void;
  fatal(type: string, location: string): void;
}

function fakeHelpers(options: { readonly unspawned?: boolean; readonly refuse?: string } = {}) {
  const helpers: FakeHelper[] = [];
  const kills: { readonly pid: number; readonly signal: NodeJS.Signals }[] = [];
  const fork = (): AttachmentSourceProcess => {
    const events = new EventEmitter();
    const helper: FakeHelper = {
      sent: [],
      pid: options.unspawned === true ? undefined : 4_000 + helpers.length,
      pidReads: 0,
      send: (message) => events.emit('message', message),
      exit: (code) => events.emit('exit', code),
      spawn: (pid) => {
        helper.pid = pid;
        events.emit('spawn');
      },
      fatal: (type, location) => events.emit('error', type, location),
    };
    helpers.push(helper);
    return {
      get pid() {
        helper.pidReads += 1;
        return helper.pid;
      },
      postMessage: (message) => {
        helper.sent.push(message);
      },
      on: (event: 'spawn' | 'message' | 'exit' | 'error', listener: Listener) =>
        events.on(event, listener as (...values: unknown[]) => void),
    };
  };
  const kill = (pid: number, signal: NodeJS.Signals): void => {
    kills.push({ pid, signal });
    if (options.refuse !== undefined)
      throw Object.assign(new Error('signal refused'), { code: options.refuse });
  };
  return { helpers, kills, fork, kill };
}

function recordingLog() {
  const warned: Record<string, unknown>[] = [];
  const errors: Record<string, unknown>[] = [];
  return {
    warned,
    errors,
    log: {
      warn: (fields: Record<string, unknown>) => void warned.push(fields),
      error: (fields: Record<string, unknown>) => void errors.push(fields),
    },
  };
}

function startSources(options: Parameters<typeof createProcessAttachmentSources>[0]) {
  const sources = createProcessAttachmentSources({
    stopGraceMs: 1,
    disposeDeadlineMs: 1,
    ...options,
  });
  onTestFinished(() => sources.dispose());
  return sources;
}

function handled<T>(promise: Promise<T>): Promise<T> {
  promise.catch(() => undefined);
  return promise;
}

function nth<T>(items: readonly T[], index: number): T {
  const item = items[index];
  if (item === undefined) throw new Error(`no item at ${index}`);
  return item;
}

function watched() {
  const abandon = new AbortController();
  const seen: string[] = [];
  const unmarked: string[] = [];
  const closeFailures: (string | undefined)[] = [];
  const progress: SourceProgress = {
    signal: abandon.signal,
    inspect: () => void seen.push('inspect'),
    transfer: (phase) => void seen.push(phase),
    moved: () => void seen.push('moved'),
    unbound: () => void seen.push('unbound'),
    settle: () => void seen.push('settled'),
    wait: () => Promise.resolve(),
  };
  const notes: SourceNotes = {
    unmarked: (code) => void unmarked.push(code),
    closeFailed: (error) => void closeFailures.push(errnoCode(error)),
  };
  return { progress, notes, seen, unmarked, closeFailures, abandon };
}

function reading(sources: ReturnType<typeof startSources>) {
  const { progress, notes } = watched();
  return handled(sources.read(request, progress, notes));
}

function requestsIn(helper: FakeHelper): AttachmentSourceCommand[] {
  return helper.sent.filter((command) => 'path' in command);
}

const request = { path: '/share/photo.png', destination: '/staging/a/photo.png', copyPollMs: 25 };
const digests = {
  original: { hash: 'a'.repeat(64), size: 3 },
  copied: { hash: 'b'.repeat(64), size: 3 },
};

test('a read reaches its helper once the helper is ready, arms the stall watch then, and settles with the digests the helper reports', async () => {
  const { helpers, fork, kill } = fakeHelpers();
  const sources = startSources({ fork, kill });
  const { progress, notes, seen } = watched();
  const read = handled(sources.read(request, progress, notes));
  const helper = nth(helpers, 0);
  expect(helper.sent).toEqual([]);
  expect(seen).toEqual([]);
  helper.send({ ready: true });
  expect(helper.sent).toEqual([{ id: 1, ...request }]);
  helper.send({ id: 1, phase: 'copy' });
  helper.send({ id: 1, moved: true });
  helper.send({ id: 1, phase: 'verify' });
  helper.send({ id: 1, settled: true });
  helper.send({ id: 1, ok: true, ...digests });
  await expect(read).resolves.toEqual(digests);
  expect(seen).toEqual(['inspect', 'copy', 'moved', 'verify', 'settled']);
});

test('a helper takes the next read once it releases its source, and a read during the release gets a helper of its own', async () => {
  const { helpers, fork, kill } = fakeHelpers();
  const sources = startSources({ fork, kill, stopGraceMs: 60_000 });
  const firstRead = reading(sources);
  const first = nth(helpers, 0);
  first.send({ ready: true });
  first.send({ id: 1, ok: true, ...digests });
  await firstRead;
  const secondRead = reading(sources);
  expect(helpers).toHaveLength(2);
  const second = nth(helpers, 1);
  second.send({ ready: true });
  second.send({ id: 2, ok: true, ...digests });
  await secondRead;
  first.send({ id: 1, released: true });
  second.send({ id: 2, released: true });
  expect(second.sent.at(-1)).toEqual({ stop: true });
  expect(first.sent).not.toContainEqual({ stop: true });
  const thirdRead = reading(sources);
  expect(helpers).toHaveLength(2);
  expect(first.sent.at(-1)).toEqual({ id: 3, ...request });
  first.send({ id: 3, ok: true, ...digests });
  await expect(thirdRead).resolves.toEqual(digests);
});

test('the stall watch giving up refuses the read at once and tells its helper to stop, without signalling it', async () => {
  const { helpers, kills, fork, kill } = fakeHelpers();
  const sources = startSources({ fork, kill, stopGraceMs: 60_000 });
  const { progress, notes, abandon } = watched();
  const read = handled(sources.read(request, progress, notes));
  const helper = nth(helpers, 0);
  helper.send({ ready: true });
  const reason = new AttachmentRefusal('unresponsive', { cause: 'abandoned' });
  abandon.abort(reason);
  await expect(read).rejects.toBe(reason);
  expect(helper.sent.at(-1)).toEqual({ stop: true });
  helper.send({ id: 1, ok: true, ...digests });
  helper.exit(null);
  expect(kills).toEqual([]);
  const next = reading(sources);
  expect(helpers).toHaveLength(2);
  sources.dispose();
  await expect(next).rejects.toMatchObject({ reason: 'cancelled' });
});

test('a helper that does not exit after being told to stop is signalled when its grace runs out', async () => {
  const { helpers, kills, fork, kill } = fakeHelpers();
  const sources = startSources({ fork, kill });
  const { progress, notes, abandon } = watched();
  const read = handled(sources.read(request, progress, notes));
  const helper = nth(helpers, 0);
  helper.send({ ready: true });
  abandon.abort(new AttachmentRefusal('unresponsive', { cause: 'abandoned' }));
  await expect(read).rejects.toMatchObject({ reason: 'unresponsive' });
  await vi.waitFor(() => expect(kills).toEqual([{ pid: helper.pid, signal: 'SIGKILL' }]));
});

test('a signal the operating system refuses is logged instead of thrown, and dispose tries again', async () => {
  const { helpers, kills, fork, kill } = fakeHelpers({ refuse: 'EPERM' });
  const { log, warned } = recordingLog();
  const sources = startSources({ fork, kill, log, startDeadlineMs: 1 });
  await expect(reading(sources)).rejects.toMatchObject({
    detail: { cause: 'source-reader-unready' },
  });
  const helper = nth(helpers, 0);
  await vi.waitFor(() => expect(kills).toHaveLength(1));
  expect(warned).toEqual([
    expect.objectContaining({ cause: 'source-reader-stop-failed', code: 'EPERM', pid: helper.pid }),
  ]);
  sources.dispose();
  expect(kills).toHaveLength(2);
});

test('a helper that exits before it answers refuses the read as a storage failure', async () => {
  const { helpers, fork, kill } = fakeHelpers();
  const sources = startSources({ fork, kill });
  const read = reading(sources);
  const helper = nth(helpers, 0);
  helper.send({ ready: true });
  helper.exit(1);
  await expect(read).rejects.toMatchObject({
    reason: 'storage-failed',
    detail: { cause: 'source-reader-exited', code: 'exit-1' },
  });
});

test("a helper's refusal or failure rejects the read with what the attachment store reports", async () => {
  const { helpers, fork, kill } = fakeHelpers();
  const sources = startSources({ fork, kill });
  const refused = reading(sources);
  const failed = reading(sources);
  nth(helpers, 0).send({ ready: true });
  nth(helpers, 1).send({ ready: true });
  nth(helpers, 0).send({ id: 1, ok: false, refusal: { reason: 'unreadable', code: 'EIO' } });
  nth(helpers, 1).send({ id: 2, ok: false, failure: { message: 'disk full', code: 'ENOSPC' } });
  await expect(refused).rejects.toBeInstanceOf(AttachmentRefusal);
  await expect(refused).rejects.toMatchObject({ reason: 'unreadable', detail: { code: 'EIO' } });
  const failure = await failed.catch((error: unknown) => error);
  expect(failure).not.toBeInstanceOf(AttachmentRefusal);
  expect(errnoCode(failure)).toBe('ENOSPC');
});

test('a download mark the helper could not copy and a source it could not close reach the notes', async () => {
  const { helpers, fork, kill } = fakeHelpers();
  const sources = startSources({ fork, kill });
  const { progress, notes, unmarked, closeFailures } = watched();
  const read = handled(sources.read(request, progress, notes));
  const helper = nth(helpers, 0);
  helper.send({ ready: true });
  helper.send({ id: 1, unmarked: 'ENOTSUP' });
  helper.send({ id: 1, ok: true, ...digests });
  await read;
  helper.send({ id: 1, released: true, code: 'EIO' });
  expect(unmarked).toEqual(['ENOTSUP']);
  expect(closeFailures).toEqual(['EIO']);
});

test('a malformed message refuses the read and stops the helper', async () => {
  const { helpers, fork, kill } = fakeHelpers();
  const sources = startSources({ fork, kill });
  const read = reading(sources);
  const helper = nth(helpers, 0);
  helper.send({ ready: true });
  helper.send({ id: 1, ok: true, original: 'not a digest' });
  await expect(read).rejects.toMatchObject({
    reason: 'storage-failed',
    detail: { cause: 'source-reader-malformed' },
  });
  expect(helper.sent.at(-1)).toEqual({ stop: true });
});

test('a helper that never becomes ready is signalled after its start deadline, the read refused, and it gets no work', async () => {
  const { helpers, kills, fork, kill } = fakeHelpers();
  const sources = startSources({ fork, kill, startDeadlineMs: 1 });
  await expect(reading(sources)).rejects.toMatchObject({
    reason: 'storage-failed',
    detail: { cause: 'source-reader-unready' },
  });
  const helper = nth(helpers, 0);
  await vi.waitFor(() => expect(kills).toEqual([{ pid: helper.pid, signal: 'SIGKILL' }]));
  expect(helper.sent).toEqual([]);
});

test('a helper that spawns only after its start deadline is signalled when it spawns, told to stop when ready, and gets no work', async () => {
  const { helpers, kills, fork, kill } = fakeHelpers({ unspawned: true });
  const sources = startSources({ fork, kill, startDeadlineMs: 1 });
  await expect(reading(sources)).rejects.toMatchObject({
    detail: { cause: 'source-reader-unready' },
  });
  const helper = nth(helpers, 0);
  await vi.waitFor(() => expect(helper.pidReads).toBeGreaterThan(0));
  expect(kills).toEqual([]);
  helper.spawn(4_100);
  expect(kills).toEqual([{ pid: 4_100, signal: 'SIGKILL' }]);
  helper.send({ ready: true });
  expect(helper.sent).toEqual([{ stop: true }]);
  expect(requestsIn(helper)).toEqual([]);
});

test('a helper that answers but never releases its source is stopped at its release deadline with a diagnostic, and the answer stands', async () => {
  const { helpers, fork, kill } = fakeHelpers();
  const { log, warned } = recordingLog();
  const sources = startSources({ fork, kill, log, releaseDeadlineMs: 1, stopGraceMs: 60_000 });
  const read = reading(sources);
  const helper = nth(helpers, 0);
  helper.send({ ready: true });
  helper.send({ id: 1, ok: true, ...digests });
  await expect(read).resolves.toEqual(digests);
  await vi.waitFor(() => expect(helper.sent.at(-1)).toEqual({ stop: true }));
  expect(warned).toEqual([
    expect.objectContaining({ cause: 'source-reader-release-timeout', deadlineMs: 1 }),
  ]);
  const next = reading(sources);
  expect(helpers).toHaveLength(2);
  sources.dispose();
  await expect(next).rejects.toMatchObject({ reason: 'cancelled' });
});

test('a fatal error the helper reports is logged, and its exit refuses the read', async () => {
  const { helpers, fork, kill } = fakeHelpers();
  const { log, errors } = recordingLog();
  const sources = startSources({ fork, kill, log });
  const read = reading(sources);
  const helper = nth(helpers, 0);
  helper.send({ ready: true });
  helper.fatal('FatalError', 'v8 heap');
  expect(errors).toEqual([
    {
      event: 'chat-attachments.source-reader.error',
      err: { type: 'FatalError', location: 'v8 heap' },
    },
  ]);
  helper.exit(null);
  await expect(read).rejects.toMatchObject({
    reason: 'storage-failed',
    detail: { cause: 'source-reader-exited', code: 'exit-signal' },
  });
});

test('dispose refuses the read in flight, tells its helper to stop, and refuses every later read', async () => {
  const { helpers, kills, fork, kill } = fakeHelpers();
  const sources = startSources({ fork, kill });
  const inFlight = reading(sources);
  const helper = nth(helpers, 0);
  helper.send({ ready: true });
  sources.dispose();
  await expect(inFlight).rejects.toMatchObject({
    reason: 'cancelled',
    detail: { cause: 'source-reader-stopped' },
  });
  expect(helper.sent.at(-1)).toEqual({ stop: true });
  await vi.waitFor(() => expect(kills).toEqual([{ pid: helper.pid, signal: 'SIGKILL' }]));
  await expect(reading(sources)).rejects.toMatchObject({ reason: 'cancelled' });
  expect(helpers).toHaveLength(1);
});

test('dispose settles once every helper it told to stop has exited, and not before', async () => {
  const { helpers, fork, kill } = fakeHelpers();
  const sources = startSources({ fork, kill, stopGraceMs: 60_000, disposeDeadlineMs: 60_000 });
  const reads = [reading(sources), reading(sources)];
  for (const helper of helpers) helper.send({ ready: true });
  let settled = false;
  const disposed = sources.dispose().then(() => {
    settled = true;
  });
  await Promise.allSettled(reads);
  expect(helpers.map((helper) => helper.sent.at(-1))).toEqual([{ stop: true }, { stop: true }]);
  nth(helpers, 0).exit(null);
  await new Promise((resolve) => setImmediate(resolve));
  expect(settled).toBe(false);
  nth(helpers, 1).exit(null);
  await disposed;
});

test('dispose stops waiting at its deadline for a helper that never exits, after signalling it, and says how many were still running', async () => {
  const { helpers, kills, fork, kill } = fakeHelpers();
  const { log, warned } = recordingLog();
  const sources = startSources({ fork, kill, log, disposeDeadlineMs: 20 });
  const read = reading(sources);
  const helper = nth(helpers, 0);
  helper.send({ ready: true });
  await sources.dispose();
  await expect(read).rejects.toMatchObject({ reason: 'cancelled' });
  expect(kills).toEqual([{ pid: helper.pid, signal: 'SIGKILL' }]);
  expect(warned).toEqual([
    expect.objectContaining({ cause: 'source-reader-dispose-timeout', deadlineMs: 20, running: 1 }),
  ]);
});

const otherWorkBoundMs = 5_000;
const helperExitBoundMs = 10_000;
const holdBoundMs = 10_000;
const children: ChildProcess[] = [];
const disposers: (() => void)[] = [];
const writers: number[] = [];
let home: string;

function forkHelper(): AttachmentSourceProcess {
  const child = fork(
    new URL('./chat-attachment-source-host.fixture.test-helper.ts', import.meta.url),
    [],
    { execArgv: ['--conditions=development'], stdio: ['ignore', 'ignore', 'inherit', 'ipc'] },
  );
  children.push(child);
  let spawned = false;
  child.once('spawn', () => {
    spawned = true;
  });
  return {
    get pid() {
      return isRunning(child) ? child.pid : undefined;
    },
    postMessage: (message) => {
      child.send(message, () => undefined);
    },
    on: (event: 'spawn' | 'message' | 'exit' | 'error', listener: Listener) => {
      const forward = listener as (...values: unknown[]) => void;
      if (event === 'error')
        child.on('error', (error: Error) => {
          forward(error.name, error.message);
          if (!spawned) child.emit('exit', null, null);
        });
      else child.on(event, forward);
      return child;
    },
  };
}

function isRunning(child: ChildProcess): boolean {
  return child.exitCode === null && child.signalCode === null;
}

function exitOf(child: ChildProcess): Promise<unknown> {
  return isRunning(child) ? once(child, 'exit') : Promise.resolve();
}

async function settlesWithin<T>(
  work: Promise<T>,
  ms: number,
): Promise<{ settled: true; value: T } | { settled: false }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<{ settled: false }>((resolve) => {
    timer = setTimeout(() => resolve({ settled: false }), ms);
  });
  try {
    return await Promise.race([
      work.then((value) => ({ settled: true as const, value })),
      deadline,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function writerOnceHeld(fifo: string, ms: number): Promise<number | undefined> {
  const deadline = performance.now() + ms;
  for (;;) {
    try {
      return openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK);
    } catch (error) {
      if (errnoCode(error) !== 'ENXIO') throw error;
    }
    if (performance.now() > deadline) return undefined;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

beforeEach(() => {
  home = realpathSync.native(mkdtempSync(join(tmpdir(), 'ok-attachment-source-')));
  touched.clear();
});

afterEach(async () => {
  for (const dispose of disposers.splice(0)) dispose();
  await Promise.all(
    children.splice(0).map((child) => {
      const exited = exitOf(child);
      if (isRunning(child)) child.kill('SIGKILL');
      return exited;
    }),
  );
  for (const writer of writers.splice(0)) closeSync(writer);
  rmSync(home, { recursive: true, force: true });
});

test('a file from outside the brain is copied by a helper process, and Desktop main never touches it', async () => {
  const sources = createProcessAttachmentSources({ fork: forkHelper });
  disposers.push(() => sources.dispose());
  const store = createChatAttachments({ home, sources });
  const draft = await store.dispatch('project', { kind: 'create' });
  if (!draft.ok || draft.kind !== 'create') throw new Error('draft not created');
  const outside = join(home, 'outside');
  mkdirSync(outside);
  const source = join(outside, 'photo.png');
  const bytes = new Uint8Array(70_000).map((_, index) => index % 251);
  writeFileSync(source, bytes);
  const staged = await store.dispatch('project', {
    kind: 'stage-path',
    draftId: draft.draftId,
    path: source,
  });
  expect(staged).toMatchObject({ ok: true, kind: 'stage', sizeBytes: 70_000, reused: false });
  if (!staged.ok || staged.kind !== 'stage') throw new Error('file not staged');
  expect(new Uint8Array(readFileSync(staged.path))).toEqual(bytes);
  expect([...touched].some((path) => path.startsWith(draft.directory))).toBe(true);
  expect([...touched].filter((path) => path.startsWith(outside))).toEqual([]);
});

test.skipIf(process.platform === 'win32')(
  'sources that stop answering hold only their own helpers: other attachment work finishes while every hold is active, and stopping them refuses the stagings and ends the helpers',
  async () => {
    const sources = createProcessAttachmentSources({
      fork: forkHelper,
      disposeDeadlineMs: 2 * helperExitBoundMs,
    });
    disposers.push(() => sources.dispose());
    const store = createChatAttachments({
      home,
      sources,
      stagingLimits: { inspectMs: 600_000, idleMs: 600_000 },
    });
    const draft = await store.dispatch('project', { kind: 'create' });
    if (!draft.ok || draft.kind !== 'create') throw new Error('draft not created');
    const share = join(home, 'share');
    mkdirSync(share);
    const stuck = [1, 2, 3, 4].map((index) => {
      const path = join(share, `photo-${index}.png.stuck`);
      writeFileSync(path, 'never read');
      execFileSync('mkfifo', [`${path}.fifo`]);
      return path;
    });
    const note = join(home, 'note.txt');
    writeFileSync(note, 'quick note');
    let stagingsSettled = 0;
    const stalled = stuck.map((path) =>
      store
        .dispatch('project', { kind: 'stage-path', draftId: draft.draftId, path })
        .finally(() => {
          stagingsSettled += 1;
        }),
    );
    for (const path of stuck) {
      const writer = await writerOnceHeld(`${path}.fifo`, holdBoundMs);
      expect(writer, `${path} was never held`).toBeTypeOf('number');
      if (writer !== undefined) writers.push(writer);
    }
    const stuckHelpers = children.slice(0, stuck.length);
    const other = await settlesWithin(
      (async (): Promise<ChatAttachmentResult[]> => {
        const otherDraft = await store.dispatch('other-project', { kind: 'create' });
        if (!otherDraft.ok || otherDraft.kind !== 'create') return [otherDraft];
        return [
          otherDraft,
          await store.dispatch('other-project', {
            kind: 'stage-path',
            draftId: otherDraft.draftId,
            path: note,
          }),
          await store.dispatch('other-project', {
            kind: 'stage',
            draftId: otherDraft.draftId,
            name: 'pasted.txt',
            bytes: new TextEncoder().encode('pasted'),
          }),
        ];
      })(),
      otherWorkBoundMs,
    );
    expect(other).toMatchObject({
      settled: true,
      value: [
        { ok: true, kind: 'create' },
        { ok: true, kind: 'stage', sizeBytes: 10, reused: false },
        { ok: true, kind: 'stage', sizeBytes: 6, reused: false },
      ],
    });
    expect(stagingsSettled).toBe(0);
    expect(stuckHelpers.filter(isRunning)).toHaveLength(stuck.length);
    const disposed = sources.dispose();
    expect(await Promise.all(stalled)).toEqual(
      stuck.map(() => ({ ok: false, reason: 'cancelled' })),
    );
    expect(await settlesWithin(disposed, helperExitBoundMs)).toMatchObject({ settled: true });
    expect(stuckHelpers.filter(isRunning)).toEqual([]);
    expect([...touched].some((path) => path.startsWith(draft.directory))).toBe(true);
    expect([...touched].filter((path) => path.startsWith(share))).toEqual([]);
  },
);
