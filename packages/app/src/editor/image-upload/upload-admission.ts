import { t } from '@lingui/core/macro';

export function singleFileUploadMessage(): string {
  return t`Close this preview, then open the folder to upload files`;
}

export function uploadsWhileSettingUpMessage(): string {
  return t`Files can be uploaded when setup finishes.`;
}

export function uploadsUnavailableMessage(): string {
  return t`Files can't be uploaded on this server.`;
}
