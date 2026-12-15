import { execFile } from 'node:child_process';

const OS_TRASH_TIMEOUT_MS = 30_000;

export type OsTrashOutcome =
  | { readonly kind: 'moved' }
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'failed' | 'timed-out'; readonly helper: string; readonly error: unknown };

export type OsTrash = (path: string) => Promise<OsTrashOutcome>;

export interface OsTrashHelper {
  readonly command: string;
  readonly args: (path: string) => readonly string[];
}

export function osTrashUsing(helper: OsTrashHelper | undefined, timeoutMs: number): OsTrash {
  return async (path) => {
    if (helper === undefined) return { kind: 'unavailable' };
    return new Promise<OsTrashOutcome>((resolve) => {
      const running = execFile(helper.command, [...helper.args(path)], (error) => {
        clearTimeout(timer);
        if (!error) resolve({ kind: 'moved' });
        else if (error.code === 'ENOENT' || error.code === 'EACCES')
          resolve({ kind: 'unavailable' });
        else resolve({ kind: 'failed', helper: helper.command, error });
      });
      const timer = setTimeout(() => {
        resolve({
          kind: 'timed-out',
          helper: helper.command,
          error: new Error(`${helper.command} did not finish within ${timeoutMs} ms`),
        });
        running.kill('SIGKILL');
        running.stdin?.destroy();
        running.stdout?.destroy();
        running.stderr?.destroy();
        running.unref();
      }, timeoutMs);
      timer.unref();
    });
  };
}

export const PLATFORM_OS_TRASH: Partial<Record<NodeJS.Platform, OsTrashHelper>> = {
  darwin: { command: '/usr/bin/trash', args: (path) => [path] },
  linux: { command: '/usr/bin/gio', args: (path) => ['trash', path] },
};

export const systemOsTrash = osTrashUsing(PLATFORM_OS_TRASH[process.platform], OS_TRASH_TIMEOUT_MS);
