import {
  DEFAULT_ATTACHMENT_FOLDER_PATH,
  normalizeAttachmentFolderPath,
} from '@inkeep/openknowledge-core';

export interface AttachmentFolderSettingDeps {
  readonly lastKnown: (brainUrl: string) => string | undefined;
  readonly remember: (brainUrl: string, attachmentFolderPath: string) => void;
}

export interface AttachmentFolderSetting {
  forWrite(brainUrl: string, handed: string | undefined): string;
}

export function createAttachmentFolderSetting(
  deps: AttachmentFolderSettingDeps,
): AttachmentFolderSetting {
  return {
    forWrite(brainUrl, handed) {
      if (handed === undefined) {
        return deps.lastKnown(brainUrl) ?? DEFAULT_ATTACHMENT_FOLDER_PATH;
      }
      const folder = normalizeAttachmentFolderPath(handed);
      if (deps.lastKnown(brainUrl) !== folder) deps.remember(brainUrl, folder);
      return folder;
    },
  };
}
