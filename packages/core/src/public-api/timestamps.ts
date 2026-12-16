import * as z from 'zod';

export function timestampSchema(description: string) {
  return z.iso.datetime().meta({ description: `${description} An ISO 8601 UTC timestamp.` });
}

const EARLIEST_INPUT_TIME = Date.parse('0000-01-01T00:00:00.000Z');
export const LATEST_INPUT_TIME = Date.parse('9999-12-31T23:59:59.999Z');

function inputTimeRule(earliest: number) {
  return `Use RFC 3339 with \`Z\` or a numeric offset and up to three fractional digits. The UTC time must fall between \`${epochMillisToIso(earliest)}\` and \`${epochMillisToIso(LATEST_INPUT_TIME)}\`.`;
}

function millisecondTime(earliest: number) {
  return z.iso
    .datetime({ offset: true })
    .refine((value) => !/\.\d{4}/.test(value), {
      error:
        'Invalid time: times count whole milliseconds, so write at most three fractional digits',
    })
    .refine(
      (value) => {
        const instant = Date.parse(value);
        return instant >= earliest && instant <= LATEST_INPUT_TIME;
      },
      {
        error: `Invalid time: times fall from ${epochMillisToIso(earliest)} through ${epochMillisToIso(LATEST_INPUT_TIME)}`,
      },
    );
}

export function timestampInputSchema(description: string, earliest = EARLIEST_INPUT_TIME) {
  return millisecondTime(earliest).meta({
    description: `${description} ${inputTimeRule(earliest)}`,
  });
}

export function nullableTimestampInputSchema(description: string) {
  return millisecondTime(EARLIEST_INPUT_TIME)
    .nullable()
    .meta({ description: `${description} ${inputTimeRule(EARLIEST_INPUT_TIME)}` });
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
