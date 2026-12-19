import { openapi } from '@orpc/openapi';
import * as z from 'zod';
import type { SettingEntry } from '../../settings/entry.ts';
import { BRAIN_SETTINGS, type BrainSettingsList } from '../../settings/list.ts';
import {
  answerSchema,
  SETTING_SOURCES,
  SettingsFileProblemSchema,
  settingsChangeSchema,
  UnreadableSettingsSchema,
} from '../../settings/wire.ts';
import { BrainSettingCapabilitiesSchema } from '../capabilities.ts';
import { procedure } from '../define.ts';
import { causes } from '../errors/causes/index.ts';
import { brainRelationAction } from '../permission.ts';
import { responseEnum } from '../response-enum.ts';
import { BrainApiIdSchema, brainBase, notFoundError } from './shared.ts';

const settingsReadErrors = { NOT_FOUND: notFoundError, ...causes('BRAIN_BUSY') } as const;

const settingsWriteErrors = {
  ...settingsReadErrors,
  ...causes(
    'STORAGE_ERROR',
    'NOT_IMPLEMENTED',
    'OUTSIDE_BRAIN',
    'GIT_OPERATION_IN_PROGRESS',
    'SETTINGS_UNREADABLE',
  ),
} as const;

const BRAIN_SETTING_SOURCES = [...SETTING_SOURCES, 'unreadable'] as const;

const BrainSettingSourceSchema = responseEnum(BRAIN_SETTING_SOURCES, {
  description:
    '`default` means nothing saved, `chosen` a saved choice. An invalid value (`unusable`), ungrouped local key (`misplaced`) or unreadable local file (`unreadable`) uses the default. Other sources may appear.',
});

function brainRow<E extends SettingEntry>(entry: E) {
  return z
    .strictObject({
      value: answerSchema(entry),
      source: BrainSettingSourceSchema,
      capabilities: BrainSettingCapabilitiesSchema,
      problem: SettingsFileProblemSchema.optional().meta({
        'x-openknowledge-omitted-when': 'not_applicable',
        description:
          'Local file error blocking edits to this settings group. Omitted when the entire file is unreadable.',
      }),
    })
    .describe(entry.description)
    .optional()
    .meta({ 'x-openknowledge-omitted-when': 'not_supported' });
}

const rows = Object.fromEntries(BRAIN_SETTINGS.map((entry) => [entry.name, brainRow(entry)])) as {
  [E in BrainSettingsList[number] as E['name']]: ReturnType<typeof brainRow<E>>;
};

const settingsField = z
  .strictObject(rows)
  .meta({ id: 'BrainSettingValues', description: 'Current values for supported settings.' });

function checkRows(
  settings: z.infer<typeof settingsField>,
  unreadable: unknown,
  context: z.core.$RefinementCtx,
) {
  for (const [name, row] of Object.entries(settings)) {
    if (row === undefined) continue;
    const blockedByFile = row.capabilities.change.reasons.includes('settings_unreadable');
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

export const BrainSettingsAnswerSchema = z
  .strictObject({
    settings: settingsField,
    unreadable: UnreadableSettingsSchema.optional().meta({
      'x-openknowledge-omitted-when': 'not_applicable',
      description:
        'Local folder brains only. When the entire file cannot be read, every setting uses its default with `source: "unreadable"` and cannot be changed.',
    }),
  })
  .superRefine(({ settings, unreadable }, context) => checkRows(settings, unreadable, context))
  .meta({
    id: 'BrainSettings',
    description: 'Current brain settings, including any updates from this request.',
  });

const UpdatedBrainSettingsAnswerSchema = z
  .strictObject({ settings: settingsField })
  .superRefine(({ settings }, context) => checkRows(settings, undefined, context))
  .meta({
    id: 'UpdatedBrainSettings',
    description: 'Brain settings after a successful update.',
  });

export const BrainSettingsChangeSchema = settingsChangeSchema(BRAIN_SETTINGS);

export const getBrainSettings = procedure(
  {
    method: 'GET',
    path: `${brainBase}/settings`,
    operationId: 'brains_settings_get',
    summary: "Get a brain's settings",
    description:
      'Returns the active values in `settings`. Check `capabilities.change` before editing and `source` before copying saved choices. For a local folder, `problem` identifies a blocked group and `unreadable` identifies a file that cannot be read.',
  },
  {
    credentials: 'api-client',
    permission: {
      requires: brainRelationAction('can_view'),
      text: 'Cloud requests require `can_view` on the brain. Local requests need no credentials.',
    },
    stability: 'stable',
    effect: 'read',
    mcp: {
      summary:
        "Get a brain's active settings, where each value comes from and whether you can change it",
    },
  },
)
  .errors(settingsReadErrors)
  .input(z.strictObject({ brainId: BrainApiIdSchema }))
  .output(BrainSettingsAnswerSchema);

export const updateBrainSettings = procedure(
  {
    method: 'PATCH',
    path: `${brainBase}/settings`,
    operationId: 'brains_settings_update',
    summary: "Set or reset a brain's settings",
    description:
      'Applies all changes together. A successful update returns the committed settings and omits `unreadable`. Omitted settings keep their values. The last change to each setting wins. If you lose the response, read before repeating the update.',
  },
  {
    credentials: 'api-client',
    permission: {
      requires: brainRelationAction('can_edit'),
      text: 'Cloud requests require `can_edit` on the brain. Local requests need no credentials.',
    },
    stability: 'stable',
    effect: 'update',
    idempotent: true,
    mcp: {
      summary:
        "Set or reset a brain's settings together by name. The last change wins for each setting",
    },
  },
)
  .meta(
    openapi.spec((operation) => {
      const { $schema: _dialect, ...body } = BrainSettingsChangeSchema[
        '~standard'
      ].jsonSchema.input({ target: 'draft-2020-12' });
      return {
        ...operation,
        requestBody: { required: true, content: { 'application/json': { schema: body } } },
      };
    }),
  )
  .errors(settingsWriteErrors)
  .input(BrainSettingsChangeSchema.extend({ brainId: BrainApiIdSchema }))
  .output(UpdatedBrainSettingsAnswerSchema);
