import {
  DEFAULT_ATTACHMENT_FOLDER_PATH,
  normalizeAttachmentFolderPath,
} from '@inkeep/openknowledge-core';
import {
  BRAIN_SETTINGS,
  type BrainSettingValue,
  readSettingsAnswer,
  type SettingReading,
} from '@inkeep/openknowledge-core/settings';

export interface AttachmentFolderSettingDeps {
  readonly lastKnown: (brainUrl: string) => string | undefined;
  readonly remember: (brainUrl: string, attachmentFolderPath: string) => void;
}

export interface AttachmentFolderSetting {
  forWrite(brainUrl: string, handed: string | undefined): string;
}

export function attachmentFolderReading(answered: unknown) {
  return readSettingsAnswer(BRAIN_SETTINGS, {
    settings: { 'content.attachmentFolderPath': answered },
  }).settings['content.attachmentFolderPath'];
}

export function attachmentFolderOf(
  reading: SettingReading<BrainSettingValue<'content.attachmentFolderPath'>>,
): string {
  return normalizeAttachmentFolderPath(reading.value);
}

export function createAttachmentFolderSetting(
  deps: AttachmentFolderSettingDeps,
): AttachmentFolderSetting {
  return {
    forWrite(brainUrl, handed) {
      if (handed === undefined) {
        return deps.lastKnown(brainUrl) ?? DEFAULT_ATTACHMENT_FOLDER_PATH;
      }
      if (deps.lastKnown(brainUrl) !== handed) deps.remember(brainUrl, handed);
      return handed;
    },
  };
}
