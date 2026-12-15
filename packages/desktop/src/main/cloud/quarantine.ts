import { type ExecFileException, execFile } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { getSystemErrorMap } from 'node:util';

const QUARANTINE_ATTRIBUTE = 'com.apple.quarantine';

const XATTR = '/usr/bin/xattr';

const XATTR_TIMEOUT_MS = 5_000;

export function quarantineValue(nowMs: number, agent: string): string {
  return `0081;${Math.floor(nowMs / 1000).toString(16)};${agent};`;
}

type ExecFile = (
  file: string,
  args: readonly string[],
  callback: (err: ExecFileException | null, stdout: string, stderr: string) => void,
) => unknown;

export function xattrFailureCode(stderr: string): string | undefined {
  if (stderr.startsWith('xattr: No such file: ')) return 'ENOENT';
  const errno = /\[Errno (\d+)\]/u.exec(stderr)?.[1];
  return errno === undefined ? undefined : getSystemErrorMap().get(-Number(errno))?.[0];
}

function failureReason(err: ExecFileException, stderr: string): string | undefined {
  if (typeof err.code === 'string') return `spawn-${err.code}`;
  return xattrFailureCode(stderr);
}

function markFailure(reason: string | undefined): Error {
  const failure = new Error('xattr did not mark the download');
  return reason === undefined ? failure : Object.assign(failure, { code: reason });
}

export function createDownloadQuarantine(deps: {
  readonly agent: string;
  readonly platform?: NodeJS.Platform;
  readonly now?: () => number;
  readonly execFile?: ExecFile;
  readonly timeoutMs?: number;
}): (path: string) => Promise<void> {
  const platform = deps.platform ?? process.platform;
  if (platform === 'win32') {
    return (path) => writeFile(`${path}:Zone.Identifier`, '[ZoneTransfer]\r\nZoneId=3\r\n');
  }
  if (platform !== 'darwin') return async () => {};
  const now = deps.now ?? Date.now;
  const timeoutMs = deps.timeoutMs ?? XATTR_TIMEOUT_MS;
  const run: ExecFile =
    deps.execFile ??
    ((file, args, callback) =>
      execFile(
        file,
        [...args],
        { encoding: 'utf8', timeout: timeoutMs, windowsHide: true },
        callback,
      ));
  return (path) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(markFailure('timeout')), timeoutMs);
      run(
        XATTR,
        ['-w', QUARANTINE_ATTRIBUTE, quarantineValue(now(), deps.agent), path],
        (err, _stdout, stderr) => {
          clearTimeout(timer);
          if (err === null) resolve();
          else reject(markFailure(failureReason(err, stderr)));
        },
      );
    });
}
