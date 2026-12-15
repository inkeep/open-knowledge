import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import type { AttachmentSourceMessage } from '../shared/chat-attachment-source-protocol.ts';
import { setupAttachmentSourceHost } from './chat-attachment-source-host.ts';

const tools = vi.hoisted(() => ({
  pending: [] as { readonly file: string; readonly signal: AbortSignal | undefined }[],
  callRecorded: Promise.withResolvers<void>(),
}));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    execFile: (
      file: string,
      _args: readonly string[],
      options: { readonly signal?: AbortSignal },
      done: (error: Error | null, stdout: string, stderr: string) => void,
    ) => {
      tools.pending.push({ file, signal: options.signal });
      options.signal?.addEventListener('abort', () =>
        done(Object.assign(new Error('aborted'), { name: 'AbortError' }), '', ''),
      );
      tools.callRecorded.resolve();
    },
  };
});

const homes: string[] = [];

afterEach(() => {
  tools.pending.splice(0);
  tools.callRecorded = Promise.withResolvers<void>();
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function hosted(
  signals: () => readonly (AbortSignal | undefined)[],
  read?: Parameters<typeof setupAttachmentSourceHost>[1],
) {
  const sent: AttachmentSourceMessage[] = [];
  const stops: (boolean | undefined)[][] = [];
  let deliver: (event: { data: unknown }) => void = () => {
    throw new Error('the host registered no message handler');
  };
  setupAttachmentSourceHost(
    {
      on: (_event, handler) => {
        deliver = handler;
      },
      postMessage: (value) => {
        sent.push(value);
      },
    },
    read,
    () => void stops.push(signals().map((signal) => signal?.aborted)),
  );
  return { sent, stops, deliver: (data: unknown) => deliver({ data }) };
}

test('a read that waits through its progress between copy polls wakes and reports movement', async () => {
  const digest = { hash: 'hash', size: 1 };
  const { sent, deliver } = hosted(
    () => [],
    (_request, progress) => ({
      result: progress.wait(25).then(() => {
        progress.moved();
        return { original: digest, copied: digest };
      }),
      released: Promise.resolve({}),
    }),
  );
  deliver({ id: 1, path: '/share/a.png', destination: '/staging/a/a.png', copyPollMs: 25 });

  await vi.waitFor(() => expect(sent).toContainEqual({ id: 1, moved: true }), {
    timeout: 5_000,
  });
});

test('a stop aborts the signal every read runs with and then stops the helper', () => {
  const signals: AbortSignal[] = [];
  const { sent, stops, deliver } = hosted(
    () => signals,
    (_request, progress) => {
      signals.push(progress.signal);
      return { result: new Promise(() => undefined), released: new Promise(() => undefined) };
    },
  );
  expect(sent).toEqual([{ ready: true }]);
  deliver({ id: 1, path: '/share/a.png', destination: '/staging/a/a.png', copyPollMs: 25 });
  deliver({ id: 2, path: '/share/b.png', destination: '/staging/b/b.png', copyPollMs: 25 });
  expect(signals.map((signal) => signal.aborted)).toEqual([false, false]);
  expect(stops).toEqual([]);
  deliver({ stop: true });
  expect(signals.map((signal) => signal.aborted)).toEqual([true, true]);
  expect(signals[0]?.reason).toMatchObject({ reason: 'unresponsive' });
  expect(stops).toHaveLength(1);
  expect(stops).toEqual([[true, true]]);
});

test.runIf(process.platform === 'darwin')(
  'a stop reaches the file tool the reader is running, so the tool does not outlive the refused file',
  async ({ signal }) => {
    const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'ok-attachment-host-')));
    homes.push(home);
    const source = join(home, 'photo.png');
    writeFileSync(source, new Uint8Array([1, 2, 3]));
    const assembled = join(home, 'assembled');
    mkdirSync(assembled, { mode: 0o700 });
    const { stops, deliver } = hosted(() => tools.pending.map((tool) => tool.signal));
    const callRecorded = tools.callRecorded;
    const cancelWait = () => {
      callRecorded.reject(signal.reason);
      deliver({ stop: true });
    };
    signal.addEventListener('abort', cancelWait, { once: true });
    deliver({ id: 1, path: source, destination: join(assembled, 'photo.png'), copyPollMs: 25 });
    await callRecorded.promise;
    signal.removeEventListener('abort', cancelWait);
    signal.throwIfAborted();
    expect(tools.pending).toHaveLength(1);
    const [tool] = tools.pending;
    expect(tool?.signal?.aborted).toBe(false);
    deliver({ stop: true });
    expect(tool?.signal?.aborted).toBe(true);
    expect(stops).toHaveLength(1);
    expect(stops).toEqual([[true]]);
  },
);
