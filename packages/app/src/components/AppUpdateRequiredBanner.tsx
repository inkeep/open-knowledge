import {
  DESKTOP_PRODUCTS,
  desktopDownloadUrl,
  desktopProductNameForCliCommand,
} from '@inkeep/openknowledge-core/constants/product';
import { Trans, useLingui } from '@lingui/react/macro';
import type { ComponentProps } from 'react';
import { HeaderBanner } from '@/components/HeaderBanner';
import { NoticeActionControl } from '@/components/notice-card';
import { Button, buttonVariants } from '@/components/ui/base-button';
import { useAppUpdateRequired } from '@/lib/app-update-required';
import { useUpdateChecksAvailable } from '@/lib/desktop-about-watch';
import type { OkDesktopBridge } from '@/lib/desktop-bridge-types';
import { dispatchExternalLinkClick } from '@/lib/external-link';
import { useReadyUpdate } from '@/lib/update-notices-store';
import { cn } from '@/lib/utils';

interface AppUpdateActionProps {
  bridge: OkDesktopBridge;
  size: ComponentProps<typeof Button>['size'];
  primary?: boolean;
}

function useRequiredUpdateAction(bridge: OkDesktopBridge) {
  const { t } = useLingui();
  const available = useUpdateChecksAvailable(bridge);
  const ready = useReadyUpdate();
  if (bridge.config?.updateEligibility === 'self-managed') return null;
  if (ready !== null) return { kind: 'act', label: t`Relaunch`, onSelect: ready.relaunch } as const;
  if (available) {
    return {
      kind: 'act',
      label: t`Update`,
      onSelect: () => {
        bridge.update.checkNow().catch((err: unknown) => {
          console.warn('[app-update-required] bridge.update.checkNow() failed', err);
        });
      },
    } as const;
  }
  const installer =
    bridge.usesLegacyBetaInstallers &&
    bridge.cliCommandName === DESKTOP_PRODUCTS.stable.cliCommandName
      ? 'legacy-beta'
      : desktopProductNameForCliCommand(bridge.cliCommandName);
  return {
    kind: 'external',
    label: t`Download`,
    href: desktopDownloadUrl(installer, bridge.platform),
    completion: 'keep',
  } as const;
}

export function AppUpdateAction({ bridge, size, primary }: AppUpdateActionProps) {
  const action = useRequiredUpdateAction(bridge);
  if (action === null) return null;
  const variant = primary ? 'default' : 'outline';
  if (action.kind === 'act') {
    return (
      <Button size={size} variant={variant} onClick={action.onSelect}>
        {action.label}
      </Button>
    );
  }
  return (
    <a
      href={action.href}
      target="_blank"
      rel="noopener noreferrer"
      data-variant={variant}
      className={cn(buttonVariants({ variant, size }))}
      onClick={(e) => dispatchExternalLinkClick(e, action.href)}
      onAuxClick={(e) => dispatchExternalLinkClick(e, action.href)}
    >
      {action.label}
    </a>
  );
}

export function RequiredUpdateNoticeActions({ bridge }: { bridge: OkDesktopBridge }) {
  const action = useRequiredUpdateAction(bridge);
  if (action === null) return null;
  return <NoticeActionControl variant="outline" action={action} />;
}

export function AppUpdateRequiredMessage({ desktop }: { desktop: boolean }) {
  if (desktop && window.okDesktop?.config?.updateEligibility === 'self-managed')
    return (
      <Trans>
        This version can't save to the cloud anymore. Rebuild from newer source and reopen the app.
      </Trans>
    );
  return desktop ? (
    <Trans>This version can't save to the cloud anymore. Update to keep working.</Trans>
  ) : (
    <Trans>This page is out of date and can no longer sync. Reload to keep working.</Trans>
  );
}

export function AppUpdateRequiredBanner() {
  const bridge = typeof window === 'undefined' ? undefined : window.okDesktop;
  return (
    <HeaderBanner
      severity="destructive"
      testId="app-update-required-banner"
      actions={
        bridge === undefined ? (
          <Button size="sm" variant="outline" onClick={() => window.location.reload()}>
            <Trans>Reload</Trans>
          </Button>
        ) : (
          <RequiredUpdateNoticeActions bridge={bridge} />
        )
      }
    >
      <AppUpdateRequiredMessage desktop={bridge !== undefined} />
    </HeaderBanner>
  );
}

export function AppUpdateRequiredBannerWhenRequired() {
  return useAppUpdateRequired() ? <AppUpdateRequiredBanner /> : null;
}
