import { z } from 'zod';
import {
  type CloudFolderPauseReason,
  type CloudFolderState,
  type CloudFolderStuckReason,
  orderCloudFolderHolds,
} from '../../desktop-bridge.ts';
import { WorkspaceIdSchema } from '../../resource-ids.ts';
import { NameSchema } from '../../schemas/api/name.ts';

export const FOLDER_SYNC_BLOCKED_CODES = [
  'review-pending',
  'conflict',
  'needs-attention',
  'git-branches-required',
  'auth-expired',
  'locked',
  'folder-missing',
  'disk-full',
  'offline',
  'error',
] as const;

export type FolderSyncBlockedCode = (typeof FOLDER_SYNC_BLOCKED_CODES)[number];

export type FolderSyncOutcome =
  | { readonly kind: 'settled' }
  | { readonly kind: 'progressing' }
  | {
      readonly kind: 'blocked';
      readonly code: FolderSyncBlockedCode;
      readonly retryable: boolean;
    };

interface Blocked {
  readonly code: FolderSyncBlockedCode;
  readonly retryable: boolean;
}

const PAUSED: Readonly<Record<CloudFolderPauseReason, Blocked>> = {
  'signed-out': { code: 'auth-expired', retryable: false },
  auth: { code: 'auth-expired', retryable: true },
  locked: { code: 'locked', retryable: true },
  'folder-missing': { code: 'folder-missing', retryable: false },
  cap: { code: 'error', retryable: false },
  'disk-full': { code: 'disk-full', retryable: false },
  crashed: { code: 'error', retryable: true },
  'host-too-old': { code: 'error', retryable: false },
  'sync-state-outdated': { code: 'needs-attention', retryable: false },
  'sync-state-damaged': { code: 'needs-attention', retryable: false },
};

const HELD: Readonly<Record<string, Blocked>> = {
  'bulk-review-required': { code: 'review-pending', retryable: false },
  'branch-selection-required': { code: 'git-branches-required', retryable: false },
  'outcome-checking': { code: 'needs-attention', retryable: true },
  'batch-interrupted': { code: 'needs-attention', retryable: true },
};

const CONFLICT_REASONS: ReadonlySet<CloudFolderStuckReason> = new Set([
  'conflict',
  'cloud-conflict-markers',
]);

function settledLocally(state: CloudFolderState): boolean {
  const phase = state.safety?.phase;
  return phase === undefined || phase === 'ready';
}

function blocked(found: Blocked): FolderSyncOutcome {
  return { kind: 'blocked', code: found.code, retryable: found.retryable };
}

export function classifyFolderState(state: CloudFolderState): FolderSyncOutcome {
  switch (state.phase) {
    case 'up-to-date':
      return state.pending === 0 && settledLocally(state)
        ? { kind: 'settled' }
        : { kind: 'progressing' };
    case 'starting':
    case 'downloading':
    case 'syncing':
    case 'repairing':
      return { kind: 'progressing' };
    case 'offline':
      return blocked({ code: 'offline', retryable: true });
    case 'error':
      return blocked({ code: 'error', retryable: false });
    case 'needs-attention':
      return blocked({
        code: state.stuck.some((doc) => CONFLICT_REASONS.has(doc.reason))
          ? 'conflict'
          : 'needs-attention',
        retryable: false,
      });
    case 'paused': {
      if (state.pauseReason !== null) return blocked(PAUSED[state.pauseReason]);
      const lead = orderCloudFolderHolds(state.safety?.holds ?? [])[0];
      return blocked(
        (lead === undefined ? undefined : HELD[lead.kind]) ?? {
          code: 'needs-attention',
          retryable: false,
        },
      );
    }
  }
}

export const FOLDER_SYNC_WAIT_SECONDS = { default: 50, max: 240 } as const;

export const CREATE_BRAIN_FROM_FOLDER_REQUEST = 'create-brain-from-folder';

export const CreateBrainFromFolderRequestSchema = z.strictObject({
  folder: z.string().min(1),
  name: NameSchema,
  workspaceId: WorkspaceIdSchema,
  uploadConsent: z.boolean(),
  waitMs: z
    .number()
    .int()
    .min(0)
    .max(FOLDER_SYNC_WAIT_SECONDS.max * 1000),
});

export type CreateBrainFromFolderRequest = z.infer<typeof CreateBrainFromFolderRequestSchema>;

const folderCount = z.number().int().min(0);
const madeBrain = z.object({ id: z.string(), url: z.string() });

export const CreateBrainFromFolderReplySchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('refused'),
    code: z.string(),
    files: folderCount.optional(),
    bytes: folderCount.optional(),
    countComplete: z.boolean().optional(),
  }),
  z.object({
    kind: z.literal('report'),
    report: z.union([
      z.object({ result: z.enum(['synced', 'syncing', 'blocked']), brain: madeBrain }),
      z.object({
        result: z.literal('created-not-synced'),
        brain: madeBrain,
        failure: z.object({ code: z.string() }),
      }),
    ]),
  }),
]);

export type CreateBrainFromFolderReply = z.output<typeof CreateBrainFromFolderReplySchema>;

export interface FolderSyncBrain {
  readonly id: string;
  readonly name: string;
  readonly alias: string;
  readonly qualifiedName: string;
  readonly url: string;
}

export type FolderSyncTarget = { readonly folder: string } | { readonly brainId: string };

interface FolderSyncCall {
  readonly waitMs: number;
  readonly cwd?: string;
}

export type FolderSyncRequest = FolderSyncCall &
  (
    | {
        readonly kind: 'create_from_folder';
        readonly folder: string;
        readonly name?: string;
        readonly alias?: string;
        readonly workspaceId?: string;
        readonly uploadConsent: boolean;
      }
    | {
        readonly kind: 'bind_folder';
        readonly folder: string;
        readonly brainId: string;
        readonly uploadConsent: boolean;
      }
    | { readonly kind: 'sync_folder'; readonly target: FolderSyncTarget }
  );

export interface FolderSyncBlocked {
  readonly code: FolderSyncBlockedCode;
  readonly message: string;
  readonly holderPid?: number;
  readonly lockPath?: string;
}

interface FolderSyncPass {
  readonly created: boolean;
  readonly brain: FolderSyncBrain;
  readonly folder: string;
  readonly phase: CloudFolderState['phase'] | null;
  readonly pending: number;
  readonly next: string;
}

export type FolderSyncRetry =
  | {
      readonly command: string;
      readonly brain: string;
      readonly op: {
        readonly kind: 'bind_folder';
        readonly folder: string;
        readonly uploadConsent: boolean;
      };
    }
  | {
      readonly command: string;
      readonly brain?: never;
      readonly op: {
        readonly kind: 'create_from_folder';
        readonly folder: string;
        readonly name: string;
        readonly alias: string;
        readonly workspaceId: string;
        readonly uploadConsent: boolean;
      };
    };

export type FolderSyncReport =
  | (FolderSyncPass & { readonly result: 'synced' })
  | (FolderSyncPass & { readonly result: 'syncing' })
  | (FolderSyncPass & { readonly result: 'blocked'; readonly blocked: FolderSyncBlocked })
  | {
      readonly result: 'created-not-synced';
      readonly created: true;
      readonly brain: FolderSyncBrain;
      readonly folder: string;
      readonly failure: { readonly code: string; readonly message: string };
      readonly retry: FolderSyncRetry;
      readonly next: string;
    };

export const FOLDER_SYNC_REFUSAL_CODES = [
  'invalid-arguments',
  'folder-not-absolute',
  'folder-missing',
  'folder-unreadable',
  'not-a-folder',
  'unsafe-location',
  'inside-brain',
  'already-bound',
  'non-empty',
  'unsupported-project-filesystem',
  'upload-consent-required',
  'git-branches-required',
  'not-bound',
  'workspace-required',
  'cloud-brain-required',
  'cloud-cli-sign-in-required',
  'cloud-sign-in-required',
  'app-account-owns-sync',
  'alias-taken',
  'brain-action-permission',
  'brain-create-failed',
  'cloud-unavailable',
  'client-outdated',
] as const;

export type FolderSyncRefusalCode = (typeof FOLDER_SYNC_REFUSAL_CODES)[number];

export interface FolderSyncRefusal {
  readonly kind: 'refused';
  readonly code: FolderSyncRefusalCode;
  readonly message: string;
  readonly retryable: boolean;
  readonly folder?: string;
  readonly files?: number;
  readonly bytes?: number;
  readonly countComplete?: boolean;
  readonly uploadTo?: string;
  readonly unsafeLocation?: string;
  readonly workspaces?: readonly { readonly id: string; readonly name: string }[];
}

export type FolderSyncReply =
  | { readonly kind: 'report'; readonly report: FolderSyncReport }
  | FolderSyncRefusal;
