import * as z from 'zod';
import type { SettingEntry } from '../../settings/entry.ts';
import { ACCOUNT_SETTINGS, type AccountSettingsList } from '../../settings/list.ts';
import { answerSchema, settingsChangeSchema } from '../../settings/wire.ts';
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

function accountRow<E extends SettingEntry>(entry: E) {
  return z
    .strictObject({
      value: answerSchema(entry),
      source: AccountSettingSourceSchema,
      capabilities: AccountSettingCapabilitiesSchema,
    })
    .describe(entry.description)
    .optional()
    .meta({ 'x-openknowledge-omitted-when': 'not_supported' });
}

const rows = Object.fromEntries(
  ACCOUNT_SETTINGS.map((entry) => [entry.name, accountRow(entry)]),
) as {
  [E in AccountSettingsList[number] as E['name']]: ReturnType<typeof accountRow<E>>;
};

export const AccountSettingsAnswerSchema = z
  .strictObject({
    settings: z.strictObject(rows).describe('Current values for supported account settings.'),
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
