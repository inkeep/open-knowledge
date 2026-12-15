import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { DEFAULT_SIGTERM_GRACE_MS } from '@inkeep/openknowledge-core';
import { onTestFinished } from 'vitest';

export async function startHeldIpcChild(expectedSignal: 'SIGKILL' | null = null) {
  const child = spawn(
    process.execPath,
    [
      '-e',
      [
        "process.stdin.on('end', () => process.exit(0));",
        'process.stdin.resume();',
        "process.on('message', (message) => process.send({ received: message }));",
        `setTimeout(() => process.exit(70), ${DEFAULT_SIGTERM_GRACE_MS});`,
        "process.send('ready');",
      ].join('\n'),
    ],
    { env: {}, stdio: ['pipe', 'ignore', 'ignore', 'ipc'] },
  );
  let exit: { code: number | null; signal: string | null } | null = null;
  child.once('exit', (code, signal) => {
    exit = { code, signal };
  });
  const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  const input = child.stdin;
  if (input === null) throw new Error('owned IPC child has no stdin handle');
  const inputClosed = once(input, 'close');
  const disconnected = once(child, 'disconnect');
  const joined = Promise.all([exited, inputClosed, disconnected]).then(([result]) => result);
  const ownerErrors: Error[] = [];
  input.on('error', (error) => ownerErrors.push(error));
  let releasing: Promise<void> | undefined;
  const release = () => {
    if (releasing !== undefined) return releasing;
    releasing = (async () => {
      if (!input.destroyed && !input.writableEnded) input.end();
      const result = await joined;
      const expectedExit =
        expectedSignal === null
          ? result.code === 0 && result.signal === null
          : result.code === null && result.signal === expectedSignal;
      if (!expectedExit)
        throw new Error(`owned IPC child closed unexpectedly: ${JSON.stringify(result)}`);
      if (ownerErrors.length > 0) throw new AggregateError(ownerErrors, 'owned stdin failed');
    })();
    return releasing;
  };
  onTestFinished(release);
  const ready = new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) =>
      reject(new Error(`owned IPC child closed before readiness: ${code}/${signal}`)),
    );
    child.once('message', (message) => {
      if (message === 'ready') resolve();
      else reject(new Error('owned IPC child sent an unexpected readiness message'));
    });
  });
  await ready;
  const pid = child.pid;
  if (pid === undefined) throw new Error('owned IPC child has no handle');
  const disconnect = async () => {
    child.disconnect();
    await disconnected;
  };
  return { child, pid, joined, release, disconnect, readExit: () => exit };
}
