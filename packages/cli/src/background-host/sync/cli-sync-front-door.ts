import { statSync } from 'node:fs';
import type { AccountTokenResult, NativeAccountAuth } from '@inkeep/openknowledge-core/cloud-auth';
import { readFederatedMcpPointer } from '@inkeep/openknowledge-core/server';
import { cliCloudPointerPath, readCliCloudPointer } from '../../commands/pointer.ts';
import type { HostFrontDoor } from '../auth/host-auth.ts';
import { failureCode } from '../endpoint/failure-code.ts';

export interface CliSignIn {
  apiToken(origin: string): Promise<AccountTokenResult>;
}

export type SyncFrontDoor = Pick<NativeAccountAuth, 'apiToken'> &
  Partial<Pick<HostFrontDoor, 'onAccountChange'>>;

type AccountChangeListener = Parameters<HostFrontDoor['onAccountChange']>[0];

const ACCOUNT_FILE_CHECK_MS = 1_000;

export function appAccountOwnsSync(home: string): boolean {
  return readFederatedMcpPointer(home) !== undefined;
}

function cliAccountOrigin(home: string): string | undefined {
  const pointer = readCliCloudPointer(home);
  return pointer === undefined ? undefined : URL.parse(pointer.resource)?.origin;
}

function fileStamp(path: string): string | undefined {
  try {
    const stats = statSync(path, { throwIfNoEntry: false });
    return stats && `${stats.dev}:${stats.ino}:${stats.size}:${stats.mtimeMs}:${stats.ctimeMs}`;
  } catch (error) {
    return `unreadable:${failureCode(error)}`;
  }
}

function watchCliAccount(
  home: string,
  changed: AccountChangeListener,
  log: (message: string) => void,
): () => void {
  const path = cliCloudPointerPath(home);
  let read: { stamp: string | undefined } | undefined;
  let failed: { stamp: string | undefined; codes: Set<string> } | undefined;
  let origin: string | undefined;
  const check = (report: boolean) => {
    const stamp = fileStamp(path);
    if (read && read.stamp === stamp) return;
    let current: string | undefined;
    try {
      current = cliAccountOrigin(home);
    } catch (error) {
      const code = failureCode(error);
      const codes = failed && failed.stamp === stamp ? failed.codes : new Set<string>();
      if (!codes.has(code))
        log(`CLI sign-in at ${path} could not be read (${code}); keeping the current account`);
      codes.add(code);
      failed = { stamp, codes };
      return;
    }
    read = { stamp };
    failed = undefined;
    const before = origin;
    origin = current;
    if (!report) return;
    if (before !== undefined && before !== current) changed(before, false);
    if (current !== undefined) changed(current, true);
  };
  check(false);
  const timer = setInterval(() => check(true), ACCOUNT_FILE_CHECK_MS);
  timer.unref();
  return () => clearInterval(timer);
}

export function cliSyncFrontDoor(
  home: string,
  signIn: () => Promise<CliSignIn>,
  log: (message: string) => void = () => undefined,
): SyncFrontDoor {
  const listeners = new Set<AccountChangeListener>();
  let stopWatching: (() => void) | undefined;
  const accountChanged: AccountChangeListener = (origin, signedIn) => {
    for (const listener of listeners) listener(origin, signedIn);
  };
  return {
    apiToken: async (origin) => {
      if (appAccountOwnsSync(home)) return { kind: 'signed-out' };
      return (await signIn()).apiToken(origin);
    },
    onAccountChange: (listener) => {
      listeners.add(listener);
      stopWatching ??= watchCliAccount(home, accountChanged, log);
      return () => {
        listeners.delete(listener);
        if (listeners.size > 0) return;
        stopWatching?.();
        stopWatching = undefined;
      };
    },
  };
}
