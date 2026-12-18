import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { inspectBrainSettingsPath } from '@inkeep/openknowledge-core/server';
import { tracedMkdirSync } from './fs-traced.ts';
import { errnoCode } from './http/handler-utils.ts';
import { getLogger } from './logger.ts';
import { startPolledPathWatcher } from './polled-path-watcher.ts';
import type { WatcherDecisionRecorder } from './watcher-decisions.ts';

export type ConfigFileWatcherUnsubscribe = () => Promise<void>;

export type ConfigFileWatcher = ConfigFileWatcherUnsubscribe & {
  readonly resync: () => void;
};

function configEventKind(event: 'add' | 'change' | undefined): string {
  return event === 'add' ? 'config-create' : 'config-update';
}

function readRegularFile(path: string): string {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    if (!fstatSync(fd).isFile()) throw new Error('config path is not a regular file');
    return readFileSync(fd, 'utf-8');
  } finally {
    closeSync(fd);
  }
}

function readOrNull(path: string, log: ReturnType<typeof getLogger>): string | null {
  try {
    return readRegularFile(path);
  } catch (err) {
    if (errnoCode(err) !== 'ENOENT') {
      log.warn({ err, path }, 'config file baseline read failed; treating it as absent');
    }
    return null;
  }
}

export async function startConfigFileWatcher(
  absPath: string,
  onChange: (content: string) => void,
  onDelete: () => void,
  recordDecision?: WatcherDecisionRecorder,
): Promise<ConfigFileWatcher> {
  const log = getLogger('config-file-watcher');

  const canWatch = () => inspectBrainSettingsPath(absPath) === 'file';
  const baseline = () => (canWatch() ? readOrNull(absPath, log) : null);
  let lastContent = baseline();
  const handlePath = (path: string, event?: 'add' | 'change'): void => {
    if (path !== absPath || !canWatch()) return;
    let content: string;
    try {
      content = readRegularFile(path);
    } catch (err) {
      if (event !== undefined) recordDecision?.('drop-read-failed', configEventKind(event), path);
      const code = errnoCode(err);
      if (code === 'ENOENT') {
        if (event !== undefined) {
          log.debug({ path }, 'config file disappeared between event and read; dropping');
        }
        return;
      }
      if (event !== undefined) log.warn({ err, path }, 'config file read failed; dropping event');
      return;
    }
    if (content === lastContent) return;
    lastContent = content;
    recordDecision?.('dispatched', configEventKind(event), path);
    try {
      onChange(content);
    } catch (err) {
      log.warn({ err, path }, 'config file change handler threw');
    }
  };
  const handleUnlink = (path: string): void => {
    if (path !== absPath) return;
    lastContent = null;
    recordDecision?.('dispatched', 'config-delete', path);
    onDelete();
  };

  const stop = await startPolledPathWatcher({
    listPaths: async () => (canWatch() ? [absPath] : []),
    onEvent: (event, path) => (event === 'unlink' ? handleUnlink(path) : handlePath(path, event)),
    onError: (err, path) => {
      log.warn({ err, path }, '[config-file-watcher] poll error');
    },
  });
  handlePath(absPath);
  return Object.assign(() => stop(), {
    resync: () => {
      lastContent = baseline();
    },
  });
}

export async function startMultiPathConfigFileWatcher(
  absPaths: ReadonlyArray<string>,
  onChange: (path: string, content: string) => void,
  recordDecision?: WatcherDecisionRecorder,
): Promise<ConfigFileWatcher> {
  if (absPaths.length === 0) {
    throw new Error('startMultiPathConfigFileWatcher requires at least one absolute path');
  }
  const log = getLogger('config-file-watcher');

  const watchedPaths = new Set(absPaths);
  const watchDirs = Array.from(new Set(Array.from(watchedPaths, (p) => dirname(p))));

  for (const dir of watchDirs) {
    try {
      tracedMkdirSync(dir, { recursive: true });
    } catch (err) {
      const code = errnoCode(err);
      if (code !== 'EEXIST') {
        log.warn({ err, dir }, 'failed to create watch directory; watcher may be inert');
      }
    }
  }

  const lastContent = new Map<string, string | null>();
  const resync = (): void => {
    for (const path of watchedPaths) lastContent.set(path, readOrNull(path, log));
  };
  resync();

  const handlePath = (path: string, event?: 'add' | 'change'): void => {
    if (!watchedPaths.has(path)) return;
    let content: string;
    try {
      content = readRegularFile(path);
    } catch (err) {
      if (event !== undefined) recordDecision?.('drop-read-failed', configEventKind(event), path);
      const code = errnoCode(err);
      if (code === 'ENOENT') {
        if (event !== undefined) {
          log.debug({ path }, 'config file disappeared between event and read; dropping');
        }
        return;
      }
      if (event !== undefined) log.warn({ err, path }, 'config file read failed; dropping event');
      return;
    }
    if (content === lastContent.get(path)) return;
    lastContent.set(path, content);
    recordDecision?.('dispatched', configEventKind(event), path);
    try {
      onChange(path, content);
    } catch (err) {
      log.warn({ err, path }, 'config file change handler threw');
    }
  };
  const handleUnlink = (path: string): void => {
    if (!watchedPaths.has(path)) return;
    try {
      readRegularFile(path);
    } catch (err) {
      if (errnoCode(err) !== 'ENOENT') {
        recordDecision?.('drop-read-failed', 'config-update', path);
        log.warn({ err, path }, 'config file read failed; downstream state retained');
        return;
      }
    }
    log.debug({ path }, 'config file unlinked; downstream state retained');
  };

  const stop = await startPolledPathWatcher({
    listPaths: async () => Array.from(watchedPaths),
    onEvent: (event, path) => (event === 'unlink' ? handleUnlink(path) : handlePath(path, event)),
    onError: (err, path) => {
      log.warn({ err, path }, '[config-file-watcher] poll error');
    },
  });
  for (const path of watchedPaths) handlePath(path);
  return Object.assign(() => stop(), { resync });
}
