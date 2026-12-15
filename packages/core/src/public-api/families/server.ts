import * as z from 'zod';
import { FolderSyncSchema } from '../../schemas/folder-sync.ts';
import { nullFilledIn } from '../answer.ts';
import { procedure } from '../define.ts';
import { ByteCountSchema } from './capacity.ts';
import {
  BrainApiIdSchema,
  brainBase,
  brainReadPermission,
  PUBLIC_API_HOST_COVERAGE,
} from './shared.ts';

const BrainServerServesSchema = z
  .strictObject({
    history: z.boolean().meta({
      description:
        'Whether the server keeps document versions. Use `brains_documents_versions_list` to list them.',
    }),
    comments: z.boolean().meta({
      description:
        'Whether you can comment on documents. False for a standalone Markdown file opened outside a brain.',
    }),
    search: z.boolean().meta({ description: 'Whether the server supports `brains_search`.' }),
    uploads: z.boolean().meta({
      description: 'Whether the server accepts file uploads.',
    }),
    trash: z.boolean().meta({
      description:
        'Whether you can use `brains_trash_list` and `brains_trash_restore` to recover deleted items.',
    }),
    deleteUndo: z.boolean().meta({
      description:
        'Whether every deletion that goes to the trash returns its entry, as `trashEntryId` or `trashEntry`. A permanent deletion, an unfinished upload and a link return none. Even when false, you can undo individual deletions that return an entry with `brains_trash_restore`.',
    }),
    linkGraph: z.boolean().meta({
      description:
        'Whether the server indexes links and tags for `brains_links_*` and `brains_tags_*`.',
    }),
    agentThreads: z.boolean().meta({
      description: 'Whether the server supports in-app agents, models and conversations.',
    }),
    skillMoves: z.boolean().meta({
      description: 'Whether the server can move skills between this brain and the local computer.',
    }),
  })
  .meta({
    description: 'Features available for this brain. Treat omitted flags as unsupported.',
  });

const BrainServerUploadLimitsSchema = z
  .strictObject({
    maxSize: ByteCountSchema.meta({ description: 'Largest file size in bytes the brain accepts.' }),
    singlePartMaxSize: ByteCountSchema.meta({
      description: 'Maximum file size in bytes for one request. Send larger files in parts.',
    }),
    basePartSize: ByteCountSchema.meta({
      description:
        'Default part size in bytes. Large uploads may need bigger parts to stay within the part limit. Use the `partSize` returned when you create the upload.',
    }),
    maxConcurrentParts: z.int().positive().meta({
      description: 'Maximum number of parts you can upload in parallel.',
    }),
  })
  .meta({
    id: 'BrainServerUploadLimits',
    description: 'File upload limits. The server checks `maxSize` when you create an upload.',
  });

const BrainServerSchema = z
  .strictObject({
    serverInstanceId: z.string().min(1).meta({
      description:
        'Identifies this instance of the open brain. When the server reopens the brain, collaboration connections must use the new ID.',
    }),
    runtimeVersion: z.string().min(1).meta({
      description:
        'OpenKnowledge version running on the server. Defaults to `0.0.0-unknown` if unspecified.',
    }),
    protocolVersion: z.int().nonnegative().meta({
      description: 'Collaboration protocol version.',
    }),
    serves: BrainServerServesSchema,
    collaborationKeepAlive: z.string().min(1).nullable().meta({
      description:
        'How to keep an idle collaboration connection open. For `ping`, send the text `ok-ping` and expect `1` in response. Send nothing for `null` or an unknown value.',
    }),
    uploadLimits: BrainServerUploadLimitsSchema.nullable().meta({
      description: 'File upload limits, or `null` when the server sets none, as local servers do.',
    }),
    trashRetentionDays: z.int().positive().nullable().meta({
      description: 'Days before items in the trash expire. `null` when `serves.trash` is false.',
    }),
    editorOpenByteLimit: ByteCountSchema.nullable().meta({
      description:
        'Maximum UTF-8 source size in bytes for live editing. Larger documents are still readable. `null` means unlimited.',
    }),
  })
  .meta({
    id: 'BrainServer',
    description: 'Server instance, versions and supported features.',
  });

export type BrainServer = z.infer<typeof BrainServerSchema>;

export const getBrainServer = procedure(
  {
    method: 'GET',
    path: `${brainBase}/server`,
    operationId: 'brains_server_get',
    summary: 'Get brain server details',
    description: `Returns the server instance ID, versions, supported features, collaboration keep-alive settings and upload and editing limits.\n\n${PUBLIC_API_HOST_COVERAGE['all-hosts']}`,
  },
  {
    credentials: 'api-client',
    permission: brainReadPermission,
    stability: 'alpha',
    effect: 'read',
    earlierAnswer: nullFilledIn('uploadLimits', 'trashRetentionDays'),
  },
)
  .errors({ NOT_FOUND: {} })
  .input(z.strictObject({ brainId: BrainApiIdSchema }))
  .output(BrainServerSchema);

const databasePath = z.string().min(1);

const BrainServerStatusSchema = z
  .strictObject({
    localFiles: z.boolean().meta({
      description: 'Whether the brain keeps its files in a folder on the computer that serves it.',
    }),
    currentBranch: z.string().min(1).nullable().meta({
      description: 'Git branch checked out in the brain folder. `null` without one.',
    }),
    folderSync: FolderSyncSchema.nullable().meta({
      description: 'Whether folder sync runs or is paused by Git. `null` without a brain folder.',
    }),
    skillsRevision: z.string().min(1).nullable().meta({
      description: 'Changes when the skills in the brain change. `null` when it cannot be read.',
    }),
    collaborationConnections: z.int().nonnegative().nullable().meta({
      description: 'Open collaboration connections. `null` when the server does not count them.',
    }),
    savedStateVectors: z.record(z.string().min(1), z.string().min(1)).meta({
      description:
        'Latest saved Yjs state vector of each open document, base64-encoded and keyed by document name.',
    }),
    legacyConflictRecords: z.boolean().meta({
      description:
        'Whether the folder still holds conflicts saved by an earlier version of OpenKnowledge.',
    }),
    rebuildBackup: databasePath.nullable().meta({
      description:
        'Path of the backup made before the server last rebuilt this brain from its folder, while the backup still exists. `null` without one.',
    }),
    setAsideBrainDatabase: databasePath.nullable().meta({
      description:
        'Path of the database set aside when the server restored the brain for this folder. `null` without one.',
    }),
    earlierBrainDatabases: z.array(databasePath).meta({
      description: 'Paths of earlier databases for this folder that still exist.',
    }),
  })
  .meta({ id: 'BrainServerStatus', description: 'Live state of the server behind a brain.' });

export type BrainServerStatus = z.infer<typeof BrainServerStatusSchema>;
export type ServedBrainServerStatus = z.input<typeof BrainServerStatusSchema>;

export const getBrainServerStatus = procedure(
  {
    method: 'GET',
    path: `${brainBase}/server/status`,
    operationId: 'brains_server_status_get',
    summary: 'Get the live state of a brain server',
    description: `Returns the values that change while the server runs. For its versions, features and limits, use \`brains_server_get\`.\n\n${PUBLIC_API_HOST_COVERAGE['all-hosts']}`,
  },
  {
    credentials: 'api-client',
    permission: brainReadPermission,
    stability: 'alpha',
    effect: 'read',
    unlisted: true,
  },
)
  .errors({ NOT_FOUND: {} })
  .input(z.strictObject({ brainId: BrainApiIdSchema }))
  .output(BrainServerStatusSchema);
