import { absoluteTime, timeBefore } from '@/lib/time-display';

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

export function formatRelativeTimeAt(at: string, now: number, locale: string): string {
  return timeBefore(at, locale, now, { within: WEEK_MS, absolute: 'localeDate' }) ?? '';
}

export function formatAbsoluteTime(at: string, locale: string, now: number): string {
  return absoluteTime(at, locale, 'shortDateTime', now) ?? '';
}
