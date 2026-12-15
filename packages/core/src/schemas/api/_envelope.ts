import * as z from 'zod';
import { ERROR_NAMES, type ErrorName, PROBLEM_TYPE_PREFIX } from '../../public-api/errors/names.ts';
import { ResourceIdSchemas } from '../../resource-ids.ts';
import { URN_UUID_RE } from './_shared.ts';

export const RuntimeProfileWireSchema = z.enum(['store-backed']);
export type RuntimeProfileWire = z.infer<typeof RuntimeProfileWireSchema>;

export interface FileOpsCapabilities {
  readonly createPage: boolean;
  readonly createFolder: boolean;
  readonly rename: boolean;
  readonly delete: boolean;
  readonly duplicate: boolean;
  readonly upload: boolean;
  readonly assetRename?: boolean | undefined;
  readonly assetDelete?: boolean | undefined;
  readonly assetDuplicate?: boolean | undefined;
}

export type FileOpCapability = keyof FileOpsCapabilities;

export const ALL_FILE_OPS_CAPABILITIES = Object.freeze({
  createPage: true,
  createFolder: true,
  rename: true,
  delete: true,
  duplicate: true,
  upload: true,
  assetRename: true,
  assetDelete: true,
  assetDuplicate: true,
}) satisfies Record<FileOpCapability, boolean>;

export const FILE_OP_CAPABILITY_KEYS = Object.keys(
  ALL_FILE_OPS_CAPABILITIES,
) as readonly FileOpCapability[];

export {
  type LocalIdentity,
  LocalIdentitySchema,
  type PrincipalIdentity,
  PrincipalIdentitySchema,
  PrincipalResponseSchema,
  type PrincipalSuccess,
  PrincipalSuccessSchema,
  principalCreatedAtOf,
  StoredPrincipalIdentitySchema,
} from './principal.ts';

export const ApiConfigSuccessSchema = z
  .object({
    collabUrl: z.string().nullable(),
    previewUrl: z.string().nullable(),
    port: z.number(),
    singleFile: z.boolean().default(false),
    runtimeProfile: RuntimeProfileWireSchema.optional(),
    searchProvider: z.enum(['orama', 'sqlite-fts5']).optional(),
    commentsProvider: z.literal('sqlite-comments-v1').optional(),
    projectId: ResourceIdSchemas.brain.optional(),
  })
  .loose();
export type ApiConfigSuccess = z.infer<typeof ApiConfigSuccessSchema>;

export const AccountLinksSchema = z.object({
  workspaceId: z.string().min(1),
  signOutUrl: z.literal('/auth/sign-out'),
  loginUrl: z.literal('/login'),
});
export type AccountLinks = z.infer<typeof AccountLinksSchema>;

export function cloudAccountLinks(workspaceId: string): AccountLinks {
  return { workspaceId, signOutUrl: '/auth/sign-out', loginUrl: '/login' };
}

export { PROBLEM_TYPE_PREFIX };

export type ProblemType = `${typeof PROBLEM_TYPE_PREFIX}${ErrorName}`;

export function problemType(name: ErrorName): ProblemType {
  return `${PROBLEM_TYPE_PREFIX}${name}`;
}

export const ProblemTypeSchema = z.enum(
  (Object.keys(ERROR_NAMES) as ErrorName[]).map(problemType) as [ProblemType, ...ProblemType[]],
);

export function assertNeverProblemType(value: never): never {
  throw new Error(`Unexpected ProblemType variant: ${JSON.stringify(value)}`);
}

/**
 * UPSTREAM(RFC 9457): this schema is the repo's single statement of the
 * problem+json contract every API error body conforms to — `type` a
 * `urn:openknowledge:error:<kebab>` URN, `title` required and non-empty (stricter than
 * the spec, which allows omission), `status` equal to the HTTP status,
 * `instance` a `urn:uuid:` per emit (§3.1.5 wants a URI reference, which is
 * why the regex is narrower than a bare UUID) and mirrored into the log line,
 * `detail` optional free text, and `.loose()` so §3.2 extension members
 * survive. Producers and consumers derive from here.
 */
export const ProblemDetailsSchema = z
  .object({
    type: z.templateLiteral([PROBLEM_TYPE_PREFIX, z.string()]),
    title: z.string().min(1),
    status: z.number().int().min(400).max(599),
    instance: z.string().regex(URN_UUID_RE, 'instance must be urn:uuid:<uuid>').optional(),
    detail: z.string().optional(),
  })
  .loose();
export type ProblemDetails = z.infer<typeof ProblemDetailsSchema>;

export const DescribedProblemDetailsSchema = ProblemDetailsSchema.extend({
  title: ProblemDetailsSchema.shape.title.meta({
    description: 'Human-readable summary of the error.',
  }),
  status: ProblemDetailsSchema.shape.status.meta({
    description: 'HTTP status code of the response.',
  }),
  instance: ProblemDetailsSchema.shape.instance.meta({
    description: 'Unique `urn:uuid:` identifier of this error response.',
  }),
  detail: ProblemDetailsSchema.shape.detail.meta({
    description: 'Further explanation of the error, when available.',
  }),
});

export const UploadAssetSuccessSchema = z
  .object({
    src: z.string().min(1),
    path: z.string().min(1).optional(),
    deduped: z.boolean().optional(),
    assetId: z.string().min(1).optional(),
  })
  .loose();
export type UploadAssetSuccess = z.infer<typeof UploadAssetSuccessSchema>;
