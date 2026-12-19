import * as z from 'zod';
import { type Capabilities, whyNot } from '../public-api/capability-list.ts';
import type { CapabilityDecisionSchema } from '../public-api/capability-list-schema.ts';
import type { ReasonOf } from '../public-api/reasons.ts';
import { type OpenEnum, responseEnum } from '../public-api/response-enum.ts';
import { refuseRepeatedEntries } from '../schemas/collection-changes.ts';
import type { SettingEntry, SettingKeptPer, SettingName, SettingsList } from './entry.ts';
import type { AccountSettingsList } from './list.ts';

export const FILE_SETTING_SOURCES = [
  'default',
  'chosen',
  'unusable',
  'misplaced',
  'unreadable',
] as const;

export type KnownSettingSource = (typeof FILE_SETTING_SOURCES)[number];
export type SettingSource = OpenEnum<KnownSettingSource>;

export function classifySettingSource(source: SettingSource): 'chosen' | 'broken' | 'default' {
  if (source === 'chosen') return 'chosen';
  return source === 'unusable' || source === 'misplaced' ? 'broken' : 'default';
}

export const SettingSourceSchema = responseEnum(FILE_SETTING_SOURCES, {
  description:
    '`default` means nothing saved, `chosen` a saved choice. An invalid value (`unusable`), ungrouped local key (`misplaced`) or unreadable local file (`unreadable`) uses the default. Other sources may appear.',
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

export const UnreadableSettingsSchema = SettingsFileProblemSchema.meta({
  description:
    'Present when the server cannot read the settings, for example because the file contains invalid YAML. All settings use their defaults and remain read-only until you fix the file.',
});

export type UnreadableSettings = z.infer<typeof UnreadableSettingsSchema>;

export function settingsUnreadableData({ file, line, column }: UnreadableSettings) {
  return {
    location: { file, line, column },
    reasons: ['settings_unreadable'] as const satisfies [ReasonOf<'deviceSetting'>],
  };
}

export interface SettingReading<Value, Source extends SettingSource = SettingSource> {
  readonly value: Value;
  readonly source: Source;
  readonly capabilities: Capabilities<'change'>;
  readonly problem?: UnreadableSettings;
}

export type SettingsReadings<
  L extends SettingsList,
  Source extends SettingSource = SettingSource,
> = {
  readonly [E in L[number] as E['name']]: SettingReading<z.output<E['schema']>, Source>;
};

export type SettingChangeCapabilities = { change: z.input<typeof CapabilityDecisionSchema> };

interface AnsweredSetting<Value, Source extends SettingSource>
  extends SettingReading<Value, Source> {
  readonly capabilities: SettingChangeCapabilities;
}

export interface SettingsAnswer<
  L extends SettingsList,
  Source extends SettingSource = SettingSource,
> {
  readonly settings: {
    readonly [E in L[number] as E['name']]: AnsweredSetting<z.output<E['schema']>, Source>;
  };
  readonly unreadable?: UnreadableSettings;
}

type AnswerSchema<E extends SettingEntry> =
  E extends SettingEntry<string, z.ZodType, SettingKeptPer, infer Answer> ? Answer : never;

const VALUE_IN_EFFECT = { description: 'Active value for this setting.' } as const;

export function answerSchema<E extends SettingEntry>(entry: E): AnswerSchema<E> {
  return (entry.answer?.(VALUE_IN_EFFECT) ?? entry.schema.meta(VALUE_IN_EFFECT)) as AnswerSchema<E>;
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

type ReadingRows<Values> = { [Name in keyof Values]?: SettingReading<Values[Name]> };

function markRows<Values>(rows: ReadingRows<Values>): ReadingRows<Values> {
  const marked = { ...rows };
  for (const name in rows) {
    const row = rows[name];
    if (row === undefined) continue;
    const reasons = whyNot(row.capabilities, 'change');
    if (reasons.includes('cloud_unreachable')) continue;
    marked[name] = {
      ...row,
      capabilities: {
        ...row.capabilities,
        change: { allowed: false, reasons: [...reasons, 'cloud_unreachable'] },
      },
    };
  }
  return marked;
}

export function markSettingsCloudUnreachable(
  reading: SettingsReading<AccountSettingsList>,
): SettingsReading<AccountSettingsList> {
  return {
    settings: markRows(reading.settings),
    ...(reading.unrecognized === undefined ? {} : { unrecognized: markRows(reading.unrecognized) }),
  };
}
