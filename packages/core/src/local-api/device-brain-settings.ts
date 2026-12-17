import { z } from 'zod';
import { parseBrainKey } from '../names/keys.ts';
import { procedure } from '../public-api/define.ts';
import { causes } from '../public-api/errors/causes/index.ts';
import { InputValidationIssuesSchema } from '../public-api/families/shared.ts';
import { DEVICE_BRAIN_SETTINGS } from '../settings/list.ts';
import {
  settingsAnswerFilledIn,
  settingsAnswerSchema,
  settingsChangeSchema,
} from '../settings/wire.ts';
import { localEndpoint } from './admission.ts';

export const LOCAL_DEVICE_BRAIN_SETTINGS_PATH = '/v1/local/device/brains/{brainKey}/settings';

const params = z.strictObject({
  brainKey: z
    .string()
    .refine((text) => parseBrainKey(text) !== undefined)
    .describe('The canonical brain key, percent-encoded as one path segment.'),
});
const answer = settingsAnswerSchema(DEVICE_BRAIN_SETTINGS).meta({
  id: 'LocalDeviceBrainSettings',
  description: 'Settings kept for one brain on this computer.',
});

export const getLocalDeviceBrainSettings = procedure(
  {
    method: 'GET',
    path: LOCAL_DEVICE_BRAIN_SETTINGS_PATH,
    operationId: 'local_device_brains_settings_get',
    summary: 'Read settings for one brain on this computer',
    description:
      'Returns this brain’s settings on this device for all accounts. Unset settings use their defaults. An invalid brain key returns `400`.',
    tags: ['Device'],
  },
  {
    permission: localEndpoint(),
    stability: 'stable',
    effect: 'read',
    earlierAnswer: settingsAnswerFilledIn,
  },
)
  .errors({ BAD_REQUEST: {} })
  .input(params)
  .output(answer);

export const updateLocalDeviceBrainSettings = procedure(
  {
    method: 'PATCH',
    path: LOCAL_DEVICE_BRAIN_SETTINGS_PATH,
    operationId: 'local_device_brains_settings_update',
    inputStructure: 'detailed',
    summary: 'Set or reset settings for one brain on this computer',
    description:
      'Applies all changes together and returns the updated settings. An invalid brain key or setting returns `400`. An unreadable settings file returns `409` (`SETTINGS_UNREADABLE`). Neither error changes the file.',
    tags: ['Device'],
  },
  {
    permission: localEndpoint(),
    stability: 'stable',
    effect: 'update',
    earlierAnswer: settingsAnswerFilledIn,
    idempotent: true,
  },
)
  .errors({
    BAD_REQUEST: { data: InputValidationIssuesSchema.optional() },
    ...causes('SETTINGS_UNREADABLE'),
  })
  .input(z.strictObject({ params, body: settingsChangeSchema(DEVICE_BRAIN_SETTINGS) }))
  .output(answer);
