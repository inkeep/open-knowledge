import {
  brainSettingsCopyPath,
  inspectBrainSettingsCopy,
} from '@inkeep/openknowledge-core/brain-discovery';
import { settingsFile } from '@inkeep/openknowledge-core/server';
import {
  BRAIN_SETTINGS,
  type BrainSettingsList,
  createSettingsReader,
  createSettingsService,
  type SettingsReader,
  type SettingsReaderOptions,
  type SettingsSource,
  type SettingsStore,
} from '@inkeep/openknowledge-core/settings';
import {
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

function lockedToBranch(store: SettingsStore, folder: LockedSettingsFolder): SettingsStore {
  return {
    load: store.load,
    async apply(names, decide, snapshot) {
      await assertFolderWritable(folder, SETTINGS_ACTION);
      const applied = await store.apply(
        names,
        (stored, misplaced) => {
          const hold = folder.heldNow();
          if (hold !== undefined) throw new FolderSyncPausedError(SETTINGS_ACTION, hold);
          return decide(stored, misplaced);
        },
        snapshot,
      );
      folder.written();
      return applied;
    },
  };
}

export function folderBrainSettings(
  brainDir: string,
  folder: LockedSettingsFolder,
): BrainSettingsService & { readonly host: BrainSettingsHost<BrainSettingsFamilyContext> } {
  const log = getLogger('brain-settings');
  const options = {
    settings: BRAIN_SETTINGS,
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
  } satisfies Omit<SettingsReaderOptions<BrainSettingsList>, 'source'>;
  const store = lockedToBranch(brainSettingsFileStore(brainDir), folder);
  const copy = savedCopy(brainDir);
  const live = createSettingsService({ ...options, store });
  const saved = createSettingsReader({ ...options, source: copy });
  return {
    ...createSettingsReader({
      ...options,
      source: { load: (names) => (folder.heldNow() === undefined ? store : copy).load(names) },
    }),
    change: live.change,
    host: localBrainSettings(live, { branch: folder, saved }),
  };
}

export function localBrainSettings(
  service: BrainSettingsService,
  folder?: { branch: FolderBranchCheck; saved: SettingsReader<BrainSettingsList> },
): BrainSettingsHost<BrainSettingsFamilyContext> {
  return {
    read: async () => {
      if (folder === undefined) return { service, access: { kind: 'local', gitHeld: false } };
      const hold = folder.branch.heldNow();
      if (hold === undefined) return { service, access: { kind: 'local', gitHeld: false } };
      return {
        service: folder.saved,
        access: { kind: 'local', gitHeld: hold.clearsByItself !== true },
      };
    },
    change: async () => service,
  };
}
