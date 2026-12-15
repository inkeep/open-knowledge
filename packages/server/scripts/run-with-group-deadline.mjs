import { spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { constants } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const GROUP_DEADLINE_RUNNER = fileURLToPath(import.meta.url);
export const GROUP_DEADLINE_EXIT = 124;
const STOP_GRACE_MS = 5_000;
const INTERRUPTS = ['SIGINT', 'SIGTERM', 'SIGHUP'];
const LIFELINE_RELEASE_TOKEN = 'release';
const GROUP_GUARD = [
  "trap '' INT TERM HUP",
  `( trap '' INT TERM HUP QUIT TSTP; read -r token <&3; case "$token" in ${LIFELINE_RELEASE_TOKEN}) ;; *) kill -s TERM 0; command -p sleep ${STOP_GRACE_MS / 1000}; kill -s KILL 0 ;; esac ) </dev/null >/dev/null 2>&1 &`,
  'trap - INT TERM HUP',
  'exec "$@" 3<&-',
].join('\n');

const exitCodeOf = (code, signal) => (signal === null ? code : 128 + constants.signals[signal]);

function runInGroup(deadlineMs, command, args) {
  const child = spawn('/bin/sh', ['-c', GROUP_GUARD, 'sh', command, ...args], {
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
  });
  const lifeline = child.stdio[3];
  lifeline.on('error', () => {});
  lifeline.resume();
  child.stdout.pipe(process.stdout);
  child.stderr.pipe(process.stderr);
  const drained = Promise.all(
    [child.stdout, child.stderr].map(
      (stream) => new Promise((resolve) => stream.once('close', resolve)),
    ),
  );
  const stopGroup = () => {
    if (!lifeline.writableEnded) lifeline.end();
  };
  for (const signal of INTERRUPTS) process.on(signal, stopGroup);
  let stopped = false;
  const deadline = setTimeout(() => {
    stopped = true;
    process.stderr.write(
      `${command} did not finish within ${deadlineMs}ms, so its process group was sent SIGTERM, and SIGKILL ${STOP_GRACE_MS}ms later if any of it was still running\n`,
    );
    stopGroup();
  }, deadlineMs);
  child.once('error', (error) => {
    clearTimeout(deadline);
    process.stderr.write(`${command}: ${error.message}\n`);
    process.exitCode = 127;
  });
  child.once('exit', (code, signal) => {
    clearTimeout(deadline);
    process.exitCode = stopped ? GROUP_DEADLINE_EXIT : exitCodeOf(code, signal);
    const outlived = setTimeout(() => {
      process.stderr.write(
        `${command} ended, but a process it started still held its output ${STOP_GRACE_MS}ms later, so its process group was stopped\n`,
      );
      stopGroup();
    }, STOP_GRACE_MS);
    drained.then(() => {
      clearTimeout(outlived);
      if (!lifeline.writableEnded) lifeline.end(`${LIFELINE_RELEASE_TOKEN}\n`);
    });
  });
  child.once('close', () => {
    for (const signal of INTERRUPTS) process.off(signal, stopGroup);
  });
}

function runWithoutGroup(deadlineMs, command, args) {
  const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.pipe(process.stdout);
  child.stderr.pipe(process.stderr);
  let stopped = false;
  const deadline = setTimeout(() => {
    stopped = true;
    process.stderr.write(`${command} did not finish within ${deadlineMs}ms, so it was stopped\n`);
    child.kill();
  }, deadlineMs);
  child.once('error', (error) => {
    clearTimeout(deadline);
    process.stderr.write(`${command}: ${error.message}\n`);
    process.exitCode = 127;
  });
  child.once('close', (code, signal) => {
    clearTimeout(deadline);
    process.exitCode = stopped ? GROUP_DEADLINE_EXIT : exitCodeOf(code, signal);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const [deadlineText, command, ...args] = process.argv.slice(2);
  const deadlineMs = Number(deadlineText);
  if (!Number.isSafeInteger(deadlineMs) || deadlineMs < 1 || command === undefined) {
    process.stderr.write('usage: run-with-group-deadline.mjs <deadline-ms> <command> [args...]\n');
    process.exitCode = 2;
  } else {
    for (const stream of [process.stdout, process.stderr]) stream.on('error', () => {});
    if (process.platform === 'win32') runWithoutGroup(deadlineMs, command, args);
    else runInGroup(deadlineMs, command, args);
  }
}
