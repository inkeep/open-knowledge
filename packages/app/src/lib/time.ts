export type TimeValue = string | number | null | undefined;

const RFC_3339_TIME =
  /^(\d{4}-\d{2}-\d{2})[Tt](\d{2}:\d{2}:\d{2})(?:\.(\d+))?([Zz]|[+-]\d{2}:\d{2})$/;

function epochMsOf(at: string | null | undefined): number | null {
  if (at == null) return null;
  const parts = RFC_3339_TIME.exec(at);
  if (parts === null) return null;
  const [, date, time, fraction = '', zone] = parts;
  const ms = Date.parse(
    `${date}T${time}.${fraction.slice(0, 3).padEnd(3, '0')}${zone.toUpperCase()}`,
  );
  return Number.isNaN(ms) ? null : ms;
}

export function toDate(at: string | null | undefined): Date | null {
  const ms = epochMsOf(at);
  return ms === null ? null : new Date(ms);
}

export function instantOf(at: TimeValue): Date | null {
  const ms = typeof at === 'number' ? (Number.isFinite(at) ? at : null) : epochMsOf(at);
  return ms === null || ms <= 0 ? null : new Date(ms);
}

export function msSince(at: string | null | undefined, now: number): number | null {
  const ms = epochMsOf(at);
  return ms === null ? null : now - ms;
}

export function msUntil(at: string | null | undefined, now: number): number | null {
  const ms = epochMsOf(at);
  return ms === null ? null : ms - now;
}

export function compareTimes(a: string | null | undefined, b: string | null | undefined): number {
  const left = epochMsOf(a);
  const right = epochMsOf(b);
  if (left === null || right === null) return Number(left !== null) - Number(right !== null);
  return left - right;
}

export function sameCalendarDay(a: TimeValue, b: TimeValue): boolean {
  const left = instantOf(a);
  const right = instantOf(b);
  return (
    left !== null &&
    right !== null &&
    left.getFullYear() === right.getFullYear() &&
    left.getMonth() === right.getMonth() &&
    left.getDate() === right.getDate()
  );
}

export function httpDateMs(value: string | null | undefined): number | null {
  if (value == null) return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}

function isoStringOf(ms: number): string | null {
  if (!Number.isFinite(ms)) return null;
  const date = new Date(ms);
  const year = date.getUTCFullYear();
  if (Number.isNaN(year) || year < 0 || year > 9999) return null;
  return date.toISOString();
}

export function toIsoString(at: string | number | null | undefined): string | null {
  if (typeof at === 'number') return isoStringOf(at);
  const date = toDate(at);
  return date === null ? null : isoStringOf(date.getTime());
}
