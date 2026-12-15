import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import { promisify } from 'node:util';

const OS_TRASH_TIMEOUT_MS = 30_000;
const execFileAsync = promisify(execFile);

export type OsTrashOutcome =
  | { readonly kind: 'moved' }
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'failed' | 'timed-out'; readonly helper: string; readonly error: unknown };

export type OsTrash = (path: string) => Promise<OsTrashOutcome>;

export interface OsTrashHelper {
  readonly command: string;
  readonly args: (path: string) => readonly string[];
}

async function commandExists(path: string): Promise<boolean> {
  try {
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function within<T>(work: Promise<T>, ms: number, late: () => T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(late()), ms);
    timer.unref();
  });
  return Promise.race([work, deadline]).finally(() => clearTimeout(timer));
}

export function osTrashUsing(helper: OsTrashHelper | undefined, timeoutMs: number): OsTrash {
  return async (path) => {
    if (helper === undefined || !(await commandExists(helper.command)))
      return { kind: 'unavailable' };
    const running = execFileAsync(helper.command, [...helper.args(path)]);
    const run = running.then(
      (): OsTrashOutcome => ({ kind: 'moved' }),
      (error: unknown): OsTrashOutcome => ({ kind: 'failed', helper: helper.command, error }),
    );
    return within(run, timeoutMs, () => {
      running.child.kill('SIGKILL');
      return {
        kind: 'timed-out',
        helper: helper.command,
        error: new Error(`${helper.command} did not finish within ${timeoutMs} ms`),
      };
    });
  };
}

export const PLATFORM_OS_TRASH: Partial<Record<NodeJS.Platform, OsTrashHelper>> = {
  darwin: { command: '/usr/bin/trash', args: (path) => [path] },
  linux: { command: '/usr/bin/gio', args: (path) => ['trash', path] },
};

export const systemOsTrash = osTrashUsing(PLATFORM_OS_TRASH[process.platform], OS_TRASH_TIMEOUT_MS);
