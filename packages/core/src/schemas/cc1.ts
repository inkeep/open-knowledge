import { z } from 'zod';
import { CC1_CONTRACT_VERSION } from '../constants/cc1.ts';
import { ReportedFolderSyncSchema } from './folder-sync.ts';

export {
  FOLDER_SYNC_ACTIONS,
  FOLDER_SYNC_MAX_REPOSITORIES,
  type FolderSync,
  type FolderSyncAction,
  type FolderSyncPause,
  type FolderSyncPauseKind,
  FolderSyncPauseSchema,
  type FolderSyncRepository,
  FolderSyncRepositorySchema,
  FolderSyncSchema,
  isKnownFolderSyncPause,
  type KnownFolderSync,
  type KnownFolderSyncPause,
} from './folder-sync.ts';

export const CC1_CHANNEL_SERVER_INFO = 'server-info' as const;

export const CC1_CHANNEL_DISK_ACK = 'disk-ack' as const;

export const CC1_CHANNEL_CONTENT = 'content' as const;

export const CC1_CHANNEL_AGENT_REPLY = 'agent-reply' as const;

export const CC1_CHANNEL_BRAIN_OPEN = 'project-open' as const;

export const DerivedViewChannelSchema = z.enum([
  'files',
  'backlinks',
  'graph',
  'sync-status',
  'session-activity',
  'tags',
  'comments',
  'project-authorization',
  'local-targets',
  'notifications',
  'capacity',
  'settings',
]);
export type DerivedViewChannel = z.infer<typeof DerivedViewChannelSchema>;

/**
 * Tightening from `string` to this union narrows the per-channel watermark map
 * (`metrics.cc1LastSeq`) to bounded cardinality at compile time, mirroring the cardinality
 * discipline applied to `bridgeToleranceApplied` (precedent #ytext-is-truth).
 */
export type CC1Channel =
  | DerivedViewChannel
  | typeof CC1_CHANNEL_SERVER_INFO
  | typeof CC1_CHANNEL_DISK_ACK
  | typeof CC1_CHANNEL_CONTENT
  | typeof CC1_CHANNEL_AGENT_REPLY
  | typeof CC1_CHANNEL_BRAIN_OPEN;

export const CC1_MAX_OPEN_CHECK_FAILURES = 100;

export const BrainOpenCheckFailureSchema = z
  .object({
    file: z.string().min(1),
    mismatch: z.enum(['stored-copy', 'history']),
  })
  .loose();
export type BrainOpenCheckFailure = z.infer<typeof BrainOpenCheckFailureSchema>;

const checkingPhase = {
  phase: z.literal('checking'),
  done: z.number().int().nonnegative(),
  total: z.number().int().nonnegative(),
};
const openPhase = { phase: z.literal('open') };
const failedPhase = {
  phase: z.literal('failed'),
  reason: z.literal('copy-mismatch'),
  failures: z
    .tuple([BrainOpenCheckFailureSchema], BrainOpenCheckFailureSchema)
    .check(z.maxLength(CC1_MAX_OPEN_CHECK_FAILURES)),
  failureCount: z.number().int().positive(),
};

export const BrainOpenPhaseSchema = z.discriminatedUnion('phase', [
  z.object(checkingPhase).loose(),
  z.object(openPhase).loose(),
  z.object(failedPhase).loose(),
]);
export type BrainOpenPhase = z.infer<typeof BrainOpenPhaseSchema>;

export const CC1ServerInfoPayloadSchema = z
  .object({
    v: z.literal(CC1_CONTRACT_VERSION),
    ch: z.literal(CC1_CHANNEL_SERVER_INFO),
    seq: z.number(),
    serverInstanceId: z.string().min(1),
    currentBranch: z.string().min(1).optional(),
    projectOpen: BrainOpenPhaseSchema.optional().catch(undefined),
    folderSync: ReportedFolderSyncSchema.optional().catch(undefined),
  })
  .loose();
export type CC1ServerInfoPayload = z.infer<typeof CC1ServerInfoPayloadSchema>;

export const CC1_MAX_SCOPED_DIRECTORIES = 64;

export const CC1DerivedViewPayloadSchema = z
  .object({
    v: z.literal(CC1_CONTRACT_VERSION),
    ch: DerivedViewChannelSchema,
    seq: z.number(),
    dirs: z.array(z.string()).max(CC1_MAX_SCOPED_DIRECTORIES).optional(),
  })
  .loose();
export type CC1DerivedViewPayload = z.infer<typeof CC1DerivedViewPayloadSchema>;

export const CC1_MAX_CONTENT_DOCS = 64;

export const CC1ContentPayloadSchema = z
  .object({
    v: z.literal(CC1_CONTRACT_VERSION),
    ch: z.literal(CC1_CHANNEL_CONTENT),
    seq: z.number(),
    docs: z.array(z.string().min(1)).max(CC1_MAX_CONTENT_DOCS).optional(),
  })
  .loose();
export type CC1ContentPayload = z.infer<typeof CC1ContentPayloadSchema>;

export const CC1_DISK_ACK_PATH = 'docName';

export const CC1DiskAckPayloadSchema = z
  .object({
    v: z.literal(CC1_CONTRACT_VERSION),
    ch: z.literal(CC1_CHANNEL_DISK_ACK),
    seq: z.number(),
    [CC1_DISK_ACK_PATH]: z.string().min(1),
    sv: z.string().min(1),
  })
  .loose();
export type CC1DiskAckPayload = z.infer<typeof CC1DiskAckPayloadSchema>;

export const CC1AgentReplyPayloadSchema = z
  .object({
    v: z.literal(CC1_CONTRACT_VERSION),
    ch: z.literal(CC1_CHANNEL_AGENT_REPLY),
    seq: z.number(),
    threadId: z.string().min(1),
    title: z.string().min(1).nullable(),
    agentName: z.string().min(1).nullable(),
  })
  .loose();
export type CC1AgentReplyPayload = z.infer<typeof CC1AgentReplyPayloadSchema>;

const brainOpenEnvelope = {
  v: z.literal(CC1_CONTRACT_VERSION),
  ch: z.literal(CC1_CHANNEL_BRAIN_OPEN),
  seq: z.number(),
};

export const CC1BrainOpenPayloadSchema = z.discriminatedUnion('phase', [
  z.object({ ...brainOpenEnvelope, ...checkingPhase }).loose(),
  z.object({ ...brainOpenEnvelope, ...openPhase }).loose(),
  z.object({ ...brainOpenEnvelope, ...failedPhase }).loose(),
]);
export type CC1BrainOpenPayload = z.infer<typeof CC1BrainOpenPayloadSchema>;
