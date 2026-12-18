import * as z from 'zod';

const COMPARISON_WORDS = {
  code_point: 'by Unicode code point',
  utf16_code_unit: 'by UTF-16 code unit',
  numeric: 'as a number',
} as const;

const DIRECTION_WORDS = { asc: 'ascending', desc: 'descending' } as const;

export const SERVER_DEFINED_COMPARISON = 'Keep the order the server returns; do not sort it again.';

const OrderKeySchema = z.strictObject({
  field: z.string().regex(/^[a-z][A-Za-z0-9]*(?:\.[a-z][A-Za-z0-9]*)*$/),
  direction: z.enum(['asc', 'desc']),
  comparison: z.enum(['code_point', 'utf16_code_unit', 'numeric']).optional(),
});

export const DefaultOrderSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('fields'),
    keys: z.tuple([OrderKeySchema], OrderKeySchema).readonly(),
  }),
  z.strictObject({
    kind: z.literal('natural'),
    sort: OrderKeySchema.pick({ field: true, direction: true }).optional(),
    name: z.string().regex(/^[a-z]+(?:_[a-z]+)*$/),
    reason: z.string().trim().min(1).regex(/[^.]$/),
  }),
]);

export type DefaultOrder = z.infer<typeof DefaultOrderSchema>;

export type OrderKey = z.infer<typeof OrderKeySchema>;

export function newestFirst(
  timeField = 'createdAt',
  idField = 'id',
): Extract<DefaultOrder, { kind: 'fields' }> {
  return {
    kind: 'fields',
    keys: [
      { field: timeField, direction: 'desc' },
      { field: idField, direction: 'desc' },
    ],
  };
}

export interface TimeIdValues {
  readonly at: number | null;
  readonly id: string;
}

export interface TimeIdOrder {
  readonly time: OrderKey;
  readonly id: OrderKey;
  compare(left: TimeIdValues, right: TimeIdValues): number;
}

export function timeIdOrder(order: DefaultOrder | undefined): TimeIdOrder {
  const [time, id, ...more] = order?.kind === 'fields' ? order.keys : [];
  if (time === undefined || id === undefined || more.length > 0 || id.comparison === 'code_point')
    throw new Error(
      'A time-and-ID order declares a time field, then an ID field compared by UTF-16 code unit',
    );
  return {
    time,
    id,
    compare: (left, right) =>
      compareTimes(left.at, right.at, time.direction) ||
      signed(compareIds(left.id, right.id, id.comparison), id.direction),
  };
}

function compareIds(left: string, right: string, comparison: OrderKey['comparison']): number {
  if (comparison === 'numeric') return Number(left) - Number(right);
  return left < right ? -1 : left > right ? 1 : 0;
}

function signed(comparison: number, direction: OrderKey['direction']): number {
  return direction === 'asc' ? comparison : -comparison;
}

function compareTimes(
  left: number | null,
  right: number | null,
  direction: OrderKey['direction'],
): number {
  if (left === right) return 0;
  if (left === null) return 1;
  if (right === null) return -1;
  return signed(left - right, direction);
}

export function describeDefaultOrder(order: DefaultOrder): string {
  switch (order.kind) {
    case 'natural':
      return `Default order: ${order.reason}. ${SERVER_DEFINED_COMPARISON}`;
    case 'fields':
      return `Default order: ${order.keys.map(describeKey).join(', then ')}.`;
  }
}

function describeKey({ field, direction, comparison }: OrderKey): string {
  const words = [`\`${field}\``, DIRECTION_WORDS[direction]];
  if (comparison !== undefined) words.push(COMPARISON_WORDS[comparison]);
  return words.join(' ');
}
