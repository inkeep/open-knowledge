import * as z from 'zod';
import {
  AssetVersionIdSchema,
  AssetVersionPageSchema,
  AssetVersionRestoreSchema,
  AssetVersionSchema,
} from '../../schemas/api/asset-versions.ts';
import { StrongEtagSchema } from '../../schemas/api/etag.ts';
import { AGENT_IDENTITY_HEADERS } from '../agent-headers.ts';
import { procedure } from '../define.ts';
import { BRAIN_ACCESS_CAUSES } from '../errors/causes/brain-access.ts';
import { causes } from '../errors/causes/index.ts';
import { IncludeTotalCountSchema } from '../list-count.ts';
import { VERSION_IF_MATCH_HEADER } from '../request-headers.ts';
import { responseEnum } from '../response-enum.ts';
import {
  booleanQuery,
  CursorSchema,
  detailedInputHeaders,
  LimitSchema,
  PAGE_PAGINATION,
} from '../schemas.ts';
import { assetRef } from './file-shared.ts';
import { cloudBrainReadPermission, cloudProjectEditPermission } from './shared.ts';

const MissingAssetSchema = z
  .object({
    resource: responseEnum(['asset', 'brain'], {
      description: 'Identifies the missing asset or brain.',
    }),
  })
  .meta({ id: 'AssetVersionsResource', description: 'Which resource was not found.' });

const MissingAssetVersionSchema = z
  .object({
    resource: responseEnum(['asset', 'version', 'brain'], {
      description:
        '`version` when the asset has no version with that ID, `asset` when the asset is missing, and `brain` when the brain is missing or you can’t access it.',
    }),
  })
  .meta({ id: 'AssetVersionResource', description: 'Which resource was not found.' });

const AssetEtagMismatchSchema = z
  .object({
    etag: StrongEtagSchema.meta({
      description: 'Current `ETag` of the asset. Read the asset again before restoring.',
    }),
  })
  .meta({
    id: 'AssetCurrentEtag',
    description: 'The asset changed since the version the request named.',
  });

const assetVersionsBase = '/v1/brains/{brainId}/assets/{assetId}/versions';

export const listAssetVersions = procedure(
  {
    method: 'GET',
    inputStructure: 'detailed',
    path: assetVersionsBase,
    operationId: 'brains_assets_versions_list',
    summary: 'List asset versions',
    description:
      'Lists an asset’s recorded versions (uploads, replacements, and restores that change bytes add a version; renames preserve history). Pass `includeDownloadLink=true` for temporary download URLs (up to 15 minutes).',
  },
  {
    credentials: 'api-client',
    defaultOrder: {
      kind: 'natural',
      name: 'newest_version',
      reason: 'the most recently recorded version first',
    },
    permission: cloudBrainReadPermission,
    brainAccess: 'from-permission',
    stability: 'stable',
    effect: 'read',
    pagination: PAGE_PAGINATION,
  },
)
  .errors({
    ...causes('ASSET_NOT_READY', 'ASSET_LINK_UNAVAILABLE'),
    NOT_FOUND: { data: MissingAssetSchema.optional() },
  })
  .input(
    z.strictObject({
      params: z.strictObject(assetRef),
      query: z.strictObject({
        cursor: CursorSchema,
        limit: LimitSchema,
        includeTotalCount: IncludeTotalCountSchema,
        includeDownloadLink: booleanQuery.optional().meta({
          description:
            'Include a temporary `link` and `expiresAt` on each version. Defaults to `false`. If link creation fails with `503`, omit this flag to read metadata.',
        }),
      }),
      headers: detailedInputHeaders,
      body: z.undefined().optional(),
    }),
  )
  .output(AssetVersionPageSchema);

export const getAssetVersion = procedure(
  {
    method: 'GET',
    inputStructure: 'detailed',
    path: `${assetVersionsBase}/{version}`,
    operationId: 'brains_assets_versions_get',
    summary: 'Get an asset version',
    description:
      'Returns metadata for one asset version, even if its bytes are no longer downloadable. Pass `includeDownloadLink=true` for a temporary download URL (up to 15 minutes).',
  },
  {
    credentials: 'api-client',
    permission: cloudBrainReadPermission,
    brainAccess: 'from-permission',
    stability: 'stable',
    effect: 'read',
  },
)
  .errors({
    ...causes('ASSET_NOT_READY', 'ASSET_LINK_UNAVAILABLE'),
    NOT_FOUND: { data: MissingAssetVersionSchema.optional() },
  })
  .input(
    z.strictObject({
      params: z.strictObject({ ...assetRef, version: AssetVersionIdSchema }),
      query: z
        .strictObject({
          includeDownloadLink: booleanQuery.optional().meta({
            description:
              'Include a temporary `link` and `expiresAt` for this version. Defaults to `false`. If link creation fails with `503`, omit this flag to read metadata.',
          }),
        })
        .optional(),
      headers: detailedInputHeaders,
      body: z.undefined().optional(),
    }),
  )
  .output(AssetVersionSchema);

export const restoreAssetVersion = procedure(
  {
    method: 'POST',
    inputStructure: 'detailed',
    path: `${assetVersionsBase}/{version}/restore`,
    operationId: 'brains_assets_versions_restore',
    summary: 'Restore an asset version',
    description:
      'Restores an asset version and keeps its history. Send the current `etag` as `ifMatch`. Returns the asset and a new `version`, which is `null` if the bytes match. For `503` with `committed: true`, read the asset and do not repeat the restore.',
  },
  {
    credentials: 'api-client',
    permission: cloudProjectEditPermission,
    stability: 'stable',
    ifMatch: 'handler',
    effect: 'action',
    idempotent: true,
    headers: [...AGENT_IDENTITY_HEADERS, VERSION_IF_MATCH_HEADER],
  },
)
  .errors({
    ...BRAIN_ACCESS_CAUSES,
    ...causes('ASSET_NOT_READY', 'VERSION_UNREADABLE'),
    NOT_FOUND: { data: MissingAssetVersionSchema.optional() },
    PRECONDITION_FAILED: { data: AssetEtagMismatchSchema },
  })
  .input(
    z.strictObject({
      params: z.strictObject({ ...assetRef, version: AssetVersionIdSchema }),
      query: z.strictObject({}).optional(),
      headers: detailedInputHeaders,
      body: z.strictObject({
        ifMatch: StrongEtagSchema.meta({
          description:
            'Current strong `etag`, including quotes. Use `brains_assets_get`, `brains_assets_lookup`, the current entry in `brains_assets_versions_list` or MCP `read_asset` without `version`.',
        }),
      }),
    }),
  )
  .output(AssetVersionRestoreSchema);
