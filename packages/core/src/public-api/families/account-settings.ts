import * as z from 'zod';
import { ACCOUNT_SETTINGS } from '../../settings/list.ts';
import { settingsAnswerSchema, settingsChangeSchema } from '../../settings/wire.ts';
import { SettingsThemeSchema } from '../../theme/settings-themes.ts';
import { causes } from '../errors/causes/index.ts';
import { InputValidationIssuesSchema } from './shared.ts';

export const AccountSettingsChangeSchema = settingsChangeSchema(ACCOUNT_SETTINGS);

export const SAVED_THEMES_IN_USE_DESCRIPTION =
  'Custom themes referenced by `appearance.colorThemeLight` or `appearance.colorThemeDark`, listed once each. Missing or invalid themes are omitted. A temporarily unavailable theme causes `503` on read and is omitted after an update.';

export const AccountSettingsAnswerSchema = settingsAnswerSchema(ACCOUNT_SETTINGS)
  .extend({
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
  ...causes('SETTINGS_UNREADABLE'),
} as const;
