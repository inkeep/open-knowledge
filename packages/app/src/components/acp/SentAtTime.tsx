import { useLingui } from '@lingui/react/macro';
import type { ReactNode } from 'react';
import { useCalendarDayNow } from '@/components/acp/calendar-day-store';
import { formatSentAt } from '@/components/acp/sent-at';
import { absoluteTime } from '@/lib/time-display';

export function SentAtTime({ sentAt, testId }: { sentAt: number; testId: string }): ReactNode {
  const { i18n } = useLingui();
  const now = useCalendarDayNow();
  return (
    <time
      dateTime={new Date(sentAt).toISOString()}
      title={absoluteTime(sentAt, i18n.locale, 'shortDateTime', now) ?? undefined}
      className="me-1 text-xs"
      data-testid={testId}
    >
      {formatSentAt(sentAt, now, i18n.locale)}
    </time>
  );
}
