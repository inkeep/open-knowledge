import { z } from 'zod';
import { isPublicApiAnswerObject, nullFilledIn } from '../public-api/answer.ts';
import { LocalMySettingCapabilitiesSchema } from '../public-api/capabilities.ts';
import { procedure } from '../public-api/define.ts';
import { causes } from '../public-api/errors/causes/index.ts';
import { AccountSettingsChangeSchema } from '../public-api/families/account-settings.ts';
import { InputValidationIssuesSchema } from '../public-api/families/shared.ts';
import {
  CloudUnreachableSchema,
  fileSettingsShape,
  refineFileBackedAnswer,
  refineMarkedCopy,
} from '../settings/answer-schema.ts';
import { ACCOUNT_SETTINGS } from '../settings/list.ts';
import { LocalSettingsThemeResourceSchema } from '../theme/settings-themes.ts';
import { localEndpoint } from './admission.ts';

const fillSettingsNulls = nullFilledIn('savedThemesInUse[].scheme.author');

function accountSettingsFilledIn(answer: unknown): unknown {
  const filled = fillSettingsNulls(answer);
  return isPublicApiAnswerObject(filled) ? { savedThemesInUse: [], ...filled } : filled;
}

export const LOCAL_ME_SETTINGS_PATH = '/v1/local/me/settings';

export { CloudUnreachableSchema };

export type CloudUnreachable = z.infer<typeof CloudUnreachableSchema>;

const LOCAL_SAVED_THEMES_IN_USE_DESCRIPTION =
  'Custom themes used by `appearance.colorThemeLight` or `appearance.colorThemeDark`, listed once each. Unavailable themes are omitted. When signed out, the app uses local theme files. When signed in, it uses the latest cloud records with `createdAt` and without `updatedAt`.';

const { settings, unreadable } = fileSettingsShape(
  ACCOUNT_SETTINGS,
  LocalMySettingCapabilitiesSchema,
);
const LocalMySettingValuesSchema = settings.meta({ id: 'LocalMySettingValues' });
const savedThemesInUse = z
  .array(LocalSettingsThemeResourceSchema)
  .meta({ description: LOCAL_SAVED_THEMES_IN_USE_DESCRIPTION });

export const LocalMySettingsSchema = z
  .strictObject({
    settings: LocalMySettingValuesSchema,
    unreadable,
    savedThemesInUse,
    cloudUnreachable: CloudUnreachableSchema.optional().meta({
      'x-openknowledge-omitted-when': 'not_applicable',
    }),
  })
  .superRefine(refineFileBackedAnswer)
  .superRefine(refineMarkedCopy)
  .meta({
    id: 'LocalMySettings',
    description: 'Settings for the signed-in account, or local settings when signed out.',
  });

export const UpdatedLocalMySettingsSchema = z
  .strictObject({ settings: LocalMySettingValuesSchema, savedThemesInUse })
  .superRefine(refineFileBackedAnswer)
  .superRefine(refineMarkedCopy)
  .meta({
    id: 'UpdatedLocalMySettings',
    description: 'Your settings after a successful update.',
  });

export type LocalMySettings = z.infer<typeof LocalMySettingsSchema>;

export const getLocalMySettings = procedure(
  {
    method: 'GET',
    path: LOCAL_ME_SETTINGS_PATH,
    operationId: 'local_me_settings_get',
    summary: 'Get your settings',
    description:
      'Returns each value, its `source` and `capabilities.change`. Signed out, check `problem` for a blocked group or `unreadable` for a file error.\n\nSigned in, `cloudUnreachable.readAt` marks the last fetch time of a copy this computer could not refresh or confirm. A PATCH checks independently and can still succeed. Without a usable copy, the API returns `503` (`cloud_unreachable`).',
    tags: ['Me'],
  },
  {
    permission: localEndpoint('cloud_unreachable'),
    stability: 'stable',
    effect: 'read',
    earlierAnswer: accountSettingsFilledIn,
  },
).output(LocalMySettingsSchema);

export const updateLocalMySettings = procedure(
  {
    method: 'PATCH',
    path: LOCAL_ME_SETTINGS_PATH,
    operationId: 'local_me_settings_update',
    summary: 'Set or reset your settings',
    description:
      'Applies `set` and `reset` together and returns the new settings; other settings stay unchanged and the last write wins. Signed out, changes apply locally, and unreadable settings return `409` (`SETTINGS_UNREADABLE`).\n\nSigned in, changes go to the Cloud, which can refuse an outdated app with `409`: `503` (`cloud_unreachable`) means nothing was sent, `504` (`outcome_unknown`) that it may have succeeded, so read the settings before retrying, and `401` (`signed_out`) leaves local settings unchanged.',
    tags: ['Me'],
  },
  {
    permission: localEndpoint('signed_out', 'cloud_unreachable', 'outcome_unknown'),
    stability: 'stable',
    effect: 'update',
    earlierAnswer: accountSettingsFilledIn,
    idempotent: true,
  },
)
  .errors({
    BAD_REQUEST: { data: InputValidationIssuesSchema.optional() },
    ...causes('SETTINGS_UNREADABLE'),
    GATEWAY_TIMEOUT: {},
  })
  .input(AccountSettingsChangeSchema)
  .output(UpdatedLocalMySettingsSchema);
