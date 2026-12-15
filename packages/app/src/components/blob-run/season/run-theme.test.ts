import { describe, expect, test } from 'vitest';
import { runThemeOn } from './run-theme';

describe('the Blob Run theme', () => {
  test.each([
    ['2026-10-16', 'America/New_York', 'fall', null],
    ['2026-10-17', 'America/New_York', 'fall', 'halloween'],
    ['2026-10-31', 'America/New_York', 'fall', 'halloween'],
    ['2026-11-01', 'America/New_York', 'fall', null],
    ['2026-12-03', 'America/New_York', 'winter', null],
    ['2026-12-10', 'America/New_York', 'winter', 'christmas'],
    ['2026-12-26', 'Europe/London', 'winter', 'christmas'],
    ['2026-12-27', 'Europe/London', 'winter', null],
    ['2026-12-24', 'Australia/Sydney', 'summer', 'christmas'],
  ])('%s in %s is %s with %s', (day, zone, season, holiday) => {
    expect(runThemeOn(new Date(`${day}T12:00:00`), zone)).toEqual({ season, holiday });
  });
});
