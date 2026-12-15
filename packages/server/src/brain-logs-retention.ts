import { existsSync, lstatSync, readdirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { BRAIN_DIAGNOSTIC_FILES } from '@inkeep/openknowledge-core';
import {
  brainLogsKeyForCanonicalPath,
  isBrainLogsKey,
  okBrainLogsDir,
  okEarlierProjectLogsDir,
} from '@inkeep/openknowledge-core/server';
import { tracedMkdirSync, tracedRmSync, tracedUtimesSync } from './fs-traced.ts';
import { getLogger } from './logger.ts';
import {
  ServerAuthorityRegistryError,
  withServerAuthorityBrainDirs,
  withServerAuthorityRegistryTransaction,
} from './server-authority.ts';

const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const BRAIN_LOG_FILES: ReadonlySet<string> = new Set(Object.values(BRAIN_DIAGNOSTIC_FILES));

function expiredNamespace(path: string, cutoff: number): boolean {
  const directory = lstatSync(path);
  if (!directory.isDirectory() || directory.isSymbolicLink() || directory.mtimeMs >= cutoff)
    return false;
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    if (!entry.isFile() || !BRAIN_LOG_FILES.has(entry.name)) return false;
    const file = lstatSync(join(path, entry.name));
    if (!file.isFile() || file.isSymbolicLink() || file.mtimeMs >= cutoff) return false;
  }
  return true;
}

function refreshNamespace(path: string): boolean {
  tracedMkdirSync(path, { recursive: true, mode: 0o700 });
  const directory = lstatSync(path);
  if (!directory.isDirectory() || directory.isSymbolicLink()) return false;
  const now = new Date();
  tracedUtimesSync(path, now, now);
  return true;
}

interface BrainLogsOptions {
  readonly home?: string;
  readonly authorityRegistryPath?: string;
  readonly runningProjectDirs?: () => Iterable<string>;
}

function servedByRunningBrain(
  key: string,
  activeBrainDirs: ReadonlySet<string>,
  options: BrainLogsOptions,
): boolean {
  for (const brainDir of activeBrainDirs) {
    if (brainLogsKeyForCanonicalPath(brainDir) === key) return true;
  }
  for (const brainDir of options.runningProjectDirs?.() ?? []) {
    if (basename(okBrainLogsDir(brainDir)) === key) return true;
  }
  return false;
}

function pruneBrainLogs(root: string, options: BrainLogsOptions): void {
  const directory = lstatSync(root);
  if (!directory.isDirectory() || directory.isSymbolicLink()) return;
  const cutoff = Date.now() - MAX_AGE_MS;
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !isBrainLogsKey(entry.name)) continue;
    const path = join(root, entry.name);
    try {
      if (!expiredNamespace(path, cutoff)) continue;
      let verified = true;
      withServerAuthorityBrainDirs(
        (activeBrainDirs) => {
          if (activeBrainDirs === null) {
            verified = false;
            return;
          }
          if (servedByRunningBrain(entry.name, activeBrainDirs, options)) return;
          if (expiredNamespace(path, cutoff)) tracedRmSync(path, { recursive: true });
        },
        options.authorityRegistryPath,
        0,
      );
      if (!verified) return;
    } catch (err) {
      getLogger('brain-logs-retention').warn(
        { err },
        'Inactive project diagnostic cleanup skipped',
      );
      if (err instanceof ServerAuthorityRegistryError) return;
    }
  }
}

export function prepareBrainLogsDir(brainDir: string, options: BrainLogsOptions = {}): string {
  const path = okBrainLogsDir(brainDir, options.home);
  let canPrune = false;
  withServerAuthorityBrainDirs((activeBrainDirs) => {
    try {
      canPrune = refreshNamespace(path) && activeBrainDirs !== null;
    } catch (err) {
      getLogger('brain-logs-retention').warn(
        { err },
        'Project diagnostic namespace could not be refreshed',
      );
    }
  }, options.authorityRegistryPath);
  if (canPrune) {
    for (const root of [dirname(path), dirname(okEarlierProjectLogsDir(brainDir, options.home))]) {
      if (!existsSync(root)) continue;
      try {
        pruneBrainLogs(root, options);
      } catch (err) {
        getLogger('brain-logs-retention').warn(
          { err },
          'Project diagnostic cleanup could not scan namespaces',
        );
      }
    }
  }
  return path;
}

export async function prepareSpawnBrainLogsDir(
  brainDir: string,
  options: Omit<BrainLogsOptions, 'runningProjectDirs'> = {},
): Promise<string> {
  const path = okBrainLogsDir(brainDir, options.home);
  const deadline = Date.now() + 5_000;
  for (;;) {
    try {
      withServerAuthorityRegistryTransaction(
        () => {
          refreshNamespace(path);
        },
        options.authorityRegistryPath,
        0,
      );
      return path;
    } catch (err) {
      if (
        !(err instanceof ServerAuthorityRegistryError) ||
        err.kind !== 'contention' ||
        Date.now() >= deadline
      )
        throw err;
      await delay(25);
    }
  }
}
