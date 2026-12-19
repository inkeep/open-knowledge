import { z } from 'zod';
import { LocalDeviceSettingCapabilitiesSchema } from '../public-api/capabilities.ts';
import { procedure } from '../public-api/define.ts';
import { causes } from '../public-api/errors/causes/index.ts';
import { InputValidationIssuesSchema } from '../public-api/families/shared.ts';
import { fileSettingsShape, refineFileBackedAnswer } from '../settings/answer-schema.ts';
import { DEVICE_SETTINGS } from '../settings/list.ts';
import { settingsChangeSchema } from '../settings/wire.ts';
import { localEndpoint } from './admission.ts';

export const LOCAL_DEVICE_SETTINGS_PATH = '/v1/local/device/settings';

const { settings, unreadable } = fileSettingsShape(
  DEVICE_SETTINGS,
  LocalDeviceSettingCapabilitiesSchema,
);
const LocalDeviceSettingValuesSchema = settings.meta({ id: 'LocalDeviceSettingValues' });

export const LocalDeviceSettingsSchema = z
  .strictObject({ settings: LocalDeviceSettingValuesSchema, unreadable })
  .superRefine(refineFileBackedAnswer)
  .meta({
    id: 'LocalDeviceSettings',
    description: 'Settings kept on this device, shared by everyone using the app here.',
  });

const UpdatedLocalDeviceSettingsSchema = z
  .strictObject({ settings: LocalDeviceSettingValuesSchema })
  .superRefine(refineFileBackedAnswer)
  .meta({
    id: 'UpdatedLocalDeviceSettings',
    description: 'Device settings after a successful update.',
  });

export const getLocalDeviceSettings = procedure(
  {
    method: 'GET',
    path: LOCAL_DEVICE_SETTINGS_PATH,
    operationId: 'local_device_settings_get',
    summary: 'Get device settings',
    description:
      'Returns settings shared by everyone on this device. Check `capabilities.change` before editing. A blocked group has a `problem`. If the whole file is `unreadable`, every setting uses its default and cannot be changed.',
    tags: ['Device'],
  },
  {
    permission: localEndpoint(),
    stability: 'stable',
    effect: 'read',
  },
).output(LocalDeviceSettingsSchema);

export const updateLocalDeviceSettings = procedure(
  {
    method: 'PATCH',
    path: LOCAL_DEVICE_SETTINGS_PATH,
    operationId: 'local_device_settings_update',
    summary: 'Set or reset device settings',
    description:
      'Applies all changes together and returns the updated settings. Resetting removes the saved value. Invalid changes return `400`. An unreadable file or blocked group returns `409` (`SETTINGS_UNREADABLE`). Neither error changes the file.',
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
  .input(settingsChangeSchema(DEVICE_SETTINGS))
  .output(UpdatedLocalDeviceSettingsSchema);
