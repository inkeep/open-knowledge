import * as z from 'zod';
import type { OkBrainCapabilities } from '../../desktop-bridge.ts';
import { ERROR_NAMES, type ErrorName, PROBLEM_TYPE_PREFIX } from '../../public-api/errors/names.ts';
import { ResourceIdSchemas } from '../../resource-ids.ts';
import { FolderSyncSchema } from '../folder-sync.ts';
import { URN_UUID_RE } from './_shared.ts';

export const ServerInfoBootSchema = z.object({
  startedAt: z.string().min(1),
  httpListenMs: z.number().nonnegative().optional(),
  seedWalkMs: z.number().nonnegative().optional(),
  indexesMs: z.number().nonnegative().optional(),
  readyMs: z.number().nonnegative().optional(),
  fileCount: z.number().nonnegative().optional(),
});
export type ServerInfoBoot = z.infer<typeof ServerInfoBootSchema>;

export const RuntimeProfileWireSchema = z.enum(['store-backed']);
export type RuntimeProfileWire = z.infer<typeof RuntimeProfileWireSchema>;

export const HistoryCapabilityWireSchema = z.enum(['shadow-history', 'checkpoint-history']);
export type HistoryCapabilityWire = z.infer<typeof HistoryCapabilityWireSchema>;

const FILE_OPS_CAPABILITY_SHAPE = {
  createPage: z.boolean(),
  createFolder: z.boolean(),
  rename: z.boolean(),
  delete: z.boolean(),
  duplicate: z.boolean(),
  upload: z.boolean(),
  assetRename: z.boolean().optional(),
  assetDelete: z.boolean().optional(),
  assetDuplicate: z.boolean().optional(),
} as const;

export const FileOpsCapabilitiesSchema = z.object(FILE_OPS_CAPABILITY_SHAPE).loose();
export type FileOpsCapabilities = z.infer<typeof FileOpsCapabilitiesSchema>;

export type FileOpCapability = keyof typeof FILE_OPS_CAPABILITY_SHAPE;

export type FileOpsCapabilitiesRecord = Record<FileOpCapability, boolean>;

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
}) satisfies FileOpsCapabilitiesRecord;

export const FILE_OP_CAPABILITY_KEYS = Object.keys(
  ALL_FILE_OPS_CAPABILITIES,
) as readonly FileOpCapability[];

const BRAIN_CAPABILITY_SHAPE = {
  localFs: z.boolean(),
  localGit: z.boolean(),
} as const satisfies Record<keyof OkBrainCapabilities, z.ZodBoolean>;

export const ServerInfoBrainCapabilitiesSchema = z.object(
  BRAIN_CAPABILITY_SHAPE,
) satisfies z.ZodType<OkBrainCapabilities>;
export type ServerInfoBrainCapabilities = z.infer<typeof ServerInfoBrainCapabilitiesSchema>;

export const ServerInfoSearchCapabilitySchema = z.object({
  query: z.boolean().meta({
    description: 'True when the server answers brain search queries.',
  }),
});
export type ServerInfoSearchCapability = z.infer<typeof ServerInfoSearchCapabilitySchema>;

export const ServerInfoSuccessSchema = z
  .object({
    serverInstanceId: z.string().min(1),
    currentBranch: z.string().min(1).optional(),
    folderSync: FolderSyncSchema.optional().catch(undefined).meta({
      description:
        "Sent only by the store-backed local folder host: whether folder sync follows the folder or is paused by Git, with each repository's locked and checked-out branch.",
    }),
    currentDiskAckSVs: z.record(z.string().min(1), z.string().min(1)).optional(),
    boot: ServerInfoBootSchema.optional(),
    runtimeProfile: RuntimeProfileWireSchema.optional(),
    historyCapability: HistoryCapabilityWireSchema.optional(),
    storeOwnsDocIdentity: z.boolean().optional(),
    fileOps: FileOpsCapabilitiesSchema.optional(),
    documentCreation: z
      .object({
        initialContent: z.boolean().meta({
          description:
            'Whether this server supports atomic creation with initial Markdown content.',
        }),
        editorOpenByteLimit: z.number().int().positive().nullable().meta({
          description:
            'Maximum UTF-8 source bytes for opening a document in the editor; null means no per-document open limit. Live shared capacity is evaluated separately.',
        }),
      })
      .loose()
      .optional()
      .meta({
        description:
          'Document creation and editor-open policy. Omission means the server does not advertise atomic content creation.',
      }),
    brainCapabilities: ServerInfoBrainCapabilitiesSchema.optional(),
    linkGraph: z.boolean().optional(),
    agentThreads: z.boolean().optional().meta({
      description:
        'True when the server runs in-app agents: it answers the /collab/thread socket and the agent catalog, model and installed-agent reads. False when it does not.',
    }),
    search: ServerInfoSearchCapabilitySchema.optional(),
    contentTrash: z.object({ retentionDays: z.number().int().positive() }).loose().optional().meta({
      description:
        'Sent only by the store-backed local folder host: how many days its trash keeps a deleted item. Cloud omits it.',
    }),
    deleteUndo: z.boolean().optional().meta({
      description:
        'True when every delete answers a `trashEntryId` that `brains_trash_restore` accepts, so the app can undo it. Cloud and the store-backed local folder host send true; the local folder host also sends `contentTrash`.',
    }),
    collabClients: z.number().int().nonnegative().optional(),
    protocolVersion: z.number().int().nonnegative().optional(),
    runtimeVersion: z.string().optional(),
    skillsRevision: z.string().min(1).optional(),
    legacyConflictRecords: z.boolean().optional().meta({
      description:
        'Sent only by the store-backed local folder host: true when `.openknowledge/local/conflicts.json` or `stale-external-writes.json` holds a conflict saved by an earlier version of OpenKnowledge, or exists but cannot be read or recognised; false when neither holds one. The Node server and Cloud omit it.',
    }),
    rebuildBackup: z.string().min(1).optional().meta({
      description:
        "Sent only by the store-backed local folder host, on every open while the backup's database still exists, once an open has rebuilt the brain's current database from its folder: the path of the directory that holds the backup made before that rebuild. Absent otherwise; the Node server and Cloud omit it.",
    }),
    setAsideBrainDatabase: z.string().min(1).optional().meta({
      description:
        "Sent only by the store-backed local folder host, on every open while the file still exists, once an open has found the folder pointing at a brain an older version of OpenKnowledge created after the folder was converged: the path of that brain's database, which the host set aside, untouched, when it restored the folder's converged brain. Absent otherwise; the Node server and Cloud omit it.",
    }),
    earlierBrainDatabases: z.array(z.string().min(1)).min(1).optional().meta({
      description:
        'Sent only by the store-backed local folder host, on every open while one of the files still exists: the paths of the earlier databases for this folder that still exist, each holding an earlier brain for this folder. A database enters the list once an open has imported the folder or adopted a brain its state manifest did not record while that database, in the state root of the host, was bound to the same folder, or once a later restore has set another database aside in place of it while `setAsideBrainDatabase` named it. Absent otherwise; the Node server and Cloud omit it.',
    }),
    setAsideProjectDatabase: z.string().min(1).optional().meta({
      description:
        'The same path as `setAsideBrainDatabase`; read `setAsideBrainDatabase` instead.',
      deprecated: true,
    }),
    earlierProjectDatabases: z.array(z.string().min(1)).min(1).optional().meta({
      description:
        'The same paths as `earlierBrainDatabases`; read `earlierBrainDatabases` instead.',
      deprecated: true,
    }),
    uploadLimits: z
      .object({
        maxSize: z.number().int().positive(),
        singlePartMaxSize: z.number().int().positive(),
        partSize: z.number().int().positive(),
        maxConcurrentParts: z.number().int().positive(),
      })
      .loose()
      .optional(),
  })
  .loose();
export type ServerInfoSuccess = z.infer<typeof ServerInfoSuccessSchema>;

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
