import * as z from 'zod';
import { ACCOUNT_SETTINGS } from '../../settings/list.ts';
import { settingsAnswerSchema, settingsChangeSchema } from '../../settings/wire.ts';
import { SettingsThemeSchema } from '../../theme/settings-themes.ts';
import { causes } from '../errors/causes/index.ts';
import { InputValidationIssuesSchema } from './shared.ts';

export const AccountSettingsChangeSchema = settingsChangeSchema(ACCOUNT_SETTINGS);

export const SAVED_THEMES_IN_USE_DESCRIPTION =
  'Custom themes used by `appearance.colorThemeLight` or `appearance.colorThemeDark`, listed once each. Missing or invalid themes are omitted. If a theme is temporarily unavailable, a read returns `503` and a successful update omits that theme. Some servers omit this field.';

export const AccountSettingsAnswerSchema = settingsAnswerSchema(ACCOUNT_SETTINGS)
  .extend({
    savedThemesInUse: z
      .array(SettingsThemeSchema)
      .optional()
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
