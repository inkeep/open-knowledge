import {
  brainSettingsCopyPath,
  inspectBrainSettingsCopy,
} from '@inkeep/openknowledge-core/brain-discovery';
import { settingsFile } from '@inkeep/openknowledge-core/server';
import {
  BRAIN_SETTINGS,
  createSettingsService,
  type SettingsSource,
  type SettingsStore,
} from '@inkeep/openknowledge-core/settings';
import {
  type AdmitPageOrigin,
  assertFolderWritable,
  type BrainSettingsFamilyContext,
  type BrainSettingsHost,
  type BrainSettingsService,
  brainSettingsFileStore,
  type FolderBranchCheck,
  FolderSyncPausedError,
  getLogger,
} from '@inkeep/openknowledge-server';

const SETTINGS_ACTION = 'Changing the brain settings';

export interface LockedSettingsFolder extends FolderBranchCheck {
  written(): void;
}

function savedCopy(brainDir: string): SettingsSource {
  const copy = settingsFile({
    path: brainSettingsCopyPath(brainDir),
    describedAs: 'saved copy of the brain settings file',
  });
  return {
    async load(names) {
      const state = inspectBrainSettingsCopy(brainDir);
      if (state === 'file') return copy.load(names);
      return state === 'missing' ? { kind: 'stored', values: {} } : state;
    },
  };
}

function lockedToBranch(
  store: SettingsStore,
  copy: SettingsSource,
  folder: LockedSettingsFolder,
): SettingsStore {
  return {
    load: (names) => (folder.heldNow() === undefined ? store : copy).load(names),
    async apply(names, decide) {
      await assertFolderWritable(folder, SETTINGS_ACTION);
      const applied = await store.apply(names, (stored, misplaced) => {
        const hold = folder.heldNow();
        if (hold !== undefined) throw new FolderSyncPausedError(SETTINGS_ACTION, hold);
        return decide(stored, misplaced);
      });
      folder.written();
      return applied;
    },
  };
}

export function folderBrainSettings(
  brainDir: string,
  folder?: LockedSettingsFolder,
): BrainSettingsService {
  const log = getLogger('brain-settings');
  const store = brainSettingsFileStore(brainDir);
  return createSettingsService({
    settings: BRAIN_SETTINGS,
    store: folder === undefined ? store : lockedToBranch(store, savedCopy(brainDir), folder),
    onUnusable: (setting) =>
      log.warn(
        { setting },
        'A brain setting holds a stored value that cannot be used, so its default is in effect',
      ),
    onUnreadable: ({ code, unreadable: { file, line, column } }) =>
      log.warn(
        { code, file, line, column },
        'A brain settings file cannot be read, so every brain setting holds its default',
      ),
  });
}

export function settingsBehindPageRule(
  service: BrainSettingsService,
  admitOrigin: AdmitPageOrigin,
): BrainSettingsHost<BrainSettingsFamilyContext> {
  return {
    read: async ({ request }) => ({
      service,
      canChange: admitOrigin(
        request.headers.get('origin') ?? undefined,
        'PATCH',
        new URL(request.url).host,
      ).admitted,
    }),
    change: async () => service,
  };
}
