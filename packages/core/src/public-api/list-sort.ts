import * as z from 'zod';
import { causes } from './errors/causes/index.ts';
import type { DefaultOrder } from './list-order.ts';

export const SORT_BY = 'sortBy';
export const SORT_ORDER = 'sortOrder';
export const SORT_PARAMETERS = [SORT_BY, SORT_ORDER] as const;
export type SortParameter = (typeof SORT_PARAMETERS)[number];

export const SORT_ORDERS = ['asc', 'desc'] as const;
export type SortOrder = (typeof SORT_ORDERS)[number];

export const OTHER_SORT_SPELLINGS = ['sort', 'order', 'direction'] as const;

export interface ListSort<Field extends string> {
  readonly sortBy: Field;
  readonly sortOrder: SortOrder;
}

const DECLARED_SORT_VALUES = new WeakMap<z.ZodType, readonly string[]>();

function declared<Schema extends z.ZodType>(schema: Schema, values: readonly string[]): Schema {
  DECLARED_SORT_VALUES.set(schema, values);
  return schema;
}

export function declaredSortValues(
  inputSchemas: readonly unknown[],
  parameter: string,
): readonly string[] | undefined {
  for (const input of inputSchemas) {
    if (!(input instanceof z.ZodObject)) continue;
    const shape: Readonly<Record<string, unknown>> = input.shape;
    const schema = shape[parameter];
    if (schema instanceof z.ZodType) {
      const values = DECLARED_SORT_VALUES.get(schema);
      if (values !== undefined) return values;
    }
  }
  return undefined;
}

interface ValidationIssue {
  readonly path?: ReadonlyArray<PropertyKey | { readonly key: PropertyKey }> | undefined;
}

export type UnsupportedSort = {
  readonly field: SortParameter;
  readonly allowed: readonly string[];
};

function topKey(issue: ValidationIssue): PropertyKey | undefined {
  const [first] = issue.path ?? [];
  return typeof first === 'object' ? first.key : first;
}

export function unsupportedSortOf(
  issues: readonly ValidationIssue[],
  inputSchemas: readonly unknown[],
): UnsupportedSort | undefined {
  const refused = issues.map((issue) => {
    const key = topKey(issue);
    const parameter = SORT_PARAMETERS.find((name) => name === key);
    const allowed =
      parameter === undefined ? undefined : declaredSortValues(inputSchemas, parameter);
    return parameter === undefined || allowed === undefined
      ? undefined
      : { field: parameter, allowed };
  });
  const [first] = refused;
  return first !== undefined && refused.every((sort) => sort !== undefined) ? first : undefined;
}

const RecordFieldSchema = z.string().regex(/^[a-z][A-Za-z0-9]*(?:\.[a-z][A-Za-z0-9]*)*$/);

export const SortByFieldsSchema = z.record(
  z.string(),
  z.tuple([RecordFieldSchema], RecordFieldSchema).readonly(),
);

export type SortByFields = z.output<typeof SortByFieldsSchema>;

export interface SortField {
  readonly means: string;
  readonly backedBy: readonly [string, ...string[]];
}

export function sortableList<const Field extends string, const Tie extends string>(options: {
  readonly fields: { readonly [Name in Field]: SortField };
  readonly defaultField: NoInfer<Field>;
  readonly defaultOrder: SortOrder;
  readonly tieBreak: Tie;
  readonly ties: string;
}) {
  const fields = Object.keys(options.fields) as [Field, ...Field[]];
  const defaultOrder = {
    kind: 'fields',
    keys: [
      { field: options.defaultField, direction: options.defaultOrder },
      { field: options.tieBreak, direction: options.defaultOrder },
    ],
  } as const satisfies DefaultOrder;
  const sortBy: SortByFields = Object.fromEntries(
    fields.map((field) => [field, options.fields[field].backedBy]),
  );
  const meanings = fields.map((field) => `\`${field}\`: ${options.fields[field].means}`).join(' ');
  const sortByQuery = declared(
    z
      .enum(fields)
      .default(options.defaultField)
      .meta({
        description: `${meanings} ${options.ties} Default \`${options.defaultField}\`; other values answer \`400\` \`UNSUPPORTED_SORT\` with \`data.allowed\`.`,
      }),
    fields,
  );
  const sortOrder = sortOrderQuery(
    options.defaultOrder,
    'applied to `sortBy` and to its tie-break',
    'another `sortBy` or `sortOrder`',
  );
  return { defaultOrder, fields, sortBy, shape: { sortBy: sortByQuery, sortOrder } } as const;
}

function sortOrderQuery(defaultOrder: SortOrder, appliedTo: string, mismatch: string) {
  return declared(
    z
      .enum(SORT_ORDERS)
      .default(defaultOrder)
      .meta({
        description: `\`asc\` or \`desc\`, ${appliedTo}. Default \`${defaultOrder}\`; other values answer \`400\` \`UNSUPPORTED_SORT\`. A \`cursor\` sent with ${mismatch} answers \`400\` \`CURSOR_MISMATCH\`; restart without \`cursor\`.`,
      }),
    SORT_ORDERS,
  );
}

export function reversibleList<const Order extends DefaultOrder & { readonly kind: 'fields' }>(
  defaultOrder: Order,
) {
  const [first] = defaultOrder.keys;
  if (defaultOrder.keys.some((key) => key.direction !== first.direction))
    throw new Error(
      `A list that takes only sortOrder reverses its whole default order, so every key needs one direction; ${first.field} is ${first.direction}`,
    );
  return {
    defaultOrder,
    shape: {
      sortOrder: sortOrderQuery(
        first.direction,
        'applied to every key of the default order',
        'another `sortOrder`',
      ),
    },
  } as const;
}

const UNSUPPORTED_SORT_ID = 'UnsupportedSort';
const CURSOR_MISMATCH_ID = 'CursorMismatch';

export const SORT_REFUSAL_COMPONENTS = [UNSUPPORTED_SORT_ID, CURSOR_MISMATCH_ID] as const;

export const LIST_SORT_ERRORS = causes('UNSUPPORTED_SORT', 'CURSOR_MISMATCH');
