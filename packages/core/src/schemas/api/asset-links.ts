import * as z from 'zod';
import {
  ASSET_LINK_REMOVE_PATH_CEILING,
  ASSET_RENAME_REFERENCE_CEILING,
} from '../../constants/asset-links.ts';
import { responseEnum } from '../../public-api/response-enum.ts';

export const RenameRewrittenDocSchema = z
  .object({
    path: z.string().min(1).meta({
      description: 'Full path of the document that changed, including the file extension.',
    }),
    rewrites: z
      .number()
      .int()
      .nonnegative()
      .meta({ description: 'How many links, embeds and cover images changed in this document.' }),
  })
  .loose();

export type RenameRewrittenDoc = z.infer<typeof RenameRewrittenDocSchema>;

const AssetLinkDocumentPathsSchema = z
  .array(z.string().min(1))
  .min(1)
  .max(ASSET_RENAME_REFERENCE_CEILING)
  .meta({
    description:
      'Documents to update, each by its full path relative to the brain root, such as `notes/plan.md`. The response preserves each path as sent. Invalid or reserved paths return `not_found`.',
  });

export const RewriteAssetLinksRequestSchema = z.strictObject({
  fromPath: z.string().min(1).meta({
    description:
      'Current asset path relative to the brain root. Exclude leading slashes, backslashes, empty segments, `.`, `..`, reserved names and trailing spaces.',
  }),
  toPath: z.string().min(1).meta({
    description:
      'New asset path. Follow the rules for `fromPath` and exclude newlines, square brackets and vertical bars. The path must differ from `fromPath`. Invalid paths return `400`.',
  }),
  documentPaths: AssetLinkDocumentPathsSchema,
});
export type RewriteAssetLinksRequest = z.infer<typeof RewriteAssetLinksRequestSchema>;

export const REWRITE_ASSET_LINKS_SKIP_REASONS = [
  'not_found',
  'not_linked',
  'already_linked',
] as const;
export const RewriteAssetLinksSkipReasonSchema = responseEnum(REWRITE_ASSET_LINKS_SKIP_REASONS, {
  description:
    'Reason the document was skipped. `not_found` means the document is missing. `already_linked` means it links only to `toPath`. `not_linked` means neither path appears in its links.',
});
export type RewriteAssetLinksSkipReason = (typeof REWRITE_ASSET_LINKS_SKIP_REASONS)[number];

export const RewriteAssetLinksSkippedDocSchema = z
  .object({
    path: z.string().min(1).meta({ description: 'Document path supplied in the request.' }),
    reason: RewriteAssetLinksSkipReasonSchema,
  })
  .loose();
export type RewriteAssetLinksSkippedDoc = z.infer<typeof RewriteAssetLinksSkippedDocSchema>;

const AssetLinkChangedDocsSchema = z.array(RenameRewrittenDocSchema).meta({
  id: 'AssetLinkChangedDocs',
  description: 'Updated documents with counts of changed links, embeds and cover images.',
});

export const RewriteAssetLinksSuccessSchema = z
  .object({
    rewrittenDocs: AssetLinkChangedDocsSchema,
    skippedDocs: z
      .array(RewriteAssetLinksSkippedDocSchema)
      .meta({ description: 'Documents left unchanged, each with the reason.' }),
  })
  .loose()
  .meta({
    id: 'AssetLinkRewrite',
    description: 'Documents updated or skipped during link replacement.',
  });
export type RewriteAssetLinksSuccess = z.infer<typeof RewriteAssetLinksSuccessSchema>;

export const RemoveAssetLinksRequestSchema = z.strictObject({
  paths: z.array(z.string().min(1)).min(1).max(ASSET_LINK_REMOVE_PATH_CEILING).meta({
    description:
      'Asset paths to unlink, relative to the brain root. Leading slashes, backslashes, empty segments, `.`, `..`, reserved names and trailing spaces return `400`.',
  }),
  documentPaths: AssetLinkDocumentPathsSchema,
});
export type RemoveAssetLinksRequest = z.infer<typeof RemoveAssetLinksRequestSchema>;

export const RemoveAssetLinksSkipReasonSchema = responseEnum(['not_found', 'not_linked'], {
  description:
    'Reason the document was skipped. `not_found` means the document is missing. `not_linked` means there are no references to remove. Plain wiki links stay intact.',
});

export const RemoveAssetLinksSkippedDocSchema = z
  .object({
    path: z.string().min(1).meta({ description: 'Document path supplied in the request.' }),
    reason: RemoveAssetLinksSkipReasonSchema,
  })
  .loose();
export type RemoveAssetLinksSkippedDoc = z.infer<typeof RemoveAssetLinksSkippedDocSchema>;

export const RemoveAssetLinksSuccessSchema = z
  .object({
    removedDocs: AssetLinkChangedDocsSchema,
    skippedDocs: z
      .array(RemoveAssetLinksSkippedDocSchema)
      .meta({ description: 'Documents left unchanged, each with the reason.' }),
  })
  .loose()
  .meta({
    id: 'AssetLinkRemoval',
    description: 'Documents updated or skipped during link removal.',
  });
export type RemoveAssetLinksSuccess = z.infer<typeof RemoveAssetLinksSuccessSchema>;
