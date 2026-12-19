import { RouterProvider, useRouterState } from '@tanstack/react-router';
import { useEffect } from 'react';
import { AppErrorBoundary } from '@/components/AppErrorBoundary';
import { BrainAccountRecoveryDialog } from '@/components/cloud/BrainAccountRecoveryDialog';
import { McpConsentDialog } from '@/components/McpConsentDialog';
import { subscribeLocalMenuAction } from '@/lib/local-menu-action-bus';
import { watchAccountTelemetry } from '../account-telemetry';
import { watchNewWindowGestures } from '../new-window-gesture';
import { settingsViewOf } from '../shell-place-state';
import { DesktopWindowDialogs } from './DesktopWindowDialogs';
import { startSignIn } from './sign-in-action';
import type { DesktopWindowStart } from './start-desktop-window';

export function DesktopWindowRoot({ start }: { start: DesktopWindowStart }) {
  const { bridge, router, targets } = start;
  useEffect(watchAccountTelemetry, []);
  useEffect(() => watchNewWindowGestures(document), []);
  useEffect(() => subscribeLocalMenuAction(['sign-in'], startSignIn), []);
  useEffect(() => targets?.follow(router), [router, targets]);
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
      <DesktopWindowDialogs bridge={bridge} />
      <McpConsentDialog />
    </>
  );
}
