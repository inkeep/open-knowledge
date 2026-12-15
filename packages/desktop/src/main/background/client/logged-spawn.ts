import { type ChildProcess, spawn } from 'node:child_process';
import { appendFileSync, closeSync, mkdirSync, openSync } from 'node:fs';
import { dirname } from 'node:path';

export type HostLog = (fields: Record<string, unknown>, message: string) => void;

function openHostStderr(logPath: string, warn: HostLog): number | 'ignore' {
  try {
    mkdirSync(dirname(logPath), { recursive: true, mode: 0o700 });
    return openSync(logPath, 'a', 0o600);
  } catch (err) {
    warn(
      { err, logPath },
      'could not open the background host log; the host starts without its stderr captured',
    );
    return 'ignore';
  }
}

function logSpawnFailure(logPath: string, error: Error, warn: HostLog): void {
  const row = {
    level: 50,
    time: new Date().toISOString(),
    pid: process.pid,
    name: 'background-host',
    phase: 'host-spawn-failed',
    error: error.message,
  };
  try {
    appendFileSync(logPath, `${JSON.stringify(row)}\n`, { mode: 0o600 });
  } catch (err) {
    warn({ err, logPath }, 'could not write the failed start to the background host log');
  }
}

export function spawnLoggedProcess(
  spec: {
    readonly file: string;
    readonly args: readonly string[];
    readonly env: NodeJS.ProcessEnv;
  },
  logPath: string,
  warn: HostLog,
): ChildProcess {
  const stderr = openHostStderr(logPath, warn);
  try {
    const child = spawn(spec.file, [...spec.args], {
      detached: true,
      stdio: ['ignore', 'ignore', stderr],
      windowsHide: true,
      env: spec.env,
    });
    child.once('error', (error) => logSpawnFailure(logPath, error, warn));
    return child;
  } finally {
    if (typeof stderr === 'number') closeSync(stderr);
  }
}
