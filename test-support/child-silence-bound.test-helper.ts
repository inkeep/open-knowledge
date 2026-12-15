import { type ChildProcess, spawn } from 'node:child_process';
import type { EventEmitter } from 'node:events';
import type { Readable, Writable } from 'node:stream';
// @ts-expect-error untyped ESM script module
import { relayToHeldGroup } from '../scripts/run-in-own-process-group.mjs';

const RUN_IN_OWN_GROUP_WHILE_OWNER_LIVES = [
  '( trap "" INT TERM HUP QUIT TSTP; read -r _ <&3 || kill -s KILL 0 ) >/dev/null 2>&1 &',
  'exec "$@" 3<&-',
].join('\n');

export type ChildRun = {
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  output: string;
};

export type ChildSilenceBoundOptions = {
  cwd: string;
  env: NodeJS.ProcessEnv;
  signal: AbortSignal;
  silenceBoundMs: number | null;
  outputLimitBytes: number;
  onSpawn?: (child: ChildProcess) => void;
  onClose?: (status: number | null, signal: NodeJS.Signals | null) => void;
  onStdout?: (chunk: string) => void;
  reportAbortOutput?: boolean;
};

export function watchForSilence(
  streams: ReadonlyArray<EventEmitter>,
  silenceBoundMs: number,
  onSilent: () => void,
): () => void {
  let timer = setTimeout(onSilent, silenceBoundMs);
  const rearm = () => {
    clearTimeout(timer);
    timer = setTimeout(onSilent, silenceBoundMs);
  };
  for (const stream of streams) stream.on('data', rearm);
  return () => {
    clearTimeout(timer);
    for (const stream of streams) stream.off('data', rearm);
  };
}

export function runChildWithSilenceBound(
  file: string,
  args: ReadonlyArray<string>,
  {
    cwd,
    env,
    signal,
    silenceBoundMs,
    outputLimitBytes,
    onSpawn,
    onClose,
    onStdout,
    reportAbortOutput = false,
  }: ChildSilenceBoundOptions,
): Promise<ChildRun> {
  return new Promise((resolveRun, rejectRun) => {
    const startedAt = performance.now();
    const stdout: string[] = [];
    const stderr: string[] = [];
    const outputSoFar = () => `${stdout.join('')}\n${stderr.join('')}`;
    const describeStop = (reason: string) =>
      `the harness stopped \`${[file, ...args].join(' ')}\` after ${Math.round(performance.now() - startedAt)} ms because it ${reason}; a stop by the harness is not the child's own verdict. Its stdout until the stop:\n${stdout.join('')}\nIts stderr until the stop:\n${stderr.join('')}`;
    const child = spawn(
      '/bin/sh',
      ['-c', RUN_IN_OWN_GROUP_WHILE_OWNER_LIVES, 'sh', file, ...args],
      {
        cwd,
        env,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
      },
    );
    const childStdout = child.stdout as Readable;
    const childStderr = child.stderr as Readable;
    const lifeline = child.stdio[3] as Writable;
    lifeline.on('error', () => {});
    let stopReason: string | undefined;
    const stopChild = (reason: string) => {
      if (stopReason !== undefined) return;
      stopReason = reason;
      console.error(describeStop(reason));
      relayToHeldGroup(child, 'SIGKILL');
    };
    onSpawn?.(child);
    let outputBytes = 0;
    const collect = (chunks: string[], onChunk?: (chunk: string) => void) => (chunk: string) => {
      chunks.push(chunk);
      outputBytes += Buffer.byteLength(chunk);
      if (outputBytes > outputLimitBytes) stopChild(`printed more than ${outputLimitBytes} bytes`);
      onChunk?.(chunk);
    };
    childStdout.setEncoding('utf8').on('data', collect(stdout, onStdout));
    childStderr.setEncoding('utf8').on('data', collect(stderr));
    const release =
      silenceBoundMs === null
        ? () => {}
        : watchForSilence([childStdout, childStderr], silenceBoundMs, () =>
            stopChild(`printed nothing for ${silenceBoundMs} ms`),
          );
    const abortedByOwner = () => {
      if (!reportAbortOutput) {
        relayToHeldGroup(child, 'SIGKILL');
        return;
      }
      stopChild(
        signal.reason instanceof Error
          ? `was aborted by its owner: ${signal.reason.message}`
          : 'was aborted by its owner',
      );
    };
    signal.addEventListener('abort', abortedByOwner, { once: true });
    if (signal.aborted) abortedByOwner();
    child.on('error', (error) => {
      if (child.pid !== undefined) return;
      release();
      signal.removeEventListener('abort', abortedByOwner);
      rejectRun(error);
    });
    child.once('exit', () => lifeline.end('\n'));
    child.on('close', (status, exitSignal) => {
      release();
      signal.removeEventListener('abort', abortedByOwner);
      onClose?.(status, exitSignal);
      if (stopReason !== undefined) {
        rejectRun(
          new Error(
            describeStop(stopReason),
            signal.aborted ? { cause: signal.reason } : undefined,
          ),
        );
      } else if (signal.aborted) {
        rejectRun(signal.reason);
      } else {
        resolveRun({
          status,
          signal: exitSignal,
          stdout: stdout.join(''),
          stderr: stderr.join(''),
          output: outputSoFar(),
        });
      }
    });
  });
}
