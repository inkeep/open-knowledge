import { createFileRoute, Outlet, useRouter } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';
import { BrainProviders } from '@/App';
import { BrainAccessBoundary } from '@/cloud-web/BrainAccessBoundary';
import { BrainConnecting } from '@/cloud-web/BrainConnecting';
import { BrainEditorRoute } from '@/cloud-web/BrainEditorRoute';
import { BrainSettingsDialogOpener } from '@/cloud-web/BrainSettingsDialogOpener';
import { BrainSettingUp } from '@/cloud-web/BrainSettingUp';
import {
  BrainRecreationDialog,
  BrainSetupFailed,
  type Recreation,
} from '@/cloud-web/BrainSetupFailed';
import { BrainSkeleton } from '@/cloud-web/BrainSkeleton';
import { BrainUnavailable } from '@/cloud-web/BrainUnavailable';
import { checkBrainEntry } from '@/cloud-web/brain-entry';
import { brainEntryView } from '@/cloud-web/brain-entry-state';
import { CloudWebSettingsRoot } from '@/cloud-web/CloudWebSettingsRoot';
import { FileBrainProviders } from '@/cloud-web/FileBrainProviders';
import {
  failedCreationOfWriting,
  failedWritingAt,
  usePendingBrainRecords,
} from '@/cloud-web/failed-writing';
import { LazyCloudBrainSettingsDialog } from '@/cloud-web/LazyBrainSettingsDialogs';
import { ManagePeopleLink } from '@/cloud-web/ManagePeopleLink';
import { PendingBrainReadiness } from '@/cloud-web/PendingBrainReadiness';
import { PendingWritingLeaveGuard } from '@/cloud-web/PendingWritingLeaveGuard';
import { useSignedInAccount } from '@/cloud-web/shell-data';
import { shellBrainPath } from '@/cloud-web/shell-paths';
import { useBrainAccessRefresh } from '@/cloud-web/use-brain-access-refresh';
import { useWatchedCreations } from '@/components/launcher/creation-watch';
import { failedCreationAt, type WatchedCreation } from '@/components/launcher/creation-watch-state';
import { LazyEditorApp } from '@/components/lazy-editor-app';
import { ManagePeopleLinkContext } from '@/components/share/manage-people-link';
import { routeOfBrainAddress } from '@/lib/app-route';
import { recheckBrainAccess } from '@/lib/brain-admission';
import { brainSettingsSearch } from '@/lib/brain-settings-address';
import type { FailedPendingBrain } from '@/lib/pending-brain-record';

export const Route = createFileRoute('/$workspace/$brain')({
  validateSearch: brainSettingsSearch,
  beforeLoad: ({ params, preload, location, abortController }) => {
    void LazyEditorApp.preload();
    const brainPath = shellBrainPath(params.workspace, params.brain);
    return checkBrainEntry({
      brainPath,
      preload,
      hash: routeOfBrainAddress(brainPath, new URL(location.href, window.location.origin)),
      address: location.href,
      signal: abortController.signal,
    });
  },
  component: BrainRoute,
  pendingComponent: BrainSkeleton,
  pendingMs: 0,
  pendingMinMs: 0,
});

function BrainRoute() {
  const { workspace, brain } = Route.useParams();
  const { access, answered } = Route.useRouteContext();
  const router = useRouter();
  const brainPath = shellBrainPath(workspace, brain);
  useEffect(() => {
    if (answered === null) return;
    let current = true;
    void answered.then(() => {
      if (current) void router.invalidate();
    });
    return () => {
      current = false;
    };
  }, [answered, router]);
  const watchedFailure = failedCreationAt(useWatchedCreations(), workspace, brain);
  const accountId = useSignedInAccount().data?.userId;
  const pendingPath = { workspaceAlias: workspace, alias: brain };
  const failedWriting = failedWritingAt(usePendingBrainRecords(accountId), pendingPath);
  const [recreation, setRecreation] = useState<Recreation | null>(null);
  const [recreationOpen, setRecreationOpen] = useState(false);
  const [carriedWriting, setCarriedWriting] = useState<FailedPendingBrain | null>(null);
  const [recreationPath, setRecreationPath] = useState(brainPath);
  if (recreationPath !== brainPath) {
    setRecreationPath(brainPath);
    setRecreation(null);
    setRecreationOpen(false);
    setCarriedWriting(null);
  }
  const shownWriting = failedWriting ?? carriedWriting ?? undefined;
  const failedCreation =
    shownWriting === undefined ? watchedFailure : failedCreationOfWriting(shownWriting);
  const createAgain = useRef<HTMLButtonElement>(null);
  useBrainAccessRefresh();
  if (access === null) return <BrainSkeleton />;
  const setupFailed = (creation: WatchedCreation) => (
    <BrainSetupFailed
      accountId={accountId}
      creation={creation}
      writing={shownWriting}
      createAgainRef={createAgain}
      onCreateAgain={(next) => {
        setRecreation(next);
        setRecreationOpen(true);
      }}
    />
  );
  return (
    <BrainSettingsDialogOpener workspace={workspace} brain={brain}>
      <BrainAccessBoundary access={access} brainPath={brainPath}>
        {(presented) => {
          const view = brainEntryView(presented);
          switch (view.kind) {
            case 'file':
              return (
                <FileBrainProviders access={view.access} workspace={workspace} brain={brain}>
                  <BrainEditorRoute />
                  <Outlet />
                </FileBrainProviders>
              );
            case 'signing-in':
              return null;
            case 'setting-up':
              return failedCreation === undefined ? (
                <BrainSettingUp access={view.access} />
              ) : (
                setupFailed(failedCreation)
              );
            case 'unavailable':
              if (failedCreation !== undefined) return setupFailed(failedCreation);
              return (
                <BrainUnavailable
                  reason={view.reason}
                  onRetry={() => {
                    void recheckBrainAccess();
                  }}
                />
              );
            case 'brain':
              return (
                <ManagePeopleLinkContext value={ManagePeopleLink}>
                  <CloudWebSettingsRoot access={presented}>
                    <BrainProviders connecting={<BrainConnecting />}>
                      <BrainEditorRoute />
                      <Outlet />
                      <LazyCloudBrainSettingsDialog workspace={workspace} brain={brain} />
                    </BrainProviders>
                  </CloudWebSettingsRoot>
                </ManagePeopleLinkContext>
              );
          }
        }}
      </BrainAccessBoundary>
      {recreation === null ? null : (
        <BrainRecreationDialog
          recreation={recreation}
          open={recreationOpen}
          onOpenChange={setRecreationOpen}
          returnFocusRef={createAgain}
          onCarry={(carrying) => setCarriedWriting(carrying ? (recreation.writing ?? null) : null)}
        />
      )}
      {access.kind === 'pending' ? <PendingBrainReadiness access={access} /> : null}
      {accountId === undefined ? null : (
        <PendingWritingLeaveGuard accountId={accountId} path={pendingPath} />
      )}
    </BrainSettingsDialogOpener>
  );
}
