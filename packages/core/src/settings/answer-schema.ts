import * as z from 'zod';
import { type Capabilities, whyNot } from '../public-api/capability-list.ts';
import { carryingMeta } from '../public-api/schema-meta.ts';
import { timestampSchema } from '../public-api/timestamps.ts';
import type { SettingEntry, SettingsList } from './entry.ts';
import {
  answerSchema,
  SettingSourceSchema,
  SettingsFileProblemSchema,
  UnreadableSettingsSchema,
} from './wire.ts';

function settingRowSchema<E extends SettingEntry, Fields extends z.ZodRawShape>(
  entry: E,
  fields: Fields,
) {
  return z
    .strictObject({ value: answerSchema(entry), ...fields })
    .describe(entry.description)
    .optional()
    .meta({ 'x-openknowledge-omitted-when': 'not_supported' });
}

export function settingRows<L extends SettingsList, Fields extends z.ZodRawShape>(
  list: L,
  fields: Fields,
) {
  const rows = Object.fromEntries(
    list.map((entry) => [entry.name, settingRowSchema(entry, fields)]),
  ) as {
    [E in L[number] as E['name']]: ReturnType<typeof settingRowSchema<E, Fields>>;
  };
  return z.strictObject(rows);
}

export function fileSettingsShape<L extends SettingsList, C extends z.ZodObject>(
  list: L,
  capabilities: C,
) {
  return {
    settings: settingRows(list, {
      source: SettingSourceSchema,
      capabilities,
      problem: SettingsFileProblemSchema.optional().meta({
        'x-openknowledge-omitted-when': 'not_applicable',
        description:
          'Local file error blocking edits to this settings group. Omitted when the entire file is unreadable.',
      }),
    }).describe('Current values for supported settings.'),
    unreadable: UnreadableSettingsSchema.optional().meta({
      'x-openknowledge-omitted-when': 'not_applicable',
      description:
        'When the entire file cannot be read, every setting uses its default with `source: "unreadable"` and cannot be changed. Successful updates omit this field.',
    }),
  };
}

export function updatedAnswerSchema<T extends z.ZodObject>(
  answer: T,
  readOnlyFields: readonly (keyof z.output<T> & string)[],
) {
  return carryingMeta(
    answer,
    answer.clone(answer.def).superRefine((value, context) => {
      for (const field of readOnlyFields) {
        if (value[field] !== undefined)
          context.addIssue({
            code: 'custom',
            path: [field],
            message: `A successful settings update must omit ${field}.`,
          });
      }
    }),
  );
}

interface FileBackedAnswer {
  readonly settings: Readonly<
    Record<
      string,
      | {
          readonly source: string;
          readonly capabilities: Capabilities<'change'>;
          readonly problem?: unknown;
        }
      | undefined
    >
  >;
  readonly unreadable?: unknown;
}

export function refineFileBackedAnswer(
  { settings, unreadable }: FileBackedAnswer,
  context: z.core.$RefinementCtx,
) {
  for (const [name, row] of Object.entries(settings)) {
    if (row === undefined) continue;
    const blockedByFile = whyNot(row.capabilities, 'change').includes('settings_unreadable');
    if (unreadable !== undefined) {
      if (row.source !== 'unreadable' || row.problem !== undefined || !blockedByFile) {
        context.addIssue({
          code: 'custom',
          path: ['settings', name],
          message:
            'An unreadable file requires source "unreadable", reason "settings_unreadable" and no group problem.',
        });
      }
      continue;
    }
    if (row.source === 'unreadable') {
      context.addIssue({
        code: 'custom',
        path: ['settings', name, 'source'],
        message: 'Source "unreadable" requires a file error in unreadable.',
      });
    }
    if (blockedByFile !== (row.problem !== undefined)) {
      context.addIssue({
        code: 'custom',
        path: ['settings', name, 'problem'],
        message: 'Only a setting blocked by "settings_unreadable" must carry a group problem.',
      });
    }
  }
}

export const CloudUnreachableSchema = z
  .strictObject({
    readAt: timestampSchema('When this computer last fetched the settings in this copy.'),
  })
  .meta({
    id: 'CloudUnreachable',
    description:
      'This computer is showing a saved copy it could not refresh or confirm. `readAt` is the last fetch time. A change checks the connection independently. Successful updates omit this field.',
  });

export function refineMarkedCopy(
  {
    settings,
    unreadable,
    cloudUnreachable,
  }: FileBackedAnswer & { readonly cloudUnreachable?: unknown },
  context: z.core.$RefinementCtx,
) {
  const marked = cloudUnreachable !== undefined;
  if (marked && unreadable !== undefined)
    context.addIssue({
      code: 'custom',
      path: ['cloudUnreachable'],
      message: 'An account copy cannot have a file error.',
    });
  for (const [name, row] of Object.entries(settings)) {
    if (row === undefined) continue;
    const reasons = whyNot(row.capabilities, 'change');
    if (reasons.includes('cloud_unreachable') !== marked)
      context.addIssue({
        code: 'custom',
        path: ['settings', name, 'capabilities', 'change', 'reasons'],
        message: 'Only a marked account copy requires the cloud_unreachable reason.',
      });
    if (
      marked &&
      (row.problem !== undefined ||
        reasons.includes('settings_unreadable') ||
        row.source === 'misplaced')
    )
      context.addIssue({
        code: 'custom',
        path: ['settings', name],
        message: 'An account copy cannot have a local file problem or misplaced value.',
      });
  }
}
