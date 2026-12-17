import { procedure } from '../public-api/define.ts';
import { causes } from '../public-api/errors/causes/index.ts';
import { InputValidationIssuesSchema } from '../public-api/families/shared.ts';
import { DEVICE_SETTINGS } from '../settings/list.ts';
import {
  settingsAnswerFilledIn,
  settingsAnswerSchema,
  settingsChangeSchema,
} from '../settings/wire.ts';
import { localEndpoint } from './admission.ts';

export const LOCAL_DEVICE_SETTINGS_PATH = '/v1/local/device/settings';

const DeviceSettingsSchema = settingsAnswerSchema(DEVICE_SETTINGS).meta({
  id: 'LocalDeviceSettings',
  description: 'Settings kept on this device, shared by everyone using the app here.',
});

export const getLocalDeviceSettings = procedure(
  {
    method: 'GET',
    path: LOCAL_DEVICE_SETTINGS_PATH,
    operationId: 'local_device_settings_get',
    summary: 'Get device settings',
    description:
      'Returns settings shared by everyone on this device. Each entry includes its value, source and whether you can change it. An `unusable` setting uses its default. If the file is unreadable, all settings use read-only defaults. Check `unreadable` for details.',
    tags: ['Device'],
  },
  {
    permission: localEndpoint(),
    stability: 'stable',
    effect: 'read',
    earlierAnswer: settingsAnswerFilledIn,
  },
).output(DeviceSettingsSchema);

export const updateLocalDeviceSettings = procedure(
  {
    method: 'PATCH',
    path: LOCAL_DEVICE_SETTINGS_PATH,
    operationId: 'local_device_settings_update',
    summary: 'Set or reset device settings',
    description:
      'Applies all changes together and returns the updated settings. Resetting removes the saved value. Invalid changes return `400`. An unreadable settings file returns `SETTINGS_UNREADABLE`. Neither error changes the file.',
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
  .input(settingsChangeSchema(DEVICE_SETTINGS))
  .output(DeviceSettingsSchema);
