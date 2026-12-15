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
      'Returns each setting’s value, `source` and `canChange` flag by name. If saved settings can’t be read, the response includes default values and `unreadable` explains why.',
  },
  {
    credentials: 'api-client',
    permission: {
      requires: brainRelationAction('can_view'),
      text: 'Cloud requests require `can_view` on the brain. Local requests need no credentials.',
    },
    stability: 'beta',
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
    description: `Applies all changes together and returns the updated settings. Use \`set\` to save a value and \`reset\` to restore its default. Omitted settings keep their values. The last update wins, so read the settings before retrying if you lost the response.\n\n\`SETTINGS_UNREADABLE\` means the server can’t read saved settings. \`GIT_OPERATION_IN_PROGRESS\` means the local folder is on a different branch than folder sync expects.`,
  },
  {
    credentials: 'api-client',
    permission: {
      requires: brainRelationAction('can_edit'),
      text: 'Cloud requests require `can_edit` on the brain. Local requests need no credentials.',
    },
    stability: 'beta',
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
      const {
        $schema: _dialect,
        additionalProperties: _strict,
        ...body
      } = BrainSettingsChangeSchema['~standard'].jsonSchema.input({ target: 'draft-2020-12' });
      return {
        ...operation,
        requestBody: { required: true, content: { 'application/json': { schema: body } } },
      };
    }),
  )
  .errors(settingsWriteErrors)
  .input(BrainSettingsChangeSchema.extend({ brainId: BrainApiIdSchema }))
  .output(BrainSettingsAnswerSchema);
