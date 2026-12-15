import type { PublicApiOutputs } from '@inkeep/openknowledge-core/public-api';
import { Trans, useLingui } from '@lingui/react/macro';
import { InfoIcon } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { Button as BaseButton } from '@/components/ui/base-button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/base-popover';
import { SETTINGS_ROW_DESCRIPTION_CLASS } from '@/settings/kit/settings-row-classes';
import {
  activeTrialEnd,
  billingDate,
  isSubscribed,
  onTrial,
} from '@/settings/sections/billing-view';

type ListedWorkspace = PublicApiOutputs['workspaces']['list']['items'][number];

export function InviteSeatNotice({
  workspace,
  who = 'everyone',
}: {
  workspace: Pick<ListedWorkspace, 'billing' | 'trial'>;
  who?: 'everyone' | 'new-people';
}) {
  const { i18n } = useLingui();
  const [now] = useState(() => Date.now());
  if (!isSubscribed(workspace)) return null;
  const endsAt = onTrial(workspace.trial, now) ? activeTrialEnd(workspace.trial) : null;
  const trialEnd = endsAt === null ? null : billingDate(endsAt, i18n.locale);
  return (
    <p
      className="flex items-center gap-1 text-sm text-muted-foreground"
      data-testid="invite-seat-notice"
    >
      <span>
        {who === 'new-people' ? (
          trialEnd === null ? (
            <Trans>Each new person who accepts adds a paid seat.</Trans>
          ) : (
            <Trans>Each new person who accepts adds a seat, free until {trialEnd}.</Trans>
          )
        ) : trialEnd === null ? (
          <Trans>Each person who accepts adds a paid seat.</Trans>
        ) : (
          <Trans>Each person who accepts adds a seat, free until {trialEnd}.</Trans>
        )}
      </span>
      <SeatBillingInfo>
        {trialEnd === null ? (
          <Trans>
            A seat is added when someone accepts an invite or joins with an approved email domain,
            and charged when they join for the rest of the billing period, prorated.
          </Trans>
        ) : (
          <Trans>
            A seat is added when someone accepts an invite or joins with an approved email domain.
            After the trial, each added seat is charged when the person joins, prorated to the end
            of the billing period.
          </Trans>
        )}
      </SeatBillingInfo>
    </p>
  );
}

export function SeatBillingInfo({ children }: { children: ReactNode }) {
  const { t: translate } = useLingui();
  const title = translate`How seats are billed`;
  return (
    <Popover>
      <PopoverTrigger
        render={
          <BaseButton
            type="button"
            variant="ghost"
            size="icon-xs"
            className="-my-1"
            aria-label={title}
          />
        }
      >
        <InfoIcon aria-hidden="true" />
      </PopoverTrigger>
      <PopoverContent aria-label={title}>
        <p className={SETTINGS_ROW_DESCRIPTION_CLASS}>{children}</p>
      </PopoverContent>
    </Popover>
  );
}
