import { PRODUCT_NAME } from '@inkeep/openknowledge-core/constants/product';
import type { MessageDescriptor } from '@lingui/core';
import { msg, t } from '@lingui/core/macro';

type Translate = (message: MessageDescriptor) => string;

const translateCurrentLocale: Translate = (message) => t(message);

export function revealInFileManagerMessage(platform: string | null | undefined): MessageDescriptor {
  if (platform === 'win32') return msg`Reveal in File Explorer`;
  if (platform === 'linux') return msg`Open containing folder`;
  return msg`Reveal in Finder`;
}

export function revealInFileManagerLabel(
  platform: string | null | undefined,
  translate: Translate = translateCurrentLocale,
): string {
  return translate(revealInFileManagerMessage(platform));
}

export function trashNounLabel(
  platform: string | null | undefined,
  translate: Translate = translateCurrentLocale,
): string {
  return translate(platform === 'win32' ? msg`Recycle Bin` : msg`Trash`);
}

export function thisComputerLabel(
  platform: string | null | undefined,
  translate: Translate = translateCurrentLocale,
): string {
  if (platform === 'darwin') return translate(msg`This Mac`);
  if (platform === 'win32') return translate(msg`This PC`);
  return translate(msg`This computer`);
}

export function dontAskAgainOnThisComputerLabel(
  platform: string | null | undefined,
  handoffLabel: string,
): string {
  if (platform === 'darwin') return t`Don't ask again for ${handoffLabel} on this Mac`;
  if (platform === 'win32') return t`Don't ask again for ${handoffLabel} on this PC`;
  return t`Don't ask again for ${handoffLabel} on this computer`;
}

export function credentialStoreUnavailableText(
  platform: string | null | undefined,
  translate: Translate,
): string {
  if (platform === 'darwin') {
    return translate(
      msg`Your sign-in is not saved yet. Unlock the Keychain and OpenKnowledge will try saving it again. If OpenKnowledge stops before saving it, you may need to sign in at the next launch.`,
    );
  }
  if (platform === 'win32') {
    return translate(
      msg`Your sign-in is not saved yet. Check that Credential Manager is enabled and OpenKnowledge will try saving it again. If OpenKnowledge stops before saving it, you may need to sign in at the next launch.`,
    );
  }
  return translate(
    msg`Your sign-in is not saved yet. Unlock the system keyring and OpenKnowledge will try saving it again. If OpenKnowledge stops before saving it, you may need to sign in at the next launch.`,
  );
}

export function aboutAppLabel(platform: string | null | undefined, translate: Translate): string {
  if (platform === 'linux') return translate(msg`About`);
  const appName = PRODUCT_NAME;
  return translate(msg`About ${appName}`);
}
