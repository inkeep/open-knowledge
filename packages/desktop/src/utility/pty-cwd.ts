import { spawnSync } from 'node:child_process';
import { readlinkSync } from 'node:fs';

const LSOF_PATH = '/usr/sbin/lsof';
export const PTY_CWD_READ_TIMEOUT_MS = 400;

export type ReadPtyCwds = (pids: readonly number[]) => ReadonlyMap<number, string>;

interface PtyCwdLogger {
  warn: (o: Record<string, unknown>) => void;
}

export function parseLsofCwds(output: string): Map<number, string> {
  const cwds = new Map<number, string>();
  let pid: number | null = null;
  for (const line of output.split('\n')) {
    if (line.startsWith('p')) {
      const parsed = Number(line.slice(1));
      pid = Number.isInteger(parsed) && parsed > 0 ? parsed : null;
    } else if (line.startsWith('n') && line.length > 1 && pid !== null) {
      cwds.set(pid, line.slice(1));
    }
  }
  return cwds;
}

function readProcCwds(pids: readonly number[], logger?: PtyCwdLogger): Map<number, string> {
  const cwds = new Map<number, string>();
  for (const pid of pids) {
    try {
      cwds.set(pid, readlinkSync(`/proc/${pid}/cwd`));
    } catch (error) {
      logger?.warn({
        event: 'pty-host-cwd-read-failed',
        code: (error as NodeJS.ErrnoException | null)?.code ?? 'unknown',
      });
    }
  }
  return cwds;
}

function readLsofCwds(pids: readonly number[], logger?: PtyCwdLogger): Map<number, string> {
  const result = spawnSync(
    LSOF_PATH,
    ['-a', '-b', '-w', '-n', '-P', '-d', 'cwd', '-F', 'pn', '-p', pids.join(',')],
    {
      encoding: 'utf8',
      env: { ...process.env, LC_ALL: 'en_US.UTF-8' },
      timeout: PTY_CWD_READ_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    },
  );
  if (result.error !== undefined || result.signal !== null) {
    logger?.warn({
      event: 'pty-host-cwd-read-failed',
      code: (result.error as NodeJS.ErrnoException | undefined)?.code ?? result.signal,
    });
    return new Map();
  }
  const cwds = parseLsofCwds(result.stdout);
  if (cwds.size < pids.length) {
    logger?.warn({
      event: 'pty-host-cwd-read-incomplete',
      requested: pids.length,
      read: cwds.size,
      status: result.status,
    });
  }
  return cwds;
}

export function readPtyCwds(
  platform: NodeJS.Platform,
  pids: readonly number[],
  logger?: PtyCwdLogger,
): ReadonlyMap<number, string> {
  switch (platform) {
    case 'linux':
      return readProcCwds(pids, logger);
    case 'darwin':
      return readLsofCwds(pids, logger);
    default:
      return new Map();
  }
}
