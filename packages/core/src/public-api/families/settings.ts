import { openapi } from '@orpc/openapi';
import * as z from 'zod';
import { fileSettingsShape, refineFileBackedAnswer } from '../../settings/answer-schema.ts';
import { BRAIN_SETTINGS } from '../../settings/list.ts';
import { settingsChangeSchema, UnreadableSettingsSchema } from '../../settings/wire.ts';
import { BrainSettingCapabilitiesSchema } from '../capabilities.ts';
import { procedure } from '../define.ts';
import { causes } from '../errors/causes/index.ts';
import { brainRelationAction } from '../permission.ts';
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

const BrainSettingValuesSchema = fileSettingsShape(
  BRAIN_SETTINGS,
  BrainSettingCapabilitiesSchema,
).settings.meta({
  id: 'BrainSettingValues',
  description: 'Current values for supported settings.',
});

export const BrainSettingsAnswerSchema = z
  .strictObject({
    settings: BrainSettingValuesSchema,
    unreadable: UnreadableSettingsSchema.optional().meta({
      'x-openknowledge-omitted-when': 'not_applicable',
      description:
        'Local folder brains only. When the entire file cannot be read, every setting uses its default with `source: "unreadable"` and cannot be changed.',
    }),
  })
  .superRefine(refineFileBackedAnswer)
  .meta({
    id: 'BrainSettings',
    description: 'Current brain settings, including any updates from this request.',
  });

const UpdatedBrainSettingsAnswerSchema = z
  .strictObject({ settings: BrainSettingValuesSchema })
  .superRefine(refineFileBackedAnswer)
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
