import { type Holiday, holidayOn } from './holiday';
import { type Season, seasonOn } from './season';

export interface RunTheme {
  readonly season: Season;
  readonly holiday: Holiday | null;
}

export function runThemeOn(date: Date, timeZone?: string): RunTheme {
  return { season: seasonOn(date, timeZone), holiday: holidayOn(date) };
}
