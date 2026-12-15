import { execFile, spawn } from 'node:child_process';
import { dirname } from 'node:path';
import type { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect, test } from 'vitest';

const fixture = (file: string) =>
  fileURLToPath(new URL(`../../tests/fixtures/${file}`, import.meta.url));
const timeout = 30_000;
const handoffEnv = () => ({
  NODE_OPTIONS: `--conditions=development --import=${import.meta.resolve('tsx')}`,
  PATH: dirname(process.execPath),
  HOME: process.env.HOME,
  HANDOFF_TEST_TIMEOUT: String(timeout / 2),
});

function startLauncherOnly(signal: AbortSignal) {
  const launcher = spawn(process.execPath, [fixture('interrupt-handoff.mjs')], {
    signal,
    stdio: ['pipe', 'pipe', 'inherit', 'pipe'],
    env: { ...handoffEnv(), HANDOFF_RELEASE_FD: '3' },
  });
  let stdout = '';
  const waiting = new Set<() => void>();
  launcher.stdout.on('data', (chunk: Buffer) => {
    stdout += chunk.toString();
    for (const check of waiting) check();
  });
  const exited = new Promise<number | null>((resolve) => launcher.once('close', resolve));
  const until = (text: string) =>
    new Promise<void>((resolve, reject) => {
      const check = () => {
        if (!stdout.includes(text)) return false;
        waiting.delete(check);
        resolve();
        return true;
      };
      if (check()) return;
      waiting.add(check);
      exited.then(() => check() || reject(new Error(`exited before ${text}: ${stdout}`)));
    });
  const interruptLauncher = () => {
    (launcher.stdio[3] as Writable).write('1');
    launcher.kill('SIGINT');
  };
  return { launcher, until, interruptLauncher, exited, output: () => stdout };
}

function startWorkerAsLauncher(signal: AbortSignal) {
  const worker = spawn(process.execPath, [fixture('interrupt-handoff.mjs'), 'upload'], {
    signal,
    stdio: ['pipe', 'pipe', 'inherit', 'ipc'],
    env: { ...handoffEnv(), OK_UPLOAD_HANDOFF: '1' },
  });
  worker.on('message', (message) => {
    if (message === 'upload-ready') worker.send('upload-start');
  });
  let stdout = '';
  const waiting = new Set<() => void>();
  worker.stdout?.on('data', (chunk: Buffer) => {
    stdout += chunk.toString();
    for (const check of waiting) check();
  });
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
    worker.once('close', (code, exitSignal) => resolve({ code, signal: exitSignal })),
  );
  const disconnected = new Promise<void>((resolve) => worker.once('disconnect', resolve));
  const until = (text: string) =>
    new Promise<void>((resolve, reject) => {
      const check = () => {
        if (!stdout.includes(text)) return false;
        waiting.delete(check);
        resolve();
        return true;
      };
      if (check()) return;
      waiting.add(check);
      closed.then(() => check() || reject(new Error(`exited before ${text}: ${stdout}`)));
    });
  return { worker, until, closed, disconnected, output: () => stdout };
}

test.skipIf(process.platform === 'win32')(
  "the launcher's copy of a terminal interrupt the upload already counted does not end it after release",
  async ({ signal }) => {
    const run = startWorkerAsLauncher(signal);
    run.worker.on('message', (message) => {
      if (message === 'upload-release') run.worker.send('upload-release');
    });
    await run.until('receiver ');
    run.worker.kill('SIGINT');
    await run.until('cleanup started');
    run.worker.stdin?.write('release\n');
    await run.until('released');
    await run.disconnected;
    run.worker.kill('SIGINT');
    run.worker.stdin?.end('finish\n');
    expect(await run.closed).toEqual({ code: 130, signal: null });
    expect(run.output()).toContain('cleanup finished');
  },
  timeout,
);

test.skipIf(process.platform === 'win32')(
  'a delayed IPC copy of a terminal interrupt lets the released upload finish cleanup',
  async ({ signal }) => {
    const run = startWorkerAsLauncher(signal);
    run.worker.stdin?.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code !== 'EPIPE') throw error;
    });
    await run.until(`receiver ${run.worker.pid} tty=`);
    run.worker.kill('SIGINT');
    await run.until('cleanup started');
    run.worker.stdin?.write('release\n');
    await run.until('released');
    run.worker.send('upload-interrupt', () => {});
    run.worker.send('upload-release', () => {});
    await run.disconnected;
    run.worker.stdin?.end('finish\n');
    expect(await run.closed, run.output()).toEqual({ code: 130, signal: null });
    expect(run.output()).toContain('cleanup finished');
  },
  timeout,
);

test.skipIf(process.platform === 'win32')(
  'one terminal interrupt lets the delegated command finish cancellation',
  async ({ signal }) => {
    const { stdout } = await promisify(execFile)(
      '/usr/bin/python3',
      [fixture('interrupt-handoff.py'), process.execPath, fixture('interrupt-handoff.mjs')],
      {
        signal,
        env: handoffEnv(),
      },
    );
    expect(stdout).toContain('read sample');
    expect(stdout).toContain('cleanup started');
    expect(stdout).toContain('launcher exit 130');
    expect(stdout).toContain('cleanup finished');
  },
  timeout,
);

test.skipIf(process.platform === 'win32')(
  'an interrupt sent only to the launcher cancels the running upload',
  async ({ signal }) => {
    const run = startLauncherOnly(signal);
    await run.until('receiver ');
    run.interruptLauncher();
    await run.until('cleanup started');
    run.launcher.stdin.end('finish\n');
    expect(await run.exited).toBe(130);
    expect(run.output()).toContain('cleanup finished');
    expect(run.output()).not.toContain('receiver observed interrupt');
  },
  timeout,
);

test.skipIf(process.platform === 'win32')(
  'a released upload worker still accepts an interrupt already relayed by the launcher',
  async ({ signal }) => {
    const run = startWorkerAsLauncher(signal);
    run.worker.once('disconnect', () => run.worker.stdin?.end());
    await run.until('receiver ');
    run.worker.stdin?.write('release\n');
    await run.until('released');
    run.worker.send('upload-interrupt', () => {});
    expect(await run.closed, run.output()).toEqual({ code: 130, signal: null });
  },
  timeout,
);

test(
  'a second launcher-only interrupt ends the upload worker before release acknowledgment',
  async ({ signal }) => {
    const run = startWorkerAsLauncher(signal);
    run.worker.stdin?.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code !== 'EPIPE') throw error;
    });
    run.worker.once('disconnect', () => run.worker.stdin?.end('finish\n'));
    await run.until('receiver ');
    run.worker.send('upload-interrupt');
    await run.until('cleanup started');
    run.worker.stdin?.write('release\n');
    await run.until('released');
    run.worker.send('upload-interrupt', () => {});
    run.worker.send('upload-release', () => {});
    expect(await run.closed, run.output()).toEqual({ code: 130, signal: null });
    expect(run.output()).not.toContain('cleanup finished');
  },
  timeout,
);

test.skipIf(process.platform === 'win32')(
  'an interrupt sent only to the launcher reaches a worker still running after it released the upload',
  async ({ signal }) => {
    const run = startLauncherOnly(signal);
    await run.until('receiver ');
    run.launcher.stdin.write('release\n');
    await run.until('released');
    run.interruptLauncher();
    expect(await run.exited, run.output()).toBe(130);
  },
  timeout,
);
