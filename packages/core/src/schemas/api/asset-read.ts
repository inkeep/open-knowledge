import * as z from 'zod';
import { readingOwnIdFrom } from '../../public-api/own-id.ts';
import { idFormsDescription } from '../../public-api/resource-id-descriptions.ts';
import { ResourceIdSchemas } from '../../resource-ids.ts';

export const AssetPathSchema = z
  .string()
  .min(1)
  .max(4096)
  .refine(
    (path) =>
      !path.includes('\\') &&
      !path.includes('\0') &&
      path.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..'),
    { error: 'Expected a brain-relative file path without leading or trailing slashes.' },
  )
  .meta({ description: 'Brain-relative path of the asset, such as `docs/img/diagram.png`.' });

export const AssetReadSchema = z
  .object({
    id: ResourceIdSchemas.asset.meta({
      description: `ID of the asset. ${idFormsDescription('asset')}`,
    }),
    path: z.string().min(1).meta({ description: 'Brain-relative path of the asset.' }),
    contentType: z
      .string()
      .min(1)
      .meta({ description: 'Media type of the stored bytes, such as `image/png`.' }),
    size: z.number().int().nonnegative().meta({ description: 'Size of the asset in bytes.' }),
    etag: z.string().min(1).meta({
      description: '`ETag` of the current file. Changes when the file is replaced.',
    }),
    link: z.url().meta({
      description:
        'Anyone with this link can download the file without signing in until `expiresAt`.',
    }),
    expiresAt: z.iso.datetime().meta({
      description: 'When the link expires, up to 15 minutes after the request.',
    }),
  })
  .loose();
export type AssetRead = z.infer<typeof AssetReadSchema>;

export const AssetReadAnswerSchema = readingOwnIdFrom('assetId', AssetReadSchema);
