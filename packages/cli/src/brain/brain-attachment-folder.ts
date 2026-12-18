import type { PublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { BRAIN_SETTINGS, readBrainSettingsAnswer } from '@inkeep/openknowledge-core/settings';

export class AttachmentFolderUnansweredError extends Error {
  constructor() {
    super("The brain's settings did not include its attachment folder.");
    this.name = 'AttachmentFolderUnansweredError';
  }
}

export async function brainAttachmentFolder(
  api: PublicApiClient,
  brainId: string,
  options?: { readonly signal: AbortSignal },
): Promise<string> {
  const answered = readBrainSettingsAnswer(
    BRAIN_SETTINGS,
    await api.brains.settings.get({ brainId }, options),
  )?.settings['content.attachmentFolderPath'];
  if (answered === undefined) throw new AttachmentFolderUnansweredError();
  return answered.value;
}
