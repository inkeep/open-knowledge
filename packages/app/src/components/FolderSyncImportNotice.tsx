import { Trans } from '@lingui/react/macro';
import { useState, useSyncExternalStore } from 'react';
import { BranchList } from '@/components/folder-sync/folder-sync-copy';
import { HeaderBanner } from '@/components/HeaderBanner';
import { isCloudHost } from '@/lib/brain-capabilities';
import { useBrainOpenState } from '@/lib/brain-open-store';
import { getBrainScopeGeneration, subscribeBrainScope } from '@/lib/brain-scope';
import {
  IMPORT_NOTICE_DONE,
  IMPORT_NOTICE_WATCHING,
  nextImportNoticeStep,
} from '@/lib/folder-sync-import-notice';
import { useFolderSync } from '@/lib/folder-sync-store';
import { lockedBranchesOf } from '@/lib/folder-sync-switch';

export function FolderSyncImportNotice() {
  const open = useBrainOpenState();
  const folderSync = useFolderSync();
  const generation = useSyncExternalStore(
    subscribeBrainScope,
    getBrainScopeGeneration,
    getBrainScopeGeneration,
  );
  const [watched, setWatched] = useState({ generation, step: IMPORT_NOTICE_WATCHING });
  const step = watched.generation === generation ? watched.step : IMPORT_NOTICE_WATCHING;
  const next = nextImportNoticeStep(step, open, folderSync);
  if (next !== watched.step || generation !== watched.generation)
    setWatched({ generation, step: next });
  const branches = lockedBranchesOf(folderSync);
  if (next.kind !== 'shown' || branches.length === 0 || isCloudHost()) return null;
  return (
    <HeaderBanner
      severity="info"
      testId="folder-sync-import-notice"
      onDismiss={() => setWatched({ generation, step: IMPORT_NOTICE_DONE })}
    >
      <Trans>
        This brain syncs with branch <BranchList branches={branches} />.
      </Trans>
    </HeaderBanner>
  );
}
