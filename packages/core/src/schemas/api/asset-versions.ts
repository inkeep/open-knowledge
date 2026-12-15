import * as z from 'zod';
import { ListTotalCountSchema } from '../../public-api/list-count.ts';
import { responseEnum } from '../../public-api/response-enum.ts';
import { ActorSchema, UserSchema } from '../../public-api/schemas.ts';
import { timestampSchema } from '../../public-api/timestamps.ts';
import { warningsField } from '../../public-api/warnings.ts';
import { AssetIdSchema, parentBrainId } from './file-item-fields.ts';
import { UploadedAssetSchema } from './uploads.ts';

const ASSET_VERSION_SOURCES = [
  'upload',
  'agent',
  'synced_folder',
  'editor_save',
  'restored',
  'existing',
] as const;
export type AssetVersionSource = (typeof ASSET_VERSION_SOURCES)[number];

export const AssetVersionIdSchema = z.string().meta({
  description: 'Version ID from the asset’s version history. Send it unchanged.',
});

export const AssetVersionSchema = z
  .object({
    version: AssetVersionIdSchema.meta({
      description: 'Version ID to use in the URL when reading or restoring this version.',
    }),
    brainId: parentBrainId('asset'),
    assetId: AssetIdSchema,
    name: z.string().min(1).meta({
      description: 'Original filename for this version. Used for downloads.',
    }),
    etag: z.string().min(1).meta({
      description:
        'Content tag for this version. Matches `etag` in `brains_assets_get` while current. Versions with identical content share the same tag.',
    }),
    size: z.number().int().nonnegative().meta({ description: 'Size of this version in bytes.' }),
    contentType: z
      .string()
      .min(1)
      .meta({ description: 'Media type of this version, such as `image/png`.' }),
    assetClass: z.string().min(1).meta({
      description:
        'File type detected from the contents, as in `assetClass`. Known types use their extension, such as `png` or `pdf`. Other values include `text` for UTF-8, `generic` for other files and `skillfile` for skill companions. New values may appear.',
    }),
    source: responseEnum(ASSET_VERSION_SOURCES, {
      description:
        'How this version was created. `editor_save` means a member saved it in OpenKnowledge. `existing` marks the asset version present when tracking began. Treat unknown values as asset changes.',
    }),
    createdBy: UserSchema.nullable().meta({
      description:
        'Person credited with this version, or `null` if none was recorded. The `image` field is always `null`. Missing names and emails appear as empty strings.',
    }),
    actor: ActorSchema.nullable().meta({
      description:
        'Returns `null` for a direct edit by a person, or when the version recorded no writer.',
    }),
    createdAt: timestampSchema('When this version was recorded.'),
    current: z.boolean().meta({
      description: '`true` only for the latest version.',
    }),
    restoredFrom: AssetVersionIdSchema.nullable().meta({
      description: 'ID of the restored version, or `null` for other changes.',
    }),
    link: z.url().optional().meta({
      description:
        'Temporary download URL for this version. Only included if you request `includeDownloadLink`. Anyone with the link can download the asset until `expiresAt`.',
    }),
    expiresAt: z.iso.datetime().optional().meta({
      description:
        'When the link expires, up to 15 minutes after the request. Included with `link`.',
    }),
  })
  .loose()
  .meta({
    id: 'AssetVersion',
    description: 'Asset version returned by both list and detail requests.',
  });
export type AssetVersion = z.infer<typeof AssetVersionSchema>;
export type AssetVersionHandlerOutput = z.input<typeof AssetVersionSchema>;

export const AssetVersionPageSchema = z
  .object({
    items: z.array(AssetVersionSchema).meta({ description: 'Versions, newest first.' }),
    nextCursor: z.string().nullable().meta({
      description:
        'Cursor for the next page, or `null` on the last page. Later pages exclude versions created after the first request.',
    }),
    totalCount: ListTotalCountSchema,
  })
  .loose()
  .meta({ id: 'AssetVersionPage', description: 'A page of versions for this asset.' });
export type AssetVersionPage = z.infer<typeof AssetVersionPageSchema>;
export type AssetVersionPageHandlerOutput = z.input<typeof AssetVersionPageSchema>;

export const AssetVersionRestoreSchema = z
  .object({
    asset: UploadedAssetSchema.meta({
      description:
        'The asset after the restore, as `brains_assets_get` answers it without `includeDownloadLink`.',
    }),
    version: AssetVersionIdSchema.nullable().meta({
      description:
        'ID of the new current version. Returns `null` if the current asset already matched the selected version.',
    }),
    etag: z.string().min(1).meta({
      description: 'Current `etag`. Use it as `ifMatch` for the next restore or replacement.',
    }),
    warnings: warningsField,
  })
  .loose()
  .meta({
    id: 'AssetVersionRestore',
    description: 'The asset after restoring one of its versions, and the new version ID.',
  });
export type AssetVersionRestore = z.infer<typeof AssetVersionRestoreSchema>;
