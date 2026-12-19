import { openapi } from '@orpc/openapi';
import { z } from 'zod';
import { nullFilledIn } from '../public-api/answer.ts';
import { procedure } from '../public-api/define.ts';
import { causes } from '../public-api/errors/causes/index.ts';
import { InputValidationIssuesSchema } from '../public-api/families/shared.ts';
import { VERSION_IF_MATCH_HEADER } from '../public-api/request-headers.ts';
import { responseUnion } from '../public-api/response-union.ts';
import {
  LocalSettingsThemeResourceSchema,
  LocalSettingsThemeUnusableSchema,
  SavedThemeRecordReader,
  SETTINGS_THEMES_DEFAULT_ORDER,
  SETTINGS_THEMES_PAGING,
  SettingsThemeCreateInputSchema,
  SettingsThemeCurrentEtagSchema,
  SettingsThemeIdSchema,
  SettingsThemeIfMatchSchema,
  SettingsThemeListInputSchema,
  SettingsThemeListSchema,
  SettingsThemeSchema,
  SettingsThemeUnusableSchema,
  settingsThemeInputs,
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
  items: z.array(SavedThemeRecordReader),
  unusable: z.array(
    z.object({
      ...LocalSettingsThemeUnusableSchema.shape,
      createdAt: LocalSettingsThemeUnusableSchema.shape.createdAt.default(null),
    }),
  ),
});

export const {
  get: LocalSettingsThemeGetSchema,
  replace: LocalSettingsThemeReplaceSchema,
  remove: LocalSettingsThemeDeleteSchema,
  deleteInput: LocalSettingsThemeDeleteInputSchema,
} = settingsThemeInputs(ThemeIdParamSchema);

export type LocalSettingsThemeReplace = z.infer<typeof LocalSettingsThemeReplaceSchema>;

export type LocalSettingsThemeDelete = z.infer<typeof LocalSettingsThemeDeleteSchema>;

const DeletedTheme = SettingsThemeSchema.extend({
  createdAt: LocalSettingsThemeResourceSchema.shape.createdAt,
  updatedAt: SettingsThemeSchema.shape.updatedAt.nullable().meta({
    description: 'When you last changed the theme, or `null` for a local theme file.',
  }),
}).meta({
  id: 'LocalDeletedTheme',
  description: 'The custom theme as it was before deletion.',
});

export const LocalSettingsThemeDeletedSchema = responseUnion(
  z.discriminatedUnion('kind', [DeletedTheme, SettingsThemeUnusableSchema]),
  {
    id: 'LocalSettingsThemeDeleted',
    description:
      'The deleted theme. Check `kind` before reading the theme details or the reason it failed to load.',
  },
);

export type LocalSettingsThemeDeleted = z.infer<typeof LocalSettingsThemeDeletedSchema>;

export const LocalSettingsThemeDeletedReader = z.discriminatedUnion('kind', [
  z.object(DeletedTheme.shape),
  z.object(SettingsThemeUnusableSchema.shape),
]);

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
    stability: 'stable',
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
    stability: 'stable',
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
    description: `Returns the created theme (\`201\`) or \`409\` when the name or its ID is taken (\`NAME_TAKEN\`) or the signed-in account’s theme limit is reached (\`ACCOUNT_LIMIT\`).\n\n${WHERE_THEMES_ARE} ${LOCAL_WRITE_FAILED}\n\n${signedInWrite('the theme may already exist')}`,
    tags: ['Me'],
    successStatus: 201,
  },
  {
    permission: localEndpoint('signed_out', 'cloud_unreachable', 'outcome_unknown'),
    stability: 'stable',
    effect: 'create',
    earlierAnswer: themeFilledIn,
  },
)
  .errors({ ...causes('NAME_TAKEN', 'ACCOUNT_LIMIT', 'SETTINGS_UNREADABLE'), GATEWAY_TIMEOUT: {} })
  .input(SettingsThemeCreateInputSchema)
  .output(LocalSettingsThemeResourceSchema);

export const replaceLocalMySettingsTheme = procedure(
  {
    method: 'PUT',
    path: LOCAL_ME_SETTINGS_THEME_PATH,
    operationId: 'local_me_settings_themes_replace',
    summary: 'Replace a custom theme',
    description: `Replaces the theme’s color scheme. Pass the latest \`etag\` as \`ifMatch\`; a stale one returns \`412\` with the current \`etag\`. An unusable theme returns \`SETTINGS_UNREADABLE\`.\n\n${WHERE_THEMES_ARE} ${LOCAL_WRITE_FAILED}\n\n${signedInWrite('the change may have succeeded')}`,
    tags: ['Me'],
  },
  {
    permission: localEndpoint('signed_out', 'cloud_unreachable', 'outcome_unknown'),
    stability: 'stable',
    headers: [VERSION_IF_MATCH_HEADER],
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
  .input(LocalSettingsThemeReplaceSchema)
  .output(LocalSettingsThemeResourceSchema);

export const deleteLocalMySettingsTheme = procedure(
  {
    method: 'DELETE',
    inputStructure: 'detailed',
    path: LOCAL_ME_SETTINGS_THEME_PATH,
    operationId: 'local_me_settings_themes_delete',
    summary: 'Delete a custom theme',
    description: `Permanently deletes and returns the theme. Send its \`etag\` as \`ifMatch\`; stale tags return \`412\` with the current \`etag\`. Unusable local files return \`SETTINGS_UNREADABLE\`.\n\n${WHERE_THEMES_ARE} ${LOCAL_WRITE_FAILED}\n\n${signedInWrite('the theme may already be gone')}`,
    tags: ['Me'],
  },
  {
    permission: localEndpoint('signed_out', 'cloud_unreachable', 'outcome_unknown'),
    stability: 'stable',
    headers: [VERSION_IF_MATCH_HEADER],
    effect: 'delete',
    idempotent: false,
  },
)
  .errors({
    NOT_FOUND: {},
    PRECONDITION_FAILED: { data: SettingsThemeCurrentEtagSchema },
    ...causes('SETTINGS_UNREADABLE'),
    GATEWAY_TIMEOUT: {},
  })
  .meta(
    openapi.spec((operation) => ({
      ...operation,
      parameters: operation.parameters?.map((parameter) =>
        'name' in parameter && parameter.in === 'query' && parameter.name === 'ifMatch'
          ? { ...parameter, description: SettingsThemeIfMatchSchema.meta()?.description }
          : parameter,
      ),
    })),
  )
  .input(LocalSettingsThemeDeleteInputSchema)
  .output(LocalSettingsThemeDeletedSchema);
