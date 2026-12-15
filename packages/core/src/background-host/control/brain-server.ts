import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { ResourceIdSchemas } from '../../resource-ids.ts';
import { NameSchema } from '../../schemas/api/name.ts';
import {
  conversionNoticeFields,
  LocalImportProgressSchema,
} from '../../schemas/local-import-progress.ts';

export const START_BRAIN_SERVER_REQUEST = 'start-project-server';
export const CANCEL_BRAIN_SERVER_START_REQUEST = 'cancel-project-server-start';
export const LEAVE_BRAIN_SERVER_START_REQUEST = 'leave-project-server-start';

export const AbsolutePathSchema = z
  .string()
  .min(1)
  .refine((path) => isAbsolute(path), 'must be an absolute path');

const PidSchema = z.number().int().min(2);

export const BrainIdSchema = ResourceIdSchemas.brain;

const FolderTargetSchema = z.strictObject({
  kind: z.literal('folder'),
  folder: AbsolutePathSchema,
  initialName: NameSchema.optional(),
});

export const BrainServerTargetSchema = z.discriminatedUnion('kind', [
  FolderTargetSchema,
  z.strictObject({ kind: z.literal('id'), projectId: BrainIdSchema }),
]);
export type BrainServerTarget = z.infer<typeof BrainServerTargetSchema>;

export const BrainServerOptionsSchema = z.strictObject({
  reactShellDistDir: AbsolutePathSchema.optional(),
  terminalAuthAvailable: z.boolean(),
  devPageOrigin: z.string().min(1).optional(),
  traceparent: z.string().min(1).optional(),
});
export type BrainServerOptions = z.infer<typeof BrainServerOptionsSchema>;

export const BrainServerHolderSchema = z.strictObject({
  pid: PidSchema,
  channel: z.string().min(1).nullable(),
});
export type BrainServerHolder = z.infer<typeof BrainServerHolderSchema>;

const WaiterIdSchema = z.string().min(1);

const startFields = {
  waiterId: WaiterIdSchema,
  serverOptions: BrainServerOptionsSchema,
};

export const StartBrainServerRequestSchema = z.discriminatedUnion('mode', [
  z.strictObject({
    mode: z.literal('start-or-reuse'),
    target: BrainServerTargetSchema,
    ...startFields,
  }),
  z.strictObject({
    mode: z.literal('restart'),
    target: BrainServerTargetSchema,
    ...startFields,
  }),
  z.strictObject({
    mode: z.literal('stop-holder'),
    target: BrainServerTargetSchema,
    holder: BrainServerHolderSchema,
    ...startFields,
  }),
  z.strictObject({
    mode: z.literal('reimport'),
    target: FolderTargetSchema,
    ...startFields,
  }),
]);
export type StartBrainServerRequest = z.infer<typeof StartBrainServerRequestSchema>;

export const CancelBrainServerStartRequestSchema = z.strictObject({
  waiterId: WaiterIdSchema,
});
export type CancelBrainServerStartRequest = z.infer<typeof CancelBrainServerStartRequestSchema>;

export const CancelBrainServerStartReplySchema = z.object({
  kind: z.enum(['canceling', 'not-waiting']),
});
export type CancelBrainServerStartReply = z.infer<typeof CancelBrainServerStartReplySchema>;

export const LeaveBrainServerStartRequestSchema = z.strictObject({
  waiterId: WaiterIdSchema,
});
export type LeaveBrainServerStartRequest = z.infer<typeof LeaveBrainServerStartRequestSchema>;

export const LeaveBrainServerStartReplySchema = z.object({
  kind: z.enum(['left', 'not-waiting']),
});
export type LeaveBrainServerStartReply = z.infer<typeof LeaveBrainServerStartReplySchema>;

const LockKindSchema = z.enum(['interactive', 'mcp-spawned']).nullable();

const readyFields = {
  kind: z.literal('ready'),
  outcome: z.enum(['started', 'reused', 'replaced']),
  lockDir: z.string().min(1),
  server: z.object({
    pid: PidSchema,
    port: z.number().int().min(1).max(65_535),
    url: z.string().min(1).nullable(),
    apiOrigin: z.string().min(1),
    collabUrl: z.string().min(1),
    startedAt: z.string().min(1),
    kind: LockKindSchema,
    channel: z.string().min(1).nullable(),
    capabilities: z.array(z.string()).nullable(),
    runtimeVersion: z.string().min(1).nullable(),
    protocolVersion: z.number().int().nullable(),
  }),
  waitedMs: z.number().int().min(0),
};

export const BrainServerReadySchema = z.object({
  ...readyFields,
  storage: z.literal('folder'),
  folder: z.string().min(1),
  projectId: BrainIdSchema.nullable(),
});
export type BrainServerReady = z.infer<typeof BrainServerReadySchema>;

const message = z.string().min(1);

const HOLDER_STOP_FAILURES = [
  'not-asked',
  'no-answer',
  'rejected',
  'still-stopping',
  'request-failed',
  'unverified',
] as const;

const KNOWN_FAILURE_SCHEMAS = [
  z.object({
    kind: z.literal('other-channel-holder'),
    message,
    holderPid: PidSchema,
    holderChannel: z.string().min(1),
    holderKind: LockKindSchema,
    selfChannel: z.string().min(1),
  }),
  z.object({
    kind: z.literal('stale-lock-holder'),
    message,
    holderPid: PidSchema,
    holderPort: z.number().int(),
    holderChannel: z.string().min(1).nullable(),
  }),
  z.object({
    kind: z.literal('older-server-stopping'),
    message,
    holderPid: PidSchema.nullable(),
  }),
  z.object({
    kind: z.literal('start-timeout'),
    message,
    pid: PidSchema.nullable(),
    exited: z.boolean(),
    exitCode: z.number().int().nullable(),
    exitSignal: z.string().min(1).nullable(),
    stderrTail: z.string().nullable(),
    waitedMs: z.number().int().min(0),
  }),
  z.object({
    kind: z.literal('project-database-missing'),
    message,
    databasePath: z.string().min(1),
  }),
  z.object({ kind: z.literal('project-folder-copy'), message }),
  z.object({ kind: z.literal('project-open-elsewhere'), message }),
  z.object({ kind: z.literal('project-open-refused'), message }),
  z.object({ kind: z.literal('project-not-found'), message }),
  z.object({
    kind: z.literal('project-folder-missing'),
    message,
    folder: z.string().min(1),
  }),
  z.object({
    kind: z.literal('project-folder-changed'),
    message,
    folder: z.string().min(1),
  }),
  z.object({
    kind: z.literal('project-converted'),
    message,
    conversion: z.object(conversionNoticeFields),
  }),
  z.object({
    kind: z.literal('crash-loop'),
    message,
    retryInMs: z.number().int().min(0),
  }),
  z.object({
    kind: z.literal('spawn-error'),
    message,
    code: z.string().min(1).nullable(),
  }),
  z.object({ kind: z.literal('canceled'), message }),
  z.object({ kind: z.literal('holder-changed'), message }),
  z.object({
    kind: z.literal('holder-stop-refused'),
    message,
    holder: z.object({
      pid: PidSchema,
      kind: LockKindSchema,
      channel: z.string().min(1).nullable(),
      otherChannel: z.boolean(),
    }),
    failure: z.enum(HOLDER_STOP_FAILURES),
  }),
] as const;

export const BrainServerStartFailureSchema = z.discriminatedUnion('kind', KNOWN_FAILURE_SCHEMAS);
export type BrainServerStartFailure = z.infer<typeof BrainServerStartFailureSchema>;
export type BrainServerStartFailureKind = BrainServerStartFailure['kind'];
export type HolderStopFailure = (typeof HOLDER_STOP_FAILURES)[number];

export const BrainServerFailedSchema = z.object({
  kind: z.literal('failed'),
  failure: BrainServerStartFailureSchema,
});

const StartBrainServerReplySchema = z.discriminatedUnion('kind', [
  BrainServerReadySchema,
  BrainServerFailedSchema,
]);

export type StartBrainServerReply = z.infer<typeof StartBrainServerReplySchema>;

export function readStartBrainServerReply(value: unknown): StartBrainServerReply {
  return StartBrainServerReplySchema.parse(value);
}

export const StartBrainServerProgressSchema = z.object({
  projectId: BrainIdSchema,
  ...LocalImportProgressSchema.shape,
});
export type StartBrainServerProgress = z.infer<typeof StartBrainServerProgressSchema>;
