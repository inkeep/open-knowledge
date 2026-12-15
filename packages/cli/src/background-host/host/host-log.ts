import {
  closeSync,
  copyFileSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  renameSync,
  rmdirSync,
  rmSync,
  truncateSync,
  writeSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import pino, { type Logger } from 'pino';

const HOST_LOG_MAX_BYTES = 10 * 1024 * 1024;
const HOST_LOG_CHECK_MS = 60_000;

function removeStaleRotationStaging(path: string): void {
  const prefix = `${basename(path)}.rotate-`;
  for (const entry of readdirSync(dirname(path), { withFileTypes: true })) {
    if (entry.isDirectory() && entry.name.startsWith(prefix))
      rmSync(join(dirname(path), entry.name), { recursive: true, force: true });
  }
}

function openLogAppender(path: string) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const fd = openSync(path, 'a', 0o600);
  const logger = pino(
    {
      name: 'background-host',
      base: { pid: process.pid },
      timestamp: pino.stdTimeFunctions.isoTime,
    },
    {
      write: (line: string) => {
        try {
          writeSync(fd, line);
        } catch {}
      },
    },
  );
  return { fd, logger, close: () => closeSync(fd) };
}

export function openHostLog(
  path: string,
  maxBytes = HOST_LOG_MAX_BYTES,
  checkMs = HOST_LOG_CHECK_MS,
): { readonly fd: number; readonly logger: Logger; close(): void } {
  const file = openLogAppender(path);
  const rotate = () => {
    try {
      if (fstatSync(file.fd).size <= maxBytes) return;
      removeStaleRotationStaging(path);
      const staging = mkdtempSync(`${path}.rotate-`);
      const snapshot = join(staging, 'archive');
      try {
        copyFileSync(path, snapshot);
        renameSync(snapshot, `${path}.1`);
      } finally {
        rmSync(snapshot, { force: true });
        rmdirSync(staging);
      }
      truncateSync(path, 0);
    } catch (error) {
      file.logger.warn({ err: error }, 'host log could not be rotated; appending');
    }
  };
  rotate();
  const timer = setInterval(rotate, checkMs);
  timer.unref();
  return {
    ...file,
    close: () => {
      clearInterval(timer);
      file.close();
    },
  };
}

type StartupPhase =
  | 'launcher-enter'
  | 'host-open-start'
  | 'host-open-spawned'
  | 'host-open-failed'
  | 'host-open-finish'
  | 'host-spawn-start'
  | 'host-spawn-finish'
  | 'host-spawn-failed'
  | 'host-enter'
  | 'host-log-open-start'
  | 'host-log-open'
  | 'host-process-lock-start'
  | 'host-process-lock-already-running'
  | 'host-process-lock'
  | 'host-boot-decision-start'
  | 'host-boot-decision'
  | 'host-state-start'
  | 'host-state-ready'
  | 'local-project-module'
  | 'local-project-metadata'
  | 'cloud-auth'
  | 'gateway-module'
  | 'gateway-serving';

export function createStartupLog({
  path,
  source,
  startedAt = performance.now(),
  borrowedLogger,
}: {
  readonly path: string;
  readonly source: 'cli-launch' | 'host';
  readonly startedAt?: number;
  readonly borrowedLogger?: Pick<Logger, 'info'>;
}) {
  let unwritten: string | undefined;
  return {
    writeFailure: (): string | undefined => unwritten,
    checkpoint(
      phase: StartupPhase,
      {
        since = startedAt,
        childPid,
      }: { readonly since?: number; readonly childPid?: number | undefined } = {},
    ): number {
      const at = performance.now();
      const record = {
        source,
        phase,
        elapsedMs: Math.round(at - startedAt),
        phaseMs: Math.round(at - since),
        processElapsedMs: Math.round(at),
        childPid,
      };
      try {
        if (borrowedLogger !== undefined) {
          borrowedLogger.info(record);
        } else {
          const file = openLogAppender(path);
          try {
            file.logger.info(record);
          } finally {
            file.close();
          }
        }
      } catch (error) {
        unwritten ??= error instanceof Error ? error.message : String(error);
      }
      return performance.now();
    },
  };
}
