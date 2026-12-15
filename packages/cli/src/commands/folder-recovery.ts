import {
  type CloudFolderRecoveryCause,
  type CloudFolderSafetyHold,
  cloudFolderRecoveryCause,
} from '@inkeep/openknowledge-core/desktop-bridge';

export function folderRecoveryText(
  hold: Pick<CloudFolderSafetyHold, 'kind' | 'detail'>,
): string | null {
  const recovery = cloudFolderRecoveryCause(hold);
  if (recovery === null) return null;
  const path =
    typeof hold.detail.path === 'string' && hold.detail.path !== '' ? hold.detail.path : null;
  const subject = path === null ? 'Recovery of reviewed changes' : `Recovery for ${path}`;
  const explanation = {
    'local-recovery': `${path ?? 'A reviewed file'} could not be read on this computer. Restore access. Folder sync will check again.`,
    'recovery-pending': `${subject} is waiting. Folder sync will check again. If this continues, check your Cloud sign-in and file access, then contact support.`,
  } satisfies Readonly<Record<CloudFolderRecoveryCause, string>>;
  return explanation[recovery];
}

export function onlyFolderRecovery(
  holds: readonly Pick<CloudFolderSafetyHold, 'kind' | 'detail'>[],
): boolean {
  return holds.length > 0 && holds.every((hold) => cloudFolderRecoveryCause(hold) !== null);
}
