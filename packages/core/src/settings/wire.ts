import * as z from 'zod';
import { nullFilledIn } from '../public-api/answer.ts';
import { refuseRepeatedEntries } from '../schemas/collection-changes.ts';
import type { SettingEntry, SettingKeptPer, SettingName, SettingsList } from './entry.ts';

export const SETTING_SOURCES = ['default', 'chosen', 'unusable', 'misplaced'] as const;

export type KnownSettingSource = (typeof SETTING_SOURCES)[number];

export type SettingSource = KnownSettingSource | (string & {});

const SOURCE_MEANINGS: { readonly [Source in KnownSettingSource]: string } = {
  default: 'no saved override.',
  chosen: 'explicitly saved.',
  unusable: 'saved value is invalid, using default.',
  misplaced: 'saved under an ungrouped key, using default.',
};

export const SettingSourceSchema = z.string().meta({
  description: `Source of the active value. ${SETTING_SOURCES.map(
    (source) => `\`${source}\`: ${SOURCE_MEANINGS[source]}`,
  ).join(' ')}`,
});

const CanChangeSchema = z.boolean().meta({
  description:
    'Whether this request has permission to change the setting. The server checks again when you submit an update.',
});

const SETTINGS_UNREADABLE_CHANGE_DESCRIPTION =
  'The server could not read the settings, or a value or YAML alias replaced a settings group. No changes were saved. Fix or remove the entry at the reported location and retry.';

export const SETTINGS_UNREADABLE_REFUSAL = {
  description: SETTINGS_UNREADABLE_CHANGE_DESCRIPTION,
  reasons: { settings_unreadable: SETTINGS_UNREADABLE_CHANGE_DESCRIPTION },
} as const;

export const SettingsFileProblemSchema = z
  .strictObject({
    message: z.string().meta({
      description:
        'Diagnostic message in English. Use `file`, `line` and `column` to show the error location.',
    }),
    file: z.string().meta({ description: 'File containing the error.' }),
    line: z.number().int().positive().nullable().meta({
      description: '1-based line number, or `null` if unknown.',
    }),
    column: z.number().int().positive().nullable().meta({
      description: '1-based column number, or `null` if unknown.',
    }),
  })
  .meta({
    id: 'SettingsFileProblem',
    description: 'A settings file error and its location.',
  });

const ChangeBlockedSchema = SettingsFileProblemSchema.nullable().meta({
  description:
    'Where a value or YAML alias replaces this setting’s group; fix it before changing the setting. `null` when nothing blocks the change.',
});

export const UnreadableSettingsSchema = SettingsFileProblemSchema.meta({
  description:
    'Present when the server cannot read the settings, for example because the file contains invalid YAML. All settings use their defaults and remain read-only until you fix the file.',
});

export type UnreadableSettings = z.infer<typeof UnreadableSettingsSchema>;

const placeKnownOrNull = z
  .number()
  .int()
  .positive()
  .nullish()
  .transform((place) => place ?? null);

const ReceivedFileProblemSchema = SettingsFileProblemSchema.extend({
  line: placeKnownOrNull,
  column: placeKnownOrNull,
});

export interface SettingReading<Value, Source extends SettingSource = SettingSource> {
  readonly value: Value;
  readonly source: Source;
  readonly canChange: boolean;
  readonly changeBlocked: z.infer<typeof ChangeBlockedSchema>;
}

export type SettingsReadings<
  L extends SettingsList,
  Source extends SettingSource = SettingSource,
> = {
  readonly [E in L[number] as E['name']]: SettingReading<z.output<E['schema']>, Source>;
};

export interface SettingsAnswer<
  L extends SettingsList,
  Source extends SettingSource = SettingSource,
> {
  readonly settings: SettingsReadings<L, Source>;
  readonly unreadable?: UnreadableSettings;
}

type AnswerSchema<E extends SettingEntry> =
  E extends SettingEntry<string, z.ZodType, SettingKeptPer, infer Answer> ? Answer : never;

const VALUE_IN_EFFECT = { description: 'Active value for this setting.' } as const;

export function answerSchema<E extends SettingEntry>(entry: E): AnswerSchema<E> {
  return (entry.answer?.(VALUE_IN_EFFECT) ?? entry.schema.meta(VALUE_IN_EFFECT)) as AnswerSchema<E>;
}

function readingSchema<E extends SettingEntry>(entry: E) {
  return z
    .strictObject({
      value: answerSchema(entry),
      source: SettingSourceSchema,
      canChange: CanChangeSchema,
      changeBlocked: ChangeBlockedSchema,
    })
    .meta({ description: entry.description });
}

type ReadingsShape<L extends SettingsList> = {
  [E in L[number] as E['name']]: z.ZodOptional<ReturnType<typeof readingSchema<E>>>;
};

function readingsShape<L extends SettingsList>(settings: L): ReadingsShape<L> {
  return Object.fromEntries(
    settings.map((entry) => [
      entry.name,
      readingSchema(entry).optional().meta({ 'x-openknowledge-omitted-when': 'not_supported' }),
    ]),
  ) as ReadingsShape<L>;
}

export function settingsAnswerSchema<L extends SettingsList>(settings: L) {
  return z.strictObject({
    settings: z.strictObject(readingsShape(settings)).meta({
      description:
        'Settings supported by this endpoint, keyed by name. Unsupported settings are omitted.',
    }),
    unreadable: UnreadableSettingsSchema.optional().meta({
      'x-openknowledge-omitted-when': 'not_applicable',
    }),
  });
}

type SetShape<L extends SettingsList> = {
  [E in L[number] as E['name']]: z.ZodOptional<E['schema']>;
};

function setShape<L extends SettingsList>(settings: L): SetShape<L> {
  return Object.fromEntries(
    settings.map((entry) => [
      entry.name,
      entry.schema.meta({ description: entry.description }).optional(),
    ]),
  ) as SetShape<L>;
}

export function settingsChangeSchema<L extends SettingsList>(settings: L) {
  const names = settings.map((entry): SettingName<L> => entry.name);
  return z
    .strictObject({
      set: z.strictObject(setShape(settings)).optional().meta({
        description:
          'Values to save by setting name. Saving the default value still sets `source` to `chosen`.',
      }),
      reset: z.array(z.enum(names)).optional().meta({
        uniqueItems: true,
        description:
          'Setting names to reset. Removes their saved values and restores the defaults.',
      }),
    })
    .superRefine((change, context) => {
      const set = Object.keys(change.set ?? {});
      const reset = change.reset ?? [];
      if (set.length === 0 && reset.length === 0)
        context.addIssue({ code: 'custom', message: 'Name at least one setting to set or reset' });
      refuseRepeatedEntries(context, 'setting', ['set', set], ['reset', reset]);
    })
    .meta({
      description:
        'Set or reset at least one setting. Include each name only once, in either `set` or `reset`. All changes succeed or fail together.',
      anyOf: [
        { required: ['set'], properties: { set: { minProperties: 1 } } },
        { required: ['reset'], properties: { reset: { minItems: 1 } } },
      ],
    });
}

export type SettingsChange<L extends SettingsList> = z.output<
  ReturnType<typeof settingsChangeSchema<L>>
>;

export type UnrecognizedSettingReading = SettingReading<string>;

export interface SettingsReading<L extends SettingsList> {
  readonly settings: Partial<SettingsReadings<L>>;
  readonly unrecognized?: { readonly [N in SettingName<L>]?: UnrecognizedSettingReading };
  readonly unreadable?: UnreadableSettings;
}

function plainRecord(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function readingOf(value: z.ZodType) {
  return z.object({
    value,
    source: SettingSourceSchema,
    canChange: CanChangeSchema,
    changeBlocked: z
      .object(ReceivedFileProblemSchema.shape)
      .nullish()
      .transform((blocked) => blocked ?? null),
  });
}

function unrecognizedReading(
  entry: SettingEntry,
  served: unknown,
): UnrecognizedSettingReading | undefined {
  const open = entry.answer?.(VALUE_IN_EFFECT);
  if (open === undefined) return undefined;
  const decoded = readingOf(open).safeParse(served);
  if (!decoded.success) return undefined;
  const { value, ...reading } = decoded.data;
  return typeof value === 'string' ? { ...reading, value } : undefined;
}

export function readSettingsAnswer<L extends SettingsList>(
  settings: L,
  answer: unknown,
): SettingsReading<L> {
  const received = plainRecord(answer);
  const entries = plainRecord(received?.settings);
  const readings: Record<string, SettingReading<unknown>> = {};
  const unrecognized: Record<string, UnrecognizedSettingReading> = {};
  for (const entry of settings) {
    if (entries === undefined || !Object.hasOwn(entries, entry.name)) continue;
    const served = entries[entry.name];
    const decoded = readingOf(entry.schema).safeParse(served);
    if (decoded.success) {
      readings[entry.name] = decoded.data;
      continue;
    }
    const unknownValue = unrecognizedReading(entry, served);
    if (unknownValue !== undefined) unrecognized[entry.name] = unknownValue;
  }
  const unreadable = ReceivedFileProblemSchema.loose().safeParse(received?.unreadable);
  return {
    settings: readings as Partial<SettingsReadings<L>>,
    ...(Object.keys(unrecognized).length > 0
      ? { unrecognized: unrecognized as SettingsReading<L>['unrecognized'] }
      : {}),
    ...(unreadable.success ? { unreadable: unreadable.data } : {}),
  };
}

export const settingsAnswerFilledIn = nullFilledIn('settings.*.changeBlocked');
