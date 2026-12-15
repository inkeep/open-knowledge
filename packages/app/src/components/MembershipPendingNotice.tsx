import { useLingui } from '@lingui/react/macro';
import { LiveRegion } from '@/components/LiveAnnouncement';
import { REASON_COPY } from '@/lib/reason-copy';

export function MembershipPendingNotice() {
  const { t } = useLingui();
  return (
    <LiveRegion role="status" className="text-muted-foreground text-sm">
      {t(REASON_COPY.membership_pending())}
    </LiveRegion>
  );
}
