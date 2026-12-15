import { sameCalendarDay } from '@/lib/time';
import { absoluteTime, type TimeValue } from '@/lib/time-display';

export function formatCommentTimestamp(at: TimeValue, locale: string, now: number): string {
  const sameDay = sameCalendarDay(at, now);
  return absoluteTime(at, locale, sameDay ? 'time' : 'shortDateTime', now) ?? '';
}
