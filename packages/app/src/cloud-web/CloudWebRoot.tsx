import { RouterProvider, useRouterState } from '@tanstack/react-router';
import { useEffect } from 'react';
import { AppErrorBoundary, CrashReportingBoundary } from '@/components/AppErrorBoundary';
import { CloudReportBugHost } from '@/components/CloudReportBugHost';
import { BrainAccountRecoveryDialog } from '@/components/cloud/BrainAccountRecoveryDialog';
import { keepPageWhenAccountSessionEnds } from '@/lib/brain-session-ended';
import { warmLoadedOfflineAssets } from '@/lib/offline-service-worker';
import { watchAccountTelemetry } from './account-telemetry';
import { startBrainEntryAtPageLoad } from './brain-entry';
import { installLeavingKeyGate } from './leaving-key-gate';
import { recordResolvedPages } from './record-resolved-pages';
import { createCloudWebRouter } from './router';
import {
  followCloudConnectionInQueries,
  installShellClients,
  recheckShellAccountSession,
  watchShellAccountSignOut,
} from './shell-data';
import { settingsViewOf } from './shell-place-state';
import { installCloudStaleBuildPrompt } from './stale-build-prompt';

installShellClients();
const router = createCloudWebRouter();
followCloudConnectionInQueries();
startBrainEntryAtPageLoad();
installLeavingKeyGate();
installCloudStaleBuildPrompt();
keepPageWhenAccountSessionEnds(recheckShellAccountSession);
recordResolvedPages(router);
const stopWarmingAfterFirstLoad = router.subscribe('onResolved', () => {
  stopWarmingAfterFirstLoad();
  warmLoadedOfflineAssets();
});

export function CloudWebRoot() {
  useEffect(watchShellAccountSignOut, []);
  useEffect(watchAccountTelemetry, []);
  const settingsPage = useRouterState({
    router,
    select: (state) => settingsViewOf(state.matches.map((match) => match.routeId)) !== null,
  });
  return (
    <>
      <AppErrorBoundary>
        <RouterProvider router={router} />
      </AppErrorBoundary>
      <BrainAccountRecoveryDialog settingsPage={settingsPage} />
      <CrashReportingBoundary>
        <CloudReportBugHost />
      </CrashReportingBoundary>
    </>
  );
}
