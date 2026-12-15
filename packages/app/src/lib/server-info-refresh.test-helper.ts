import { setContentTrashRetentionDays, setDeleteUndo } from './content-trash';
import { __resetDocIdentityCapabilityStoreForTests } from './doc-identity-capability-store';
import { __resetFileOpsCapabilityStoreForTests } from './file-ops-capability-store';
import { setFolderSync } from './folder-sync-store';
import { resetLegacyConflictNoticeForTests } from './legacy-conflict-notice';
import { resetLocalHostUpgradeNoticesForTests } from './local-host-upgrade-notices';
import { __resetBrainRuntimeForTests } from './runtime-profile';
import { __resetServerCapabilitiesStoreForTests } from './server-capabilities-store';
import { forgetOpeningServerStatus } from './server-info-read';
import { __resetServerInstanceStoreForTests } from './server-instance-store';
import { resetObservedProtocolVersionForTests } from './server-protocol-store';
import { __resetServerVersionStoreForTests } from './server-version-store';
import { __resetUploadLimitsForTests } from './upload-limits-store';

export function __resetStoresWrittenByServerInfoForTests(): void {
  forgetOpeningServerStatus();
  __resetServerInstanceStoreForTests();
  __resetDocIdentityCapabilityStoreForTests();
  __resetFileOpsCapabilityStoreForTests();
  __resetServerCapabilitiesStoreForTests();
  __resetBrainRuntimeForTests();
  resetObservedProtocolVersionForTests();
  __resetUploadLimitsForTests();
  setContentTrashRetentionDays(undefined);
  setDeleteUndo(false);
  resetLegacyConflictNoticeForTests();
  resetLocalHostUpgradeNoticesForTests();
  __resetServerVersionStoreForTests();
  setFolderSync(undefined);
}
