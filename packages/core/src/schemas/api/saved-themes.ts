import * as z from 'zod';
import { responseEnum } from '../../public-api/response-enum.ts';
import {
  BASE16_VARIANTS,
  Base16PaletteSchema,
  Base16VariantSchema,
  Base16MetadataStringSchema as NonBlankMetadataStringSchema,
} from '../../theme/base16-schemas.ts';

const VARIANT_DESCRIPTION = 'Theme appearance. Use `dark` or `light`.';

export const SavedThemeSchemeSchema = z
  .object({
    name: NonBlankMetadataStringSchema.meta({ description: 'Display name of the theme.' }),
    author: NonBlankMetadataStringSchema.optional().meta({
      description: 'Theme author, if provided.',
    }),
    variant: Base16VariantSchema.meta({ description: VARIANT_DESCRIPTION }),
    palette: Base16PaletteSchema.meta({
      id: 'SavedThemePalette',
      description: 'The 16 Base16 colors, `base00` to `base0F`, each as `#RRGGBB`.',
    }),
  })
  .loose();
export type SavedThemeScheme = z.infer<typeof SavedThemeSchemeSchema>;

export const SavedThemeSchemeWriteSchema = SavedThemeSchemeSchema.extend({
  author: NonBlankMetadataStringSchema.nullable()
    .optional()
    .meta({ description: 'Theme author. `null` or left out means the theme names none.' }),
}).transform((scheme): SavedThemeScheme => savedThemeSchemeToSave(scheme));

export function savedThemeSchemeAnswer(scheme: SavedThemeScheme) {
  return { ...scheme, author: scheme.author ?? null };
}

type WithAuthor<S, Author> = { [K in keyof S]: K extends 'author' ? Author : S[K] };

export function savedThemeSchemeToSave<S extends { readonly author?: string | null | undefined }>(
  scheme: S,
): WithAuthor<S, string | undefined> {
  const { author, ...rest } = scheme;
  return (author == null ? rest : { ...rest, author }) as WithAuthor<S, string | undefined>;
}

export const SavedThemeSchemeRecordSchema =
  SavedThemeSchemeSchema.transform(savedThemeSchemeAnswer);

export const SavedThemeSchemeAnswerSchema = SavedThemeSchemeSchema.extend({
  author: NonBlankMetadataStringSchema.nullable().meta({
    description: 'Theme author, or `null` when the theme names none.',
  }),
  variant: responseEnum(BASE16_VARIANTS, {
    description:
      'Theme appearance, usually `dark` or `light`. For unknown values, use `dark` if `base00` has lower relative luminance than `base05`. Otherwise, use `light`. Writes accept only `dark` or `light`.',
  }),
});

export const SavedThemeSchemeAnswerReader = SavedThemeSchemeAnswerSchema.extend({
  author: SavedThemeSchemeAnswerSchema.shape.author.default(null),
});

export const SavedThemeListEntrySchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    id: z.string().min(1),
    filename: z.string().min(1),
    scheme: SavedThemeSchemeSchema,
  }),
  z.object({
    ok: z.literal(false),
    filename: z.string().min(1),
    id: z.string().min(1).optional(),
    code: z.string().min(1),
    conflictingFilenames: z.array(z.string().min(1)).min(2).optional(),
  }),
]);
export type SavedThemeListEntry = z.infer<typeof SavedThemeListEntrySchema>;
