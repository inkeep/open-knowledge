import { type Stats, statSync } from 'node:fs';
import { createRequire } from 'node:module';

const statBundle: typeof statSync = process.versions.electron
  ? createRequire(import.meta.url)('node:original-fs').statSync
  : statSync;

export const BUNDLE_POLL_MS = 5_000;

export interface HostBundleWatch {
  check(): void;
  stop(): void;
}

export function readHostBundle(path: string): Stats | null | undefined {
  try {
    return statBundle(path, { throwIfNoEntry: false }) ?? null;
  } catch {
    return undefined;
  }
}

export function watchHostBundle(
  path: string,
  replaced: () => void,
  log: (message: string) => void,
  baseline?: Stats | null,
): HostBundleWatch {
  let failureReported = false;
  const read = (): Stats | null | undefined => {
    const current = readHostBundle(path);
    if (current === undefined && !failureReported) log('host bundle inspection failed; will retry');
    failureReported = current === undefined;
    return current;
  };
  let previous = baseline === undefined ? read() : baseline;
  const check = () => {
    const current = read();
    if (current === undefined) return;
    if (previous === undefined) {
      previous = current;
      return;
    }
    if (current?.mtimeMs === previous?.mtimeMs && current?.ino === previous?.ino) return;
    previous = current;
    replaced();
  };
  const timer = setInterval(check, BUNDLE_POLL_MS);
  timer.unref();
  return { check, stop: () => clearInterval(timer) };
}
