import { instantOf, type TimeValue } from './time';

export type { TimeValue };

export type AbsoluteTimePreset =
  | 'date'
  | 'shortDateTime'
  | 'weekdayTime'
  | 'time'
  | 'longDate'
  | 'longDateTime'
  | 'mediumDateTime'
  | 'localeDate'
  | 'clockTime';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

function localeOf(locale: string | undefined): string | undefined {
  return locale === undefined || locale === '' ? undefined : locale;
}

function optionsFor(preset: AbsoluteTimePreset, sameYear: boolean): Intl.DateTimeFormatOptions {
  const year = sameYear ? undefined : 'numeric';
  switch (preset) {
    case 'date':
      return { month: 'short', day: 'numeric', year };
    case 'shortDateTime':
      return { month: 'short', day: 'numeric', year, hour: '2-digit', minute: '2-digit' };
    case 'weekdayTime':
      return { weekday: 'long', hour: 'numeric', minute: '2-digit' };
    case 'time':
      return { hour: 'numeric', minute: '2-digit' };
    case 'longDate':
      return { dateStyle: 'long' };
    case 'longDateTime':
      return { dateStyle: 'long', timeStyle: 'short' };
    case 'mediumDateTime':
      return { dateStyle: 'medium', timeStyle: 'short' };
    case 'localeDate':
      return { dateStyle: 'short' };
    case 'clockTime':
      return { hour: '2-digit', minute: '2-digit' };
    default:
      return preset satisfies never;
  }
}

export function absoluteTime(
  at: TimeValue,
  locale: string,
  preset: AbsoluteTimePreset,
  now?: number,
  timeZone?: string,
): string | null {
  const date = instantOf(at);
  if (date === null) return null;
  const sameYear = now !== undefined && date.getFullYear() === new Date(now).getFullYear();
  const options = optionsFor(preset, sameYear);
  return new Intl.DateTimeFormat(
    localeOf(locale),
    timeZone === undefined ? options : { ...options, timeZone },
  ).format(date);
}

export function timeAgo(at: TimeValue, locale: string, now: number): string | null {
  const date = instantOf(at);
  if (date === null) return null;
  const elapsed = Math.max(0, now - date.getTime());
  const format = new Intl.RelativeTimeFormat(localeOf(locale), { numeric: 'auto' });
  if (elapsed < MINUTE) return format.format(0, 'second');
  const minutes = Math.floor(elapsed / MINUTE);
  if (minutes < 60) return format.format(-minutes, 'minute');
  const hours = Math.floor(elapsed / HOUR);
  if (hours < 24) return format.format(-hours, 'hour');
  const days = Math.floor(elapsed / DAY);
  if (days < 30) return format.format(-days, 'day');
  const months = Math.floor(elapsed / (30 * DAY));
  if (elapsed < 365 * DAY) return format.format(-months, 'month');
  return format.format(-Math.floor(elapsed / (365 * DAY)), 'year');
}

export function timeBefore(
  at: TimeValue,
  locale: string,
  now: number,
  { within, absolute = 'date' }: { within: number; absolute?: AbsoluteTimePreset },
): string | null {
  const date = instantOf(at);
  if (date === null) return null;
  if (now - date.getTime() < within) return timeAgo(at, locale, now);
  return absoluteTime(at, locale, absolute, now);
}

export function formatDuration(ms: number, locale: string): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const parts: [unit: 'hour' | 'minute' | 'second', value: number][] = [];
  if (hours > 0) parts.push(['hour', hours]);
  if (hours > 0 || minutes > 0) parts.push(['minute', minutes]);
  parts.push(['second', seconds]);
  return new Intl.ListFormat(localeOf(locale), { type: 'unit', style: 'narrow' }).format(
    parts.map(([unit, value]) =>
      new Intl.NumberFormat(localeOf(locale), {
        style: 'unit',
        unit,
        unitDisplay: 'narrow',
      }).format(value),
    ),
  );
}

export function formatSpanDuration(ms: number, locale: string): string {
  if (ms >= 1000) return formatDuration(ms, locale);
  return new Intl.NumberFormat(localeOf(locale), {
    style: 'unit',
    unit: 'millisecond',
    unitDisplay: 'narrow',
  }).format(Math.max(0, Math.floor(ms)));
}
