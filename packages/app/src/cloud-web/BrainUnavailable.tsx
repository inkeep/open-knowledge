import { Trans, useLingui } from '@lingui/react/macro';
import { useRouter, useRouterState } from '@tanstack/react-router';
import { CloudOffIcon, LockIcon } from 'lucide-react';
import { useEffect } from 'react';
import { AppUpdateRequiredBannerWhenRequired } from '@/components/AppUpdateRequiredBanner';
import { routeOfBrainAddress } from '@/lib/app-route';
import type { BrainUnavailableReason } from '@/lib/brain-admission';
import { queryClient } from '@/lib/data/query-client';
import { readAgain } from '@/lib/data/read-again';
import { hashAddressesPage } from '@/lib/doc-hash';
import { requestArrivalFocus } from './brain-switch';
import { InvitationInPlaceOfUnavailable } from './InvitationInPlaceOfUnavailable';
import { ShellCachedLanguage } from './ShellCachedLanguage';
import { ShellUnavailablePage } from './ShellUnavailablePage';
import { shellQueries, useSignedInAccount } from './shell-data';
import { usePresentedRoute } from './use-shell-location';

function useRefusedOpensPage(brainPath: string | null, scope: 'project' | 'file'): boolean {
  const href = useRouterState({ select: (state) => state.location.href });
  if (scope === 'file') return true;
  const route =
    brainPath === null ? '' : routeOfBrainAddress(brainPath, new URL(href, window.location.origin));
  return hashAddressesPage(route);
}

function useSharedFilesReadAgain(): void {
  const accountId = useSignedInAccount().data?.id ?? null;
  useEffect(() => {
    if (accountId === null) return;
    void readAgain(queryClient, { queryKey: shellQueries(accountId).sharedFiles().queryKey });
  }, [accountId]);
}

function BrainRefused({ scope }: { scope: 'project' | 'file' }) {
  const { t } = useLingui();
  useSharedFilesReadAgain();
  const { workspaceAlias, brainAlias, brainPath } = usePresentedRoute();
  const opensPage = useRefusedOpensPage(brainPath, scope);
  return (
    <InvitationInPlaceOfUnavailable workspaceAlias={workspaceAlias} brainAlias={brainAlias}>
      <ShellUnavailablePage
        icon={<LockIcon aria-hidden="true" />}
        reportable={false}
        needsConnection={false}
        arrivalPath={brainPath}
        title={opensPage ? t`This page isn't available` : t`This brain isn't available`}
        description={
          opensPage ? (
            <Trans context="unavailable page">
              It may have been moved or deleted, or you may not have access to it.
            </Trans>
          ) : (
            <Trans context="unavailable brain">
              It may have been moved or deleted, or you may not have access to it.
            </Trans>
          )
        }
        workspaceAlias={workspaceAlias}
      />
    </InvitationInPlaceOfUnavailable>
  );
}

function BrainCouldNotConnect({
  onRetry,
  scope,
  retryPending,
}: {
  onRetry?: (source: 'manual' | 'reconnect') => void;
  scope: 'project' | 'file';
  retryPending: boolean;
}) {
  const { t } = useLingui();
  const router = useRouter();
  const { workspaceAlias, brainPath } = usePresentedRoute();
  return (
    <>
      <AppUpdateRequiredBannerWhenRequired />
      <ShellUnavailablePage
        icon={<CloudOffIcon aria-hidden="true" />}
        arrivalPath={brainPath}
        title={scope === 'file' ? t`Couldn't open document` : t`Couldn't open this brain`}
        description={<Trans>Check your connection and try again.</Trans>}
        workspaceAlias={workspaceAlias}
        retryPending={retryPending}
        onRetry={() => {
          if (onRetry !== undefined) {
            onRetry('manual');
            return;
          }
          if (brainPath !== null) requestArrivalFocus(brainPath);
          void router.invalidate();
        }}
        onReconnect={() => {
          if (onRetry !== undefined) {
            onRetry('reconnect');
            return;
          }
          void router.invalidate();
        }}
      />
    </>
  );
}

function BrainUnavailablePage({
  reason,
  onRetry,
  scope,
  retryPending,
}: {
  reason: BrainUnavailableReason;
  onRetry?: (source: 'manual' | 'reconnect') => void;
  scope: 'project' | 'file';
  retryPending: boolean;
}) {
  switch (reason) {
    case 'refused':
      return <BrainRefused scope={scope} />;
    case 'could-not-connect':
      return <BrainCouldNotConnect onRetry={onRetry} scope={scope} retryPending={retryPending} />;
  }
}

export function BrainUnavailable({
  reason,
  onRetry,
  scope = 'project',
  retryPending = false,
}: {
  reason: BrainUnavailableReason;
  onRetry?: (source: 'manual' | 'reconnect') => void;
  scope?: 'project' | 'file';
  retryPending?: boolean;
}) {
  return (
    <>
      <ShellCachedLanguage />
      <BrainUnavailablePage
        reason={reason}
        onRetry={onRetry}
        scope={scope}
        retryPending={retryPending}
      />
    </>
  );
}
