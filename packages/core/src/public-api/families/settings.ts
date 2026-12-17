import { openapi } from '@orpc/openapi';
import * as z from 'zod';
import { BRAIN_SETTINGS } from '../../settings/list.ts';
import {
  settingsAnswerFilledIn,
  settingsAnswerSchema,
  settingsChangeSchema,
} from '../../settings/wire.ts';
import { procedure } from '../define.ts';
import { causes } from '../errors/causes/index.ts';
import { brainRelationAction } from '../permission.ts';
import { BrainApiIdSchema, brainBase, readErrors } from './shared.ts';

const settingsWriteErrors = {
  ...readErrors,
  ...causes('GIT_OPERATION_IN_PROGRESS', 'SETTINGS_UNREADABLE'),
} as const;

export const BrainSettingsAnswerSchema = settingsAnswerSchema(BRAIN_SETTINGS).meta({
  id: 'BrainSettings',
  description: 'Current settings supported by the server, including any changes from this request.',
});

export const BrainSettingsChangeSchema = settingsChangeSchema(BRAIN_SETTINGS);

export const getBrainSettings = procedure(
  {
    method: 'GET',
    path: `${brainBase}/settings`,
    operationId: 'brains_settings_get',
    summary: "Get a brain's settings",
    description:
      'Returns each brain setting’s active value, `source`, and `canChange` flag. If saved settings are unreadable, returns defaults with `unreadable` set.',
  },
  {
    credentials: 'api-client',
    permission: {
      requires: brainRelationAction('can_view'),
      text: 'Cloud requests require `can_view` on the brain. Local requests need no credentials.',
    },
    stability: 'stable',
    effect: 'read',
    earlierAnswer: settingsAnswerFilledIn,
    mcp: {
      summary:
        "Get a brain's settings: each setting's value, whether it was chosen or is the default, and whether you may change it",
    },
  },
)
  .errors(readErrors)
  .input(z.strictObject({ brainId: BrainApiIdSchema }))
  .output(BrainSettingsAnswerSchema);

export const updateBrainSettings = procedure(
  {
    method: 'PATCH',
    path: `${brainBase}/settings`,
    operationId: 'brains_settings_update',
    summary: "Set or reset a brain's settings",
    description:
      'Sets or resets brain settings atomically and returns the updated settings. Omitted settings keep their values; the last update wins.',
  },
  {
    credentials: 'api-client',
    permission: {
      requires: brainRelationAction('can_edit'),
      text: 'Cloud requests require `can_edit` on the brain. Local requests need no credentials.',
    },
    stability: 'stable',
    effect: 'update',
    earlierAnswer: settingsAnswerFilledIn,
    idempotent: true,
    mcp: {
      summary:
        "Set or reset a brain's settings by name; all of it applies or none, and the last change wins for each setting",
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
  .output(BrainSettingsAnswerSchema);
