import {
  CLOUD_FOLDER_FRESH_COPY_GUIDE_URL,
  type CloudFolderSyncStateProblem,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { Trans } from '@lingui/react/macro';
import type { ReactNode } from 'react';
import { renderFilePath } from '@/components/entity-name';
import { Alert } from '@/components/ui/alert';
import { TextLink } from '@/components/ui/text-link';
import { pauseReasonLabel } from '@/lib/folder-pause';
import { SettingsStatusLine } from '@/settings/kit/settings-row';
import type { SettingsFieldStatus } from '@/settings/kit/settings-row-write';

export function CloudFolderRecordsNotice({
  problem,
  backup,
  action,
  status,
}: {
  readonly problem: CloudFolderSyncStateProblem;
  readonly backup: string | null;
  readonly action: ReactNode;
  readonly status: SettingsFieldStatus;
}) {
  return (
    <Alert className="flex min-w-0 flex-col gap-2" data-testid="cloud-folder-records-notice">
      <div className="flex min-w-0 flex-col gap-1">
        <p className="text-sm font-medium">{pauseReasonLabel(problem)}</p>
        <p className="text-muted-foreground text-xs">
          <Trans>
            Your files here haven't changed. Download the cloud copy into a new, empty folder, then
            copy over any changes that are missing.
          </Trans>
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        {action}
        <TextLink href={CLOUD_FOLDER_FRESH_COPY_GUIDE_URL} external className="text-xs">
          <Trans>How to compare folders</Trans>
        </TextLink>
      </div>
      <SettingsStatusLine status={status} />
      {backup === null ? null : (
        <p className="text-muted-foreground min-w-0 text-xs">
          <Trans>Backup of the sync records</Trans>:{' '}
          <span className="select-text">{renderFilePath(backup)}</span>
        </p>
      )}
    </Alert>
  );
}
