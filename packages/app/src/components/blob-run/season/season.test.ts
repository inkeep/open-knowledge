import { describe, expect, test } from 'vitest';
import { seasonOn } from './season';

describe('the Blob Run season', () => {
  test.each([
    ['2026-12-03', 'America/New_York', 'winter'],
    ['2026-02-28', 'Europe/London', 'winter'],
    ['2026-03-01', 'Asia/Tokyo', 'spring'],
    ['2026-07-15', 'America/Los_Angeles', 'summer'],
    ['2026-10-31', 'America/Chicago', 'fall'],
    ['2026-07-15', 'Australia/Sydney', 'winter'],
    ['2026-12-25', 'Pacific/Auckland', 'summer'],
    ['2026-04-10', 'America/Argentina/Buenos_Aires', 'fall'],
    ['2026-04-10', 'America/Buenos_Aires', 'fall'],
    ['2026-07-15', 'America/Recife', 'winter'],
    ['2026-07-15', 'Pacific/Tahiti', 'winter'],
    ['2026-10-01', 'Africa/Johannesburg', 'spring'],
  ])('%s in %s is %s', (day, zone, season) => {
    expect(seasonOn(new Date(`${day}T12:00:00`), zone)).toBe(season);
  });
});
