import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { onTestFinished } from 'vitest';

export function watchLauncher(
  child: ChildProcessWithoutNullStreams,
  options: { group?: boolean } = {},
) {
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
    stderr += chunk;
  });
  onTestFinished(() => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    if (options.group) process.kill(-(child.pid as number), 'SIGKILL');
    else child.kill('SIGKILL');
  });
  return {
    stderr: () => stderr,
    until: (ready: (stderr: string) => boolean, limitMs = 10_000) =>
      new Promise<void>((resolve, reject) => {
        const settle = (error?: Error) => {
          clearTimeout(timer);
          child.stderr.off('data', check);
          child.off('exit', exited);
          if (error) reject(error);
          else resolve();
        };
        const check = () => {
          if (ready(stderr)) settle();
        };
        const exited = () =>
          settle(new Error(`the launcher exited first; stderr so far: ${JSON.stringify(stderr)}`));
        const timer = setTimeout(
          () =>
            settle(
              new Error(`no output within ${limitMs}ms; stderr so far: ${JSON.stringify(stderr)}`),
            ),
          limitMs,
        );
        child.stderr.on('data', check);
        child.once('exit', exited);
        check();
      }),
  };
}
