import { sameCalendarDay } from '@/lib/time';
import { absoluteTime } from '@/lib/time-display';

const WEEKDAY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

export function formatSentAt(at: number, now: number, locale: string): string {
  const sameDay = sameCalendarDay(at, now);
  if (sameDay) return absoluteTime(at, locale, 'time', now) ?? '';
  const age = now - at;
  if (age > 0 && age < WEEKDAY_WINDOW_MS) return absoluteTime(at, locale, 'weekdayTime', now) ?? '';
  return absoluteTime(at, locale, 'shortDateTime', now) ?? '';
}
