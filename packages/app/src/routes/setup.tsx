import { createFileRoute, useRouter } from '@tanstack/react-router';
import { Suspense } from 'react';
import { takeArrivalFocus } from '@/cloud-web/brain-switch';
import { startSignIn } from '@/cloud-web/desktop-window/sign-in-action';
import { SetupLoading } from '@/components/setup/SetupShell';
import {
  parseSetupStep,
  SETUP_PATH,
  type SetupStep,
  setupRouteSearch,
} from '@/components/setup/setup-workspace';
import { lazyWithPreload } from '@/lib/lazy-with-preload';

const SetupWorkspaceApp = lazyWithPreload(() =>
  import('@/components/setup/SetupWorkspaceApp').then((mod) => ({
    default: mod.SetupWorkspaceApp,
  })),
);

export const Route = createFileRoute('/setup')({
  validateSearch: setupRouteSearch,
  component: SetupRoute,
});

function takeSetupArrival(): boolean {
  return takeArrivalFocus(SETUP_PATH) === 'heading';
}

function SetupRoute() {
  const { step, join } = Route.useSearch();
  const navigate = Route.useNavigate();
  const router = useRouter();
  const { windowKind } = Route.useRouteContext();
  const moveTo = (next: SetupStep, replace: boolean) =>
    void navigate({
      search: (previous) => ({ ...previous, step: next === 'join' ? undefined : next }),
      replace,
    });
  return (
    <Suspense fallback={<SetupLoading />}>
      <SetupWorkspaceApp
        takeArrival={takeSetupArrival}
        requestedJoin={join ?? null}
        {...(windowKind === undefined ? {} : { signIn: startSignIn, desktopWindow: true })}
        stepNavigation={{
          step: parseSetupStep(step),
          go: (next) => moveTo(next, false),
          replace: (next) => moveTo(next, true),
          back: () => router.history.back(),
        }}
      />
    </Suspense>
  );
}
