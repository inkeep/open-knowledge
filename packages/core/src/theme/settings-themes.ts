import * as z from 'zod';
import { IncludeTotalCountSchema, ListTotalCountSchema } from '../public-api/list-count.ts';
import { type DefaultOrder, newestFirst } from '../public-api/list-order.ts';
import { responseEnum } from '../public-api/response-enum.ts';
import { closedResponseUnion } from '../public-api/response-union.ts';
import {
  CursorSchema,
  detailedInputHeaders,
  LimitSchema,
  NextCursorSchema,
} from '../public-api/schemas.ts';
import { timestampSchema } from '../public-api/timestamps.ts';
import { StrongEtagSchema } from '../schemas/api/etag.ts';
import {
  SavedThemeSchemeAnswerReader,
  SavedThemeSchemeAnswerSchema,
  SavedThemeSchemeRecordSchema,
  SavedThemeSchemeWriteSchema,
} from '../schemas/api/saved-themes.ts';
import {
  SAVED_THEME_ID_PATTERN,
  SAVED_THEME_ID_PREFIX,
  SAVED_THEME_STEM_MAX_LENGTH,
} from './theme-id.ts';

export const SETTINGS_THEME_SCHEMA_VERSION = 1 as const;
export const SETTINGS_THEMES_PER_ACCOUNT = 500;
const themeIdDescription = `Theme ID: \`${SAVED_THEME_ID_PREFIX}\` followed by 1 to ${SAVED_THEME_STEM_MAX_LENGTH} lowercase letters, digits or hyphens.`;
const schemaVersionDescription = `Version of the custom theme format. Always \`${SETTINGS_THEME_SCHEMA_VERSION}\`.`;
export const SettingsThemeIdSchema = z
  .string()
  .regex(SAVED_THEME_ID_PATTERN)
  .meta({ description: themeIdDescription });
export type SettingsThemeId = z.infer<typeof SettingsThemeIdSchema>;
export const SettingsThemeIfMatchSchema = StrongEtagSchema.meta({
  description: 'The theme’s latest `etag`, including the double quotes.',
});

export const SettingsThemeCurrentEtagSchema = z
  .object({
    etag: StrongEtagSchema.meta({ description: 'Current `etag` of the saved theme.' }),
  })
  .meta({
    id: 'SettingsThemeCurrentEtag',
    description:
      'The theme changed since you read it. Reread the theme and check that the change still applies before retrying with the current `etag`.',
  });

const LOCAL_THEME_CREATED_AT =
  'When you added the theme to your account. Local theme files have no timestamp, so this is `null` when signed out.';

export const LocalSettingsThemeResourceSchema = z
  .strictObject({
    schemaVersion: z
      .literal(SETTINGS_THEME_SCHEMA_VERSION)
      .meta({ description: schemaVersionDescription }),
    id: SettingsThemeIdSchema.meta({
      description: `${themeIdDescription} Derived from the name the theme was created with.`,
    }),
    etag: StrongEtagSchema.meta({
      description: 'Send this value as `ifMatch` to update or delete the theme.',
    }),
    scheme: SavedThemeSchemeAnswerSchema.meta({
      id: 'SavedThemeScheme',
      description:
        'Base16 color scheme with a name, author, variant and a `#RRGGBB` color for each palette entry.',
    }),
    createdAt: timestampSchema(LOCAL_THEME_CREATED_AT)
      .nullable()
      .meta({ description: LOCAL_THEME_CREATED_AT }),
  })
  .meta({
    id: 'LocalSettingsThemeResource',
    description:
      'A custom theme on this computer. The local themes folder does not track `updatedAt`.',
  });

export const LocalSettingsThemeRecordSchema = LocalSettingsThemeResourceSchema.extend({
  scheme: SavedThemeSchemeRecordSchema,
});

const CreatedAtFromEarlierHost = LocalSettingsThemeResourceSchema.shape.createdAt.default(null);

export const SavedThemeRecordReader = z.object({
  ...LocalSettingsThemeResourceSchema.shape,
  scheme: SavedThemeSchemeAnswerReader,
  createdAt: CreatedAtFromEarlierHost,
});

export const SettingsThemeSchema = LocalSettingsThemeResourceSchema.extend({
  kind: z.literal('theme').meta({ description: 'A theme that loaded and can be used.' }),
  createdAt: timestampSchema(
    'When you added the theme to your account. For themes imported at sign-in, this is the import time.',
  ),
  updatedAt: timestampSchema(
    'When you last replaced the color scheme. Equals `createdAt` until the first change.',
  ),
}).meta({
  id: 'SettingsTheme',
  description: 'A custom theme saved to your account.',
});

export const SettingsThemeRecordSchema = SettingsThemeSchema.extend({
  scheme: SavedThemeSchemeRecordSchema,
});

export const SettingsThemeUnusableReasonSchema = responseEnum(['invalid', 'unreadable'], {
  description:
    '`invalid` means the color scheme is invalid. `unreadable` means OpenKnowledge could not read the theme.',
});

const LOCAL_UNUSABLE_THEME_CREATED_AT =
  'When you added the theme to your account. Returns `null` if you are signed out or the timestamp is unavailable.';

export const LocalSettingsThemeUnusableSchema = z
  .strictObject({
    id: SettingsThemeIdSchema.meta({ description: 'ID of the stored theme that cannot be used.' }),
    reason: SettingsThemeUnusableReasonSchema,
    createdAt: timestampSchema(LOCAL_UNUSABLE_THEME_CREATED_AT)
      .nullable()
      .meta({ description: LOCAL_UNUSABLE_THEME_CREATED_AT }),
  })
  .meta({
    id: 'LocalSettingsThemeUnusable',
    description: 'A saved theme that failed to load and the reason it failed.',
  });

export const SettingsThemeUnusableSchema = LocalSettingsThemeUnusableSchema.extend({
  kind: z.literal('unusable').meta({ description: 'A saved theme that failed to load.' }),
  createdAt: SettingsThemeSchema.shape.createdAt,
}).meta({
  id: 'SettingsThemeUnusable',
  description: 'A saved theme that failed to load and the reason it failed.',
});

export const DeletedSettingsThemeSchema = closedResponseUnion(
  z.discriminatedUnion('kind', [SettingsThemeSchema, SettingsThemeUnusableSchema]),
  {
    id: 'DeletedSettingsTheme',
    description:
      'The deleted theme as `me_settings_themes_list` showed it: `kind: "theme"` from `items`, or `kind: "unusable"` with its `reason` if it failed to load.',
  },
);

export const SETTINGS_THEMES_DEFAULT_ORDER: DefaultOrder = newestFirst();

export const SETTINGS_THEMES_PAGING =
  '`items` lists available themes. `unusable` lists themes that failed to load. Pass `nextCursor` as `cursor` to get the next page.';

export const SettingsThemeListInputSchema = z.strictObject({
  cursor: CursorSchema,
  limit: LimitSchema,
  includeTotalCount: IncludeTotalCountSchema,
});

export const SettingsThemeListSchema = z
  .strictObject({
    items: z
      .array(SettingsThemeSchema)
      .meta({ description: 'Your usable custom themes on this page.' }),
    unusable: z.array(SettingsThemeUnusableSchema).meta({
      description: 'Themes that failed to load on this page and the reason for each failure.',
    }),
    nextCursor: NextCursorSchema,
    totalCount: ListTotalCountSchema,
  })
  .meta({
    id: 'SettingsThemeList',
    description: 'One page of custom themes, including any that failed to load.',
  });

const ThemeName = z.string().trim().min(1).max(200);

export const SettingsThemeCreateInputSchema = z
  .strictObject({
    schemaVersion: z
      .literal(SETTINGS_THEME_SCHEMA_VERSION)
      .meta({ description: schemaVersionDescription }),
    name: ThemeName.optional().meta({
      description:
        'Overrides `scheme.name` for the saved name and generated ID. Use 1 to 200 characters after trimming.',
    }),
    scheme: SavedThemeSchemeWriteSchema.meta({
      description:
        'Base16 color scheme for the new theme. Unless overridden by the top-level `name`, `scheme.name` must be 1 to 200 characters after trimming.',
    }),
  })
  .refine(({ name, scheme }) => name !== undefined || ThemeName.safeParse(scheme.name).success, {
    path: ['scheme', 'name'],
    error: 'Theme names must be 1 to 200 characters after trimming.',
  })
  .meta({
    id: 'SettingsThemeCreate',
    description:
      'A new custom theme. OpenKnowledge generates its ID from the saved name. An existing ID returns `409`.',
  });

export function resolveThemeCreate(input: z.infer<typeof SettingsThemeCreateInputSchema>) {
  return { ...input, name: input.name ?? input.scheme.name.trim() };
}

export const SettingsThemeCreateSchema =
  SettingsThemeCreateInputSchema.transform(resolveThemeCreate);

export const SettingsThemeUpdateSchema = z
  .strictObject({
    schemaVersion: z
      .literal(SETTINGS_THEME_SCHEMA_VERSION)
      .meta({ description: schemaVersionDescription }),
    scheme: SavedThemeSchemeWriteSchema.meta({
      description: 'Replaces the entire color scheme, including its `name`.',
    }),
  })
  .meta({
    id: 'SettingsThemeUpdate',
    description: 'A replacement color scheme for a custom theme.',
  });

export function settingsThemeInputs(themeId: typeof SettingsThemeIdSchema) {
  const get = z.strictObject({ themeId });
  const remove = get.extend({ ifMatch: SettingsThemeIfMatchSchema });
  return {
    get,
    update: SettingsThemeUpdateSchema.extend(remove.shape),
    remove,
    deleteInput: z.strictObject({
      params: get,
      query: remove.pick({ ifMatch: true }),
      headers: detailedInputHeaders,
      body: z.undefined().optional(),
    }),
  };
}

export type LocalSettingsThemeResource = z.infer<typeof LocalSettingsThemeResourceSchema>;
export type LocalSettingsThemeRecord = z.infer<typeof LocalSettingsThemeRecordSchema>;
export type LocalSettingsThemeUnusableAnswer = z.input<typeof LocalSettingsThemeUnusableSchema>;
export type SettingsTheme = z.infer<typeof SettingsThemeSchema>;
export type SettingsThemeRecord = z.infer<typeof SettingsThemeRecordSchema>;
export type DeletedSettingsTheme = z.input<typeof DeletedSettingsThemeSchema>;
export type SettingsThemeCreate = z.infer<typeof SettingsThemeCreateSchema>;
export type SettingsThemeUpdate = z.infer<typeof SettingsThemeUpdateSchema>;
