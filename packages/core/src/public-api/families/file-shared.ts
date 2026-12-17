import * as z from 'zod';
import { AssetPathSchema } from '../../schemas/api/asset-read.ts';
import { UploadErrorDataSchema } from '../../schemas/api/uploads.ts';
import { AGENT_IDENTITY_HEADERS_DESCRIPTION } from '../agent-headers.ts';
import { InputValidationIssuesSchema } from '../input-validation-issues.ts';
import { idFormsDescription } from '../resource-id-descriptions.ts';
import { BrainApiIdSchema } from './shared.ts';

const AssetIdSchema = z.string({
  error: (issue) =>
    issue.input === undefined
      ? "Pass the asset's assetId: read_asset returns it for the asset's path."
      : undefined,
});

export const fileRef = {
  brainId: BrainApiIdSchema,
  path: AssetPathSchema.optional(),
};

export const assetRef = {
  brainId: BrainApiIdSchema,
  assetId: AssetIdSchema.meta({
    description: `Use \`id\` from \`brains_assets_lookup\` or an asset in \`brains_files_list\`, or \`assetId\` from MCP \`read_asset\`. ${idFormsDescription('asset')}`,
  }),
};

export const fileWriteAttribution = AGENT_IDENTITY_HEADERS_DESCRIPTION;

const UploadInvalidRequestDataSchema = UploadErrorDataSchema.pick({
  field: true,
  folderSyncStagingRefusal: true,
})
  .extend({
    contentControlAdmission: InputValidationIssuesSchema.shape.contentControlAdmission,
  })
  .meta({
    id: 'UploadInvalidRequest',
    description:
      'Malformed upload request. When available, `field` identifies the invalid field or header.',
  });
export const uploadInvalidRequestData = { data: UploadInvalidRequestDataSchema.optional() };
