import { useLingui } from '@lingui/react/macro';
import { formatAbsoluteTime, formatRelativeTimeAt } from '@/components/timeline-time';
import { useActivityClock } from '@/lib/acp/activity-clock';

export function TimelineTime({
  timestamp,
  className,
  id,
}: {
  timestamp: string;
  className?: string;
  id?: string;
}) {
  const { i18n } = useLingui();
  const now = useActivityClock();
  return (
    <time
      id={id}
      className={className}
      dateTime={timestamp}
      title={formatAbsoluteTime(timestamp, i18n.locale, now)}
    >
      {formatRelativeTimeAt(timestamp, now, i18n.locale)}
    </time>
  );
}
