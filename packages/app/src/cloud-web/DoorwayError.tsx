import { useLingui } from '@lingui/react/macro';
import { type ErrorComponentProps, useRouter } from '@tanstack/react-router';
import { DoorwayWaitsForBackgroundProcessPage } from './desktop-window/DoorwayWaitsForBackgroundProcessPage';
import { DoorwayReadFailure, DoorwayWaitsForBackgroundProcess } from './doorway';
import { ShellPageError } from './ShellUnavailablePage';

export function DoorwayError({ error }: ErrorComponentProps) {
  const { t } = useLingui();
  const router = useRouter();
  if (error instanceof DoorwayWaitsForBackgroundProcess)
    return <DoorwayWaitsForBackgroundProcessPage />;
  if (!(error instanceof DoorwayReadFailure)) throw error;
  const titles: Record<DoorwayReadFailure['read'], string> = {
    account: t`Your account couldn't be loaded.`,
    workspaces: t`Your workspaces couldn't be loaded.`,
    projects: t`Brains couldn't be loaded.`,
  };
  return (
    <ShellPageError
      title={titles[error.read]}
      failure={{ read: error.read, error: error.cause }}
      onRetry={() => void router.invalidate()}
      onReconnect={() => void router.invalidate()}
    />
  );
}
