import * as z from 'zod';

export function timestampSchema(description: string) {
  return z.iso.datetime().meta({ description: `${description} An ISO 8601 UTC timestamp.` });
}

const INPUT_TIME_RULE =
  'Use RFC 3339 with `Z` or a numeric offset and up to three fractional digits. The UTC time must fall between `0000-01-01T00:00:00.000Z` and `9999-12-31T23:59:59.999Z`.';

const EARLIEST_INPUT_TIME = Date.parse('0000-01-01T00:00:00.000Z');
export const LATEST_INPUT_TIME = Date.parse('9999-12-31T23:59:59.999Z');

function millisecondTime() {
  return z.iso
    .datetime({ offset: true })
    .refine((value) => !/\.\d{4}/.test(value), {
      error:
        'Invalid time: times count whole milliseconds, so write at most three fractional digits',
    })
    .refine(
      (value) => {
        const instant = Date.parse(value);
        return instant >= EARLIEST_INPUT_TIME && instant <= LATEST_INPUT_TIME;
      },
      {
        error:
          'Invalid time: times fall from 0000-01-01T00:00:00.000Z through 9999-12-31T23:59:59.999Z',
      },
    );
}

export function timestampInputSchema(description: string) {
  return millisecondTime().meta({ description: `${description} ${INPUT_TIME_RULE}` });
}

export function nullableTimestampInputSchema(description: string) {
  return millisecondTime()
    .nullable()
    .meta({ description: `${description} ${INPUT_TIME_RULE}` });
}

export function deprecatedEpochMillisSchema(description: string, isoField: string) {
  return z
    .number()
    .int()
    .nonnegative()
    .meta({
      description: `${description} Unix time in milliseconds. Use \`${isoField}\` instead.`,
      deprecated: true,
    });
}

export function epochMillisToIso(epochMillis: number): string {
  return new Date(epochMillis).toISOString();
}
