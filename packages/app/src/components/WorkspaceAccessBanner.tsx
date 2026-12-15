import { Trans, useLingui } from '@lingui/react/macro';
import { useState } from 'react';
import { HEADER_BANNER_LINK_PROPS, HeaderBanner } from '@/components/HeaderBanner';
import { TextLink } from '@/components/ui/text-link';
import { workspaceSettingsUrl } from '@/lib/account-links';
import { useControlPlane } from '@/lib/brain-capabilities';
import { useWorkspaceAccess, workspaceAccessNotice } from '@/lib/workspace-access-notice';

export function WorkspaceAccessBanner() {
  const { t } = useLingui();
  const controlPlane = useControlPlane();
  const links = controlPlane.kind === 'cloud' ? controlPlane.links : null;
  const reading = useWorkspaceAccess(links === null ? null : links.workspaceId);
  const message = reading === null ? null : workspaceAccessNotice(reading);
  const notice = message === null ? null : t(message);
  const [dismissedNotice, setDismissedNotice] = useState<string | null>(null);
  if (links === null || reading === null || notice === null) return null;
  if (dismissedNotice === notice) return null;
  const billingUrl = workspaceSettingsUrl(links, 'billing');
  return (
    <HeaderBanner
      severity="destructive"
      leading="lock"
      testId="workspace-access-banner"
      onDismiss={() => setDismissedNotice(notice)}
      actions={
        reading.canManageBilling ? (
          <TextLink external href={billingUrl} {...HEADER_BANNER_LINK_PROPS}>
            <Trans>Open Billing</Trans>
          </TextLink>
        ) : undefined
      }
    >
      {notice}
    </HeaderBanner>
  );
}
