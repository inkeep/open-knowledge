import { existsSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { brainSettingsCopyPath } from '@inkeep/openknowledge-core/brain-discovery';
import { brainSettingsFilePath, inspectBrainSettingsPath } from '@inkeep/openknowledge-core/server';
import {
  type CC1Broadcaster,
  type ContentFilter,
  getLogger,
  readGitCommonDirAsync,
  tracedRmSync,
} from '@inkeep/openknowledge-server';
import {
  startConfigFileWatcher,
  startMultiPathConfigFileWatcher,
} from '@inkeep/openknowledge-server/config-file-watcher';
import { recordWatcherDecision } from '@inkeep/openknowledge-server/watcher-decisions';

type Broadcaster = Pick<CC1Broadcaster, 'signal'>;

export async function watchFolderSettings(brainDir: string, broadcaster: Broadcaster) {
  const settingsFile = brainSettingsFilePath(brainDir);
  const signalSettings = () => broadcaster.signal('settings');
  const watcher = await startConfigFileWatcher(
    settingsFile,
    signalSettings,
    signalSettings,
    recordWatcherDecision,
  );
  return {
    close: watcher,
    resetForTest() {
      for (const path of [settingsFile, brainSettingsCopyPath(brainDir)]) {
        if (inspectBrainSettingsPath(path) === 'file') tracedRmSync(path, { force: true });
      }
      watcher.resync();
    },
  };
}

export async function watchFolderIgnoreRules(options: {
  readonly brainDir: string;
  readonly filter: Pick<ContentFilter, 'rebuildIgnorePatterns'>;
  readonly reconcile: () => Promise<void>;
  readonly broadcaster: Broadcaster;
}) {
  const log = getLogger('folder-watchers');
  let ignoreChanges: Promise<void> = Promise.resolve();
  let closed = false;
  const rebuildIgnoreRules = (changedPath: string): void => {
    const changedRelPath = relative(options.brainDir, changedPath) || '.';
    ignoreChanges = ignoreChanges.then(async () => {
      if (closed) return;
      const rebuilt = await options.filter.rebuildIgnorePatterns();
      if (!rebuilt.ok) {
        log.warn(
          { changedPath: changedRelPath, error: rebuilt.error.message },
          'The ignore rules were not rebuilt',
        );
        return;
      }
      try {
        await options.reconcile();
      } catch (error: unknown) {
        log.error(
          { err: error, changedPath: changedRelPath },
          'The brain was not reconciled after the ignore rules were rebuilt',
        );
        return;
      }
      options.broadcaster.signal('files');
    });
    ignoreChanges = ignoreChanges.catch((error: unknown) =>
      log.error(
        { err: error, changedPath: changedRelPath },
        'The ignore rules were not re-applied after an ignore file changed',
      ),
    );
  };

  const gitCommonDir = await readGitCommonDirAsync(options.brainDir);
  const gitInfoDir = gitCommonDir === null ? undefined : join(gitCommonDir, 'info');
  const ignorePaths = [
    resolve(options.brainDir, '.gitignore'),
    ...(gitInfoDir !== undefined && existsSync(gitInfoDir) ? [join(gitInfoDir, 'exclude')] : []),
  ];
  const watcher = await startMultiPathConfigFileWatcher(
    ignorePaths,
    rebuildIgnoreRules,
    recordWatcherDecision,
  );
  return {
    refreshForTest() {
      rebuildIgnoreRules(brainSettingsFilePath(options.brainDir));
      return ignoreChanges;
    },
    async close() {
      closed = true;
      await watcher();
      await ignoreChanges;
    },
  };
}
