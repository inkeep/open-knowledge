import { z } from 'zod';

export const RecoveryEvidenceSchema = z.object({
  local: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('unknown') }),
    z.object({
      kind: z.literal('absent'),
      lastDigest: z.string().optional(),
      lastIdentity: z.string().nullable().optional(),
      lastBirth: z.string().nullable().optional(),
    }),
    z.object({
      kind: z.literal('present'),
      digest: z.string(),
      identity: z.string().nullable(),
      birth: z.string().nullable().optional(),
    }),
  ]),
  cloudRevision: z.string().nullable(),
  cloudIdentity: z.string().nullable(),
  failedCloudMoveName: z.string().optional(),
  prerequisiteGeneration: z.string().nullable(),
  build: z.string().nullable(),
  initiatedBy: z.string().optional(),
});

export const RecoveryEpisodeSchema = z.object({
  incidentId: z.string(),
  workspaceId: z.string(),
  docId: z.string(),
  accountId: z.string().nullable(),
  bindingId: z.string().nullable(),
  evidence: RecoveryEvidenceSchema,
  origin: z.enum([
    'original',
    'observed-system',
    'observed-user',
    'legacy-system',
    'legacy-user',
    'legacy-unknown',
  ]),
  trigger: z.string().nullable(),
  lifecycle: z.enum(['scheduled', 'running', 'exhausted', 'blocked', 'completed']),
  stage: z.enum(['ordinary', 'replacement', 'settlement']),
  attempts: z.number().int().nonnegative(),
  startedAtMs: z.number().int(),
  deadlineAtMs: z.number().int(),
  nextDueAtMs: z.number().int().nullable(),
  replacementId: z.string().nullable(),
  outcome: z.string().nullable(),
  checkpointRefs: z.array(z.string()),
});

export const RecoveryOperationSchema = z.object({
  operationId: z.string(),
  incidentId: z.string(),
  workspaceId: z.string(),
  docId: z.string(),
  accountId: z.string(),
  bindingId: z.string(),
  origin: z.string(),
  startedAtMs: z.number().int(),
  completedAtMs: z.number().int().nullable(),
  outcome: z.string().nullable(),
});

export type RecoveryEvidence = z.infer<typeof RecoveryEvidenceSchema>;
export type RecoveryEpisode = z.infer<typeof RecoveryEpisodeSchema>;
export type RecoveryOperation = z.infer<typeof RecoveryOperationSchema>;

export function unknownRecoveryEvidence(): RecoveryEvidence {
  return {
    local: { kind: 'unknown' },
    cloudRevision: null,
    cloudIdentity: null,
    prerequisiteGeneration: null,
    build: null,
  };
}
