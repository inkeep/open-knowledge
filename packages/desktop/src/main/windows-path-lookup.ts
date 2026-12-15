import { spawn } from 'node:child_process';
import { firstWhereExecutable, windowsWherePathArgs } from '../shared/windows-env.ts';
import { PROBE_TIMEOUT_MS, type ProbeTimers } from './claude-readiness.ts';
import { getLogger } from './desktop-logger.ts';

export interface PathLookupChild {
  onOutput(cb: (text: string) => void): void;
  onClose(cb: (code: number | null) => void): void;
  onError(cb: (err: Error) => void): void;
  kill(): void;
}

export type PathLookupSpawn = (file: string, args: readonly string[]) => PathLookupChild;

export type PathLookupAnswer =
  | { readonly kind: 'answered'; readonly path: string | null }
  | { readonly kind: 'no-answer' };

const NO_ANSWER: PathLookupAnswer = { kind: 'no-answer' };

const WHERE_MATCHED_EXIT = 0;
const WHERE_NO_MATCH_EXIT = 1;

function answerFromWhereClose(code: number | null, output: string): PathLookupAnswer {
  if (code === WHERE_MATCHED_EXIT) return { kind: 'answered', path: firstWhereExecutable(output) };
  if (code === WHERE_NO_MATCH_EXIT) return { kind: 'answered', path: null };
  return NO_ANSWER;
}

export function lookUpOnWindowsPath(
  spawnWhere: PathLookupSpawn,
  whereExe: string,
  command: string,
  timers: ProbeTimers,
  timeoutMs: number = PROBE_TIMEOUT_MS,
): Promise<PathLookupAnswer> {
  let child: PathLookupChild;
  try {
    child = spawnWhere(whereExe, windowsWherePathArgs(command));
  } catch (err) {
    getLogger('windows-terminal-shells').warn(
      { command, found: false, err },
      'where.exe lookup gave no answer',
    );
    return Promise.resolve(NO_ANSWER);
  }
  return new Promise((resolve) => {
    let output = '';
    let settled = false;
    const timer = timers.setTimer(() => {
      child.kill();
      finish(NO_ANSWER, { timedOut: true, timeoutMs });
    }, timeoutMs);
    function finish(answer: PathLookupAnswer, outcome: Record<string, unknown>): void {
      if (settled) return;
      settled = true;
      timers.clearTimer(timer);
      const record = {
        command,
        found: answer.kind === 'answered' && answer.path !== null,
        ...outcome,
      };
      if (answer.kind === 'no-answer') {
        getLogger('windows-terminal-shells').warn(record, 'where.exe lookup gave no answer');
      } else {
        getLogger('windows-terminal-shells').info(record, 'where.exe lookup settled');
      }
      resolve(answer);
    }
    child.onOutput((text) => {
      output += text;
    });
    child.onError((err) => finish(NO_ANSWER, { err }));
    child.onClose((code) => finish(answerFromWhereClose(code, output), { exitCode: code }));
  });
}

export function spawnPathLookup(
  file: string,
  args: readonly string[],
  env: Record<string, string | undefined>,
): PathLookupChild {
  const child = spawn(file, [...args], {
    stdio: ['ignore', 'pipe', 'ignore'],
    shell: false,
    windowsHide: true,
    env,
  });
  return {
    onOutput: (cb) => {
      const { stdout } = child;
      if (!stdout) return;
      stdout.setEncoding('utf8');
      stdout.on('data', cb);
    },
    onClose: (cb) => {
      child.on('close', (code) => cb(code));
    },
    onError: (cb) => {
      child.on('error', cb);
    },
    kill: () => {
      child.kill();
    },
  };
}
