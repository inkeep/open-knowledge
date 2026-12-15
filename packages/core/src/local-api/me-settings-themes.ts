import { z } from 'zod';
import { nullFilledIn } from '../public-api/answer.ts';
import { procedure } from '../public-api/define.ts';
import { causes } from '../public-api/errors/causes/index.ts';
import { InputValidationIssuesSchema } from '../public-api/families/shared.ts';
import { detailedInputHeaders } from '../public-api/schemas.ts';
import {
  LocalSettingsThemeAnswerReader,
  LocalSettingsThemeResourceSchema,
  LocalSettingsThemeUnusableSchema,
  SETTINGS_THEMES_DEFAULT_ORDER,
  SETTINGS_THEMES_PAGING,
  SettingsThemeCreateSchema,
  SettingsThemeCurrentEtagSchema,
  SettingsThemeIdSchema,
  SettingsThemeIfMatchSchema,
  SettingsThemeListInputSchema,
  SettingsThemeListSchema,
  SettingsThemeUpdateSchema,
} from '../theme/settings-themes.ts';
import { localEndpoint } from './admission.ts';

const themeFilledIn = nullFilledIn('scheme.author');

export const LOCAL_ME_SETTINGS_THEMES_PATH = '/v1/local/me/settings/themes';

export const LOCAL_ME_SETTINGS_THEME_PATH = `${LOCAL_ME_SETTINGS_THEMES_PATH}/{themeId}`;

const ThemeIdParamSchema = SettingsThemeIdSchema.meta({
  description: 'Theme ID starting with `saved-`. Use the `id` from the create or list response.',
});

export const LocalSettingsThemeListSchema = SettingsThemeListSchema.extend({
  items: z
    .array(LocalSettingsThemeResourceSchema)
    .meta({ description: 'Your usable custom themes on this page.' }),
  unusable: z.array(LocalSettingsThemeUnusableSchema).meta({
    description: 'Themes excluded from `items` and the reason each is unavailable.',
  }),
}).meta({
  id: 'LocalSettingsThemeList',
  description: 'One page of custom themes, including unavailable themes.',
});

export type LocalSettingsThemeList = z.infer<typeof LocalSettingsThemeListSchema>;

export const LocalSettingsThemeListReader = z.object({
  ...LocalSettingsThemeListSchema.shape,
  items: z.array(LocalSettingsThemeAnswerReader),
  unusable: z.array(
    z.object({
      ...LocalSettingsThemeUnusableSchema.shape,
      createdAt: LocalSettingsThemeUnusableSchema.shape.createdAt.default(null),
    }),
  ),
});

export const LocalSettingsThemeGetSchema = z.strictObject({ themeId: ThemeIdParamSchema });

export const LocalSettingsThemeUpdateSchema = SettingsThemeUpdateSchema.extend({
  themeId: ThemeIdParamSchema,
  ifMatch: SettingsThemeIfMatchSchema,
});

export type LocalSettingsThemeUpdate = z.infer<typeof LocalSettingsThemeUpdateSchema>;

export const LocalSettingsThemeDeleteSchema = z.strictObject({
  themeId: ThemeIdParamSchema,
  ifMatch: SettingsThemeIfMatchSchema,
});

export type LocalSettingsThemeDelete = z.infer<typeof LocalSettingsThemeDeleteSchema>;

export const LocalSettingsThemeDeleteInputSchema = z.strictObject({
  params: LocalSettingsThemeDeleteSchema.pick({ themeId: true }),
  query: LocalSettingsThemeDeleteSchema.pick({ ifMatch: true }),
  headers: detailedInputHeaders,
  body: z.undefined().optional(),
});

export const LocalSettingsThemeDeletedSchema = z.strictObject({
  deleted: z.literal(true).meta({ description: 'Always `true`: the theme was deleted.' }),
});

export const LocalSettingsThemeDeletedReader = z.object(LocalSettingsThemeDeletedSchema.shape);

const WHERE_THEMES_ARE = 'Themes are local when signed out and in the Cloud when signed in.';

const FIRST_READ = 'A timed-out first read after sign-in returns `503` (`cloud_unreachable`).';

const LOCAL_WRITE_FAILED = 'A failed local folder write returns `503`.';

function signedInWrite(mayHave: string): string {
  return `Signed in, \`503\` (\`cloud_unreachable\`) means nothing was sent or the first read timed out, \`504\` (\`outcome_unknown\`) means ${mayHave}, so list your themes before retrying, and \`401\` (\`signed_out\`) leaves local themes unchanged.`;
}

export const listLocalMySettingsThemes = procedure(
  {
    method: 'GET',
    path: LOCAL_ME_SETTINGS_THEMES_PATH,
    operationId: 'local_me_settings_themes_list',
    summary: 'List your custom themes',
    description: `Lists your custom themes. ${SETTINGS_THEMES_PAGING}\n\n${WHERE_THEMES_ARE} Cloud pages are not cached. An unreadable local folder or unreachable Cloud returns \`503\`. ${FIRST_READ}`,
    tags: ['Me'],
  },
  {
    defaultOrder: SETTINGS_THEMES_DEFAULT_ORDER,
    permission: localEndpoint('cloud_unreachable'),
    stability: 'beta',
    effect: 'read',
    earlierAnswer: nullFilledIn('items[].scheme.author'),
  },
)
  .errors({ BAD_REQUEST: { data: InputValidationIssuesSchema.optional() } })
  .input(SettingsThemeListInputSchema)
  .output(LocalSettingsThemeListSchema);

export const getLocalMySettingsTheme = procedure(
  {
    method: 'GET',
    path: LOCAL_ME_SETTINGS_THEME_PATH,
    operationId: 'local_me_settings_themes_get',
    summary: 'Get a custom theme',
    description: `Returns a theme by ID. An unusable stored theme returns \`409\` (\`SETTINGS_UNREADABLE\`). An unreadable local folder or unreachable cloud server returns \`503\`.\n\n${WHERE_THEMES_ARE} ${FIRST_READ}`,
    tags: ['Me'],
  },
  {
    permission: localEndpoint('cloud_unreachable'),
    stability: 'beta',
    effect: 'read',
    earlierAnswer: themeFilledIn,
  },
)
  .errors({
    BAD_REQUEST: { data: InputValidationIssuesSchema.optional() },
    NOT_FOUND: {},
    ...causes('SETTINGS_UNREADABLE'),
  })
  .input(LocalSettingsThemeGetSchema)
  .output(LocalSettingsThemeResourceSchema);

export const createLocalMySettingsTheme = procedure(
  {
    method: 'POST',
    path: LOCAL_ME_SETTINGS_THEMES_PATH,
    operationId: 'local_me_settings_themes_create',
    summary: 'Create a custom theme',
    description: `Creates a theme from its name and color scheme. Returns \`201\` with the theme, or \`409\` (\`NAME_TAKEN\`) when the name’s ID is in use.\n\n${WHERE_THEMES_ARE} ${LOCAL_WRITE_FAILED}\n\n${signedInWrite('the theme may already exist')}`,
    tags: ['Me'],
    successStatus: 201,
  },
  {
    permission: localEndpoint('signed_out', 'cloud_unreachable', 'outcome_unknown'),
    stability: 'beta',
    effect: 'create',
    earlierAnswer: themeFilledIn,
  },
)
  .errors({ ...causes('NAME_TAKEN', 'SETTINGS_UNREADABLE'), GATEWAY_TIMEOUT: {} })
  .input(SettingsThemeCreateSchema)
  .output(LocalSettingsThemeResourceSchema);

export const updateLocalMySettingsTheme = procedure(
  {
    method: 'PATCH',
    path: LOCAL_ME_SETTINGS_THEME_PATH,
    operationId: 'local_me_settings_themes_update',
    summary: 'Change a custom theme',
    description: `Replaces the theme’s color scheme. Pass the latest \`etag\` as \`ifMatch\`; a stale one returns \`412\` with the current \`etag\`. An unusable theme returns \`SETTINGS_UNREADABLE\`.\n\n${WHERE_THEMES_ARE} ${LOCAL_WRITE_FAILED}\n\n${signedInWrite('the change may have succeeded')}`,
    tags: ['Me'],
  },
  {
    permission: localEndpoint('signed_out', 'cloud_unreachable', 'outcome_unknown'),
    stability: 'beta',
    effect: 'update',
    earlierAnswer: themeFilledIn,
    idempotent: true,
  },
)
  .errors({
    NOT_FOUND: {},
    PRECONDITION_FAILED: { data: SettingsThemeCurrentEtagSchema },
    ...causes('SETTINGS_UNREADABLE'),
    GATEWAY_TIMEOUT: {},
  })
  .input(LocalSettingsThemeUpdateSchema)
  .output(LocalSettingsThemeResourceSchema);

export const deleteLocalMySettingsTheme = procedure(
  {
    method: 'DELETE',
    inputStructure: 'detailed',
    path: LOCAL_ME_SETTINGS_THEME_PATH,
    operationId: 'local_me_settings_themes_delete',
    summary: 'Delete a custom theme',
    description: `Permanently deletes a theme. Pass the latest \`etag\` as \`ifMatch\`; a stale one returns \`412\` with the current \`etag\`. An unusable theme returns \`SETTINGS_UNREADABLE\`.\n\n${WHERE_THEMES_ARE} ${LOCAL_WRITE_FAILED}\n\n${signedInWrite('the theme may already be gone')}`,
    tags: ['Me'],
  },
  {
    permission: localEndpoint('signed_out', 'cloud_unreachable', 'outcome_unknown'),
    stability: 'beta',
    effect: 'delete',
    idempotent: true,
  },
)
  .errors({
    NOT_FOUND: {},
    PRECONDITION_FAILED: { data: SettingsThemeCurrentEtagSchema },
    ...causes('SETTINGS_UNREADABLE'),
    GATEWAY_TIMEOUT: {},
  })
  .input(LocalSettingsThemeDeleteInputSchema)
  .output(LocalSettingsThemeDeletedSchema);
