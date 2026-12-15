import { Trans, useLingui } from '@lingui/react/macro';
import { Badge } from '@/components/ui/base-badge';
import { billingDate } from '@/settings/sections/billing-view';

export function PlanBadge({ name, className }: { name: string; className?: string }) {
  return (
    <Badge className={className} data-testid="plan-badge">
      {name}
    </Badge>
  );
}

export function TrialLine({ trialEndsAt, afterName }: { trialEndsAt: string; afterName: string }) {
  const { i18n } = useLingui();
  const date = billingDate(trialEndsAt, i18n.locale);
  return (
    <span>
      <Trans>
        Free until {date}, then {afterName} (free).
      </Trans>
    </span>
  );
}
