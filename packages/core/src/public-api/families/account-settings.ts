import * as z from 'zod';
import { settingRows } from '../../settings/answer-schema.ts';
import { ACCOUNT_SETTINGS } from '../../settings/list.ts';
import { settingsChangeSchema } from '../../settings/wire.ts';
import { SettingsThemeSchema } from '../../theme/settings-themes.ts';
import { AccountSettingCapabilitiesSchema } from '../capabilities.ts';
import { responseEnum } from '../response-enum.ts';
import { InputValidationIssuesSchema } from './shared.ts';

export const AccountSettingsChangeSchema = settingsChangeSchema(ACCOUNT_SETTINGS);

export const SAVED_THEMES_IN_USE_DESCRIPTION =
  'Custom themes referenced by `appearance.colorThemeLight` or `appearance.colorThemeDark`, listed once each. Missing or invalid themes are omitted. A temporarily unavailable theme causes `503` on read and is omitted after an update.';

const AccountSettingSourceSchema = responseEnum(['default', 'chosen', 'unusable'], {
  description:
    '`default` means nothing saved, `chosen` a saved choice and `unusable` an invalid choice using the default. Other sources may appear.',
});

export const AccountSettingsAnswerSchema = z
  .strictObject({
    settings: settingRows(ACCOUNT_SETTINGS, {
      source: AccountSettingSourceSchema,
      capabilities: AccountSettingCapabilitiesSchema,
    }).describe('Current values for supported account settings.'),
    savedThemesInUse: z
      .array(SettingsThemeSchema)
      .meta({ description: SAVED_THEMES_IN_USE_DESCRIPTION }),
  })
  .meta({
    id: 'AccountSettings',
    description: 'Current account settings, including any updates from this request.',
  });

export const accountSettingsChangeErrors = {
  BAD_REQUEST: { data: InputValidationIssuesSchema.optional() },
} as const;
