import { z } from 'zod';
import { parseBrainKey } from '../names/keys.ts';
import { LocalDeviceSettingCapabilitiesSchema } from '../public-api/capabilities.ts';
import { procedure } from '../public-api/define.ts';
import { causes } from '../public-api/errors/causes/index.ts';
import { InputValidationIssuesSchema } from '../public-api/families/shared.ts';
import { fileSettingsShape, refineFileBackedAnswer } from '../settings/answer-schema.ts';
import { DEVICE_BRAIN_SETTINGS } from '../settings/list.ts';
import { settingsChangeSchema } from '../settings/wire.ts';
import { localEndpoint } from './admission.ts';

export const LOCAL_DEVICE_BRAIN_SETTINGS_PATH = '/v1/local/device/brains/{brainKey}/settings';

const params = z.strictObject({
  brainKey: z
    .string()
    .refine((text) => parseBrainKey(text) !== undefined)
    .describe('The canonical brain key, percent-encoded as one path segment.'),
});

const { settings, unreadable } = fileSettingsShape(
  DEVICE_BRAIN_SETTINGS,
  LocalDeviceSettingCapabilitiesSchema,
);
const LocalDeviceBrainSettingValuesSchema = settings.meta({ id: 'LocalDeviceBrainSettingValues' });

export const LocalDeviceBrainSettingsSchema = z
  .strictObject({ settings: LocalDeviceBrainSettingValuesSchema, unreadable })
  .superRefine(refineFileBackedAnswer)
  .meta({
    id: 'LocalDeviceBrainSettings',
    description: 'Settings kept for one brain on this computer.',
  });

const UpdatedLocalDeviceBrainSettingsSchema = z
  .strictObject({ settings: LocalDeviceBrainSettingValuesSchema })
  .superRefine(refineFileBackedAnswer)
  .meta({
    id: 'UpdatedLocalDeviceBrainSettings',
    description: 'Per-brain device settings after a successful update.',
  });

export const getLocalDeviceBrainSettings = procedure(
  {
    method: 'GET',
    path: LOCAL_DEVICE_BRAIN_SETTINGS_PATH,
    operationId: 'local_device_brains_settings_get',
    summary: 'Read settings for one brain on this computer',
    description:
      'Returns this brain’s settings on this device for all accounts. Check `capabilities.change` before editing. A blocked group has a `problem`. If the file is `unreadable`, every setting uses its default. An invalid brain key returns `400`.',
    tags: ['Device'],
  },
  {
    permission: localEndpoint(),
    stability: 'stable',
    effect: 'read',
  },
)
  .errors({ BAD_REQUEST: {} })
  .input(params)
  .output(LocalDeviceBrainSettingsSchema);

export const updateLocalDeviceBrainSettings = procedure(
  {
    method: 'PATCH',
    path: LOCAL_DEVICE_BRAIN_SETTINGS_PATH,
    operationId: 'local_device_brains_settings_update',
    inputStructure: 'detailed',
    summary: 'Set or reset settings for one brain on this computer',
    description:
      'Applies all changes together and returns the updated settings. An invalid brain key or setting returns `400`. An unreadable file or blocked group returns `409` (`SETTINGS_UNREADABLE`). Neither error changes the file.',
    tags: ['Device'],
  },
  {
    permission: localEndpoint(),
    stability: 'stable',
    effect: 'update',
    idempotent: true,
  },
)
  .errors({
    BAD_REQUEST: { data: InputValidationIssuesSchema.optional() },
    ...causes('SETTINGS_UNREADABLE'),
  })
  .input(z.strictObject({ params, body: settingsChangeSchema(DEVICE_BRAIN_SETTINGS) }))
  .output(UpdatedLocalDeviceBrainSettingsSchema);
