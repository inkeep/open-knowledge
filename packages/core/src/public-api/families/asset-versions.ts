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

const linkRefusal = 'A link that cannot be made returns `503`.';

const fileRefusals =
  'An incomplete upload returns `409` (`ASSET_NOT_READY`), a missing asset `404` with `data.resource` `asset`.';

export const listAssetVersions = procedure(
  {
    method: 'GET',
    inputStructure: 'detailed',
    path: assetVersionsBase,
    operationId: 'brains_assets_versions_list',
    summary: 'List asset versions',
    description: `Lists an asset’s versions: an upload, replace or restore that changes the bytes adds one, and renames keep history. With \`includeDownloadLink\`, each gets a link anyone can use until \`expiresAt\`, at most 15 minutes. ${linkRefusal} ${fileRefusals}`,
  },
  {
    credentials: 'api-client',
    defaultOrder: {
      kind: 'natural',
      name: 'newest_version',
      reason: 'the most recently recorded version first',
    },
    permission: cloudBrainReadPermission,
    stability: 'beta',
    effect: 'read',
    pagination: PAGE_PAGINATION,
  },
)
  .errors({
    ...BRAIN_ACCESS_CAUSES,
    ...causes('ASSET_NOT_READY'),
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
          description: '`true` adds `link` and `expiresAt` to each item. Default `false`.',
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
    description: `Returns metadata for one version, even if its bytes are no longer available for download. Unknown versions return \`404\` with \`data.resource\` set to \`version\`.\n\nSet \`includeDownloadLink\` to get a link anyone can use until \`expiresAt\`, up to 15 minutes. ${linkRefusal} ${fileRefusals}`,
  },
  {
    credentials: 'api-client',
    permission: cloudBrainReadPermission,
    stability: 'beta',
    effect: 'read',
  },
)
  .errors({
    ...BRAIN_ACCESS_CAUSES,
    ...causes('ASSET_NOT_READY'),
    NOT_FOUND: { data: MissingAssetVersionSchema.optional() },
  })
  .input(
    z.strictObject({
      params: z.strictObject({ ...assetRef, version: AssetVersionIdSchema }),
      query: z
        .strictObject({
          includeDownloadLink: booleanQuery.optional().meta({
            description: '`true` adds `link` and `expiresAt`. Default `false`.',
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
    description: `Restores an earlier version, keeping history, and returns the asset with the new \`version\`, or \`null\` if the bytes match. Send the current \`etag\` as \`ifMatch\`: a malformed one returns \`400\`, a stale one \`412\` with the current \`etag\`. An unknown version returns \`404\` with \`data.resource\` \`version\`, and \`410\` means its bytes are gone. Retry a \`503\` unless \`committed\` is \`true\`: it applied, so read the asset. ${fileRefusals}`,
  },
  {
    credentials: 'api-client',
    permission: cloudProjectEditPermission,
    stability: 'beta',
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
            'Send the `etag` exactly as read from the current version in the list or from `read_asset` without `version` (`brains_assets_get` or `brains_assets_lookup` over HTTP). The field requires one strong ETag, including its double quotes.',
        }),
      }),
    }),
  )
  .output(AssetVersionRestoreSchema);
