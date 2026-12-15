import { describe, expect, test } from 'vitest';
import type { ConvertHostIncoming } from '../../../shared/convert-host-protocol.ts';
import { type ConvertHostProcess, createConvertHostClient } from './host-client.ts';

function fakeProcess() {
  const sent: ConvertHostIncoming[] = [];
  const listeners: {
    message: ((message: unknown) => void)[];
    exit: ((code: number | null) => void)[];
  } = {
    message: [],
    exit: [],
  };
  let killed = false;
  const process: ConvertHostProcess = {
    postMessage: (message) => {
      sent.push(message);
    },
    on: ((event: 'message' | 'exit', listener: (value: never) => void) => {
      listeners[event].push(listener as never);
      return process;
    }) as ConvertHostProcess['on'],
    kill: () => {
      killed = true;
      return true;
    },
  };
  return {
    process,
    sent,
    emit: (message: unknown) => {
      for (const listener of listeners.message) listener(message);
    },
    exit: (code: number | null) => {
      for (const listener of listeners.exit) listener(code);
    },
    get killed() {
      return killed;
    },
  };
}

describe('convert host client', () => {
  test('correlates responses and progress with requests and forks once', async () => {
    const fake = fakeProcess();
    let forks = 0;
    let next = 0;
    const client = createConvertHostClient({
      fork: () => {
        forks++;
        return fake.process;
      },
      nativeBindingRoot: null,
      randomUUID: () => `id-${next++}`,
    });
    const progress: [number, number][] = [];
    const first = client.request(
      { kind: 'clear', project: { kind: 'folder', projectDir: '/p', contentDir: '/p', name: 'p' } },
      (done, total) => progress.push([done, total]),
    );
    const second = client.request({
      kind: 'read-conversion',
      project: { kind: 'folder', projectDir: '/p', contentDir: '/p', name: 'p' },
    });
    expect(forks).toBe(1);
    expect(fake.sent.map((message) => message.type === 'request' && message.id)).toEqual([
      'id-0',
      'id-1',
    ]);
    fake.emit({ type: 'progress', id: 'id-0', done: 1, total: 2 });
    fake.emit({ type: 'response', id: 'id-1', ok: true, result: null });
    fake.emit({
      type: 'response',
      id: 'id-0',
      ok: false,
      error: { name: 'FolderLockedError', message: 'busy', code: 'folder-locked' },
    });
    await expect(second).resolves.toBeNull();
    await expect(first).rejects.toMatchObject({
      name: 'FolderLockedError',
      message: 'busy',
      code: 'folder-locked',
    });
    expect(progress).toEqual([[1, 2]]);
    client.dispose();
    expect(fake.sent.at(-1)).toEqual({ type: 'shutdown' });
  });

  test('rejects pending requests when the helper exits', async () => {
    const fake = fakeProcess();
    const client = createConvertHostClient({
      fork: () => fake.process,
      nativeBindingRoot: null,
      randomUUID: () => 'only',
    });
    const pending = client.request({
      kind: 'clear',
      project: { kind: 'folder', projectDir: '/p', contentDir: '/p', name: 'p' },
    });
    fake.exit(1);
    await expect(pending).rejects.toThrow('exited unexpectedly (code 1)');
    await expect(
      client.request({
        kind: 'clear',
        project: { kind: 'folder', projectDir: '/p', contentDir: '/p', name: 'p' },
      }),
    ).rejects.toThrow('The conversion helper stopped: it exited unexpectedly (code 1)');
  });

  test('a closed helper refuses later requests by saying it was closed', async () => {
    const fake = fakeProcess();
    const client = createConvertHostClient({
      fork: () => fake.process,
      nativeBindingRoot: null,
      randomUUID: () => 'only',
    });
    const pending = client.request({
      kind: 'clear',
      project: { kind: 'folder', projectDir: '/p', contentDir: '/p', name: 'p' },
    });
    client.dispose();
    fake.exit(0);
    await expect(pending).rejects.toThrow('The conversion helper was closed');
    await expect(
      client.request({
        kind: 'clear',
        project: { kind: 'folder', projectDir: '/p', contentDir: '/p', name: 'p' },
      }),
    ).rejects.toThrow('The conversion helper was closed');
    expect(fake.sent.at(-1)).toEqual({ type: 'shutdown' });
  });
});
