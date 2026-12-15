export type SunsetDate = `${number}-${number}-${number}`;

export const DEPRECATED_FIELD_SUNSET = '2026-12-31' satisfies SunsetDate;

export const DEPRECATION_RESPONSE_HEADER = {
  deprecation: 'Deprecation',
  sunset: 'Sunset',
} as const;

export interface OperationDeprecation {
  readonly deprecatedAt: SunsetDate;
  readonly sunset: SunsetDate;
  readonly replacement?: string;
}

export interface DeprecationFields extends Partial<OperationDeprecation> {
  readonly deprecated?: boolean;
}

function midnightUtc(date: string): number {
  return Date.parse(`${date}T00:00:00Z`);
}

function calendarDateTime(field: string, date: string): number {
  const time = /^\d{4}-\d{2}-\d{2}$/.test(date) ? midnightUtc(date) : Number.NaN;
  const valid = !Number.isNaN(time) && new Date(time).toISOString().startsWith(date);
  if (!valid) throw new Error(`${field} ${JSON.stringify(date)} is not a YYYY-MM-DD calendar date`);
  return time;
}

export function deprecatedUntil(sunset: SunsetDate) {
  calendarDateTime('sunset', sunset);
  return { deprecated: true, 'x-sunset': sunset } as const;
}

export function checkedOperationDeprecation(
  deprecation: OperationDeprecation,
): OperationDeprecation {
  if (
    calendarDateTime('sunset', deprecation.sunset) <
    calendarDateTime('deprecatedAt', deprecation.deprecatedAt)
  )
    throw new Error('A deprecation sets a sunset date earlier than its deprecatedAt date');
  return deprecation;
}

export function checkedDeprecation(
  operationId: string,
  route: DeprecationFields,
): OperationDeprecation | undefined {
  const { deprecated, deprecatedAt, sunset, replacement } = route;
  if (deprecated !== true) {
    const stray = Object.entries({ deprecatedAt, sunset, replacement }).find(
      ([, value]) => value !== undefined,
    );
    if (stray === undefined) return undefined;
    const [field] = stray;
    throw new Error(
      `${operationId} sets ${field === 'sunset' ? 'a sunset date' : field} without deprecated: true`,
    );
  }
  if (deprecatedAt === undefined || sunset === undefined)
    throw new Error(
      `${operationId} is deprecated without the deprecatedAt and sunset dates its Deprecation and Sunset response headers carry`,
    );
  if (replacement === operationId)
    throw new Error(`${operationId} names itself as its replacement`);
  return { deprecatedAt, sunset, ...(replacement === undefined ? {} : { replacement }) };
}

export function deprecationHeaders({
  deprecatedAt,
  sunset,
}: OperationDeprecation): readonly (readonly [string, string])[] {
  return [
    [DEPRECATION_RESPONSE_HEADER.deprecation, `@${midnightUtc(deprecatedAt) / 1000}`],
    [DEPRECATION_RESPONSE_HEADER.sunset, new Date(midnightUtc(sunset)).toUTCString()],
  ];
}
