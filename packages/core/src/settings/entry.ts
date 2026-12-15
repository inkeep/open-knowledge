import type * as z from 'zod';

export type SettingKeptPer =
  | readonly ['brain']
  | readonly ['account']
  | readonly ['device']
  | readonly ['device', 'brain'];

export type SettingAnswerMeta = { readonly description: string };

export interface SettingEntry<
  Name extends string = string,
  Schema extends z.ZodType = z.ZodType,
  Per extends SettingKeptPer = SettingKeptPer,
  Answer extends z.ZodType = z.ZodType,
> {
  readonly name: Name;
  readonly per: Per;
  readonly schema: Schema;
  readonly answer?: (meta: SettingAnswerMeta) => Answer;
  readonly default: z.output<Schema>;
  readonly renamedFrom?: Readonly<Record<string, z.output<Schema>>>;
  readonly description: string;
}

type StoredAsParsed<S extends z.ZodType> = [z.input<S>, z.output<S>] extends [
  z.output<S>,
  z.input<S>,
]
  ? S
  : never;

type AnswersEveryStored<S extends z.ZodType, A extends z.ZodType> = [z.output<S>] extends [
  z.input<A>,
]
  ? z.ZodType<unknown, z.output<S>>
  : never;

export function defineSetting<
  const Name extends string,
  Schema extends z.ZodType,
  const Per extends SettingKeptPer,
  Answer extends z.ZodType = Schema,
>(entry: {
  readonly name: Name;
  readonly per: Per;
  readonly schema: Schema & StoredAsParsed<Schema>;
  readonly answer?: (meta: SettingAnswerMeta) => Answer & AnswersEveryStored<Schema, Answer>;
  readonly default: NoInfer<z.output<Schema>>;
  readonly renamedFrom?: Readonly<Record<string, NoInfer<z.output<Schema>>>>;
  readonly description: string;
}): SettingEntry<Name, Schema, Per, Answer> {
  return entry;
}

export function currentSettingValue(entry: SettingEntry, value: unknown): unknown {
  const { renamedFrom } = entry;
  return typeof value === 'string' && renamedFrom !== undefined && Object.hasOwn(renamedFrom, value)
    ? renamedFrom[value]
    : value;
}

export type SettingsList = readonly SettingEntry[];

export function currentSettingValues(
  settings: SettingsList,
  values: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  let current: Record<string, unknown> | undefined;
  for (const entry of settings) {
    if (!Object.hasOwn(values, entry.name)) continue;
    const value = currentSettingValue(entry, values[entry.name]);
    if (value === values[entry.name]) continue;
    current ??= { ...values };
    current[entry.name] = value;
  }
  return current ?? values;
}

export type SettingName<L extends SettingsList> = L[number]['name'];

export type SettingEntryOf<L extends SettingsList, N extends SettingName<L>> = Extract<
  L[number],
  { readonly name: N }
>;

export type SettingValue<L extends SettingsList, N extends SettingName<L>> = z.output<
  SettingEntryOf<L, N>['schema']
>;

export type SettingValues<L extends SettingsList> = {
  readonly [E in L[number] as E['name']]: z.output<E['schema']>;
};
