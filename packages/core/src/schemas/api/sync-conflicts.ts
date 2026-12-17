import * as z from 'zod';

export const LEGACY_GIT_CONFLICT_KINDS = ['merge-native', 'working-tree'] as const;
export const CONFLICT_KINDS = [...LEGACY_GIT_CONFLICT_KINDS, 'reconcile'] as const;
export const ConflictKindSchema = z.enum(CONFLICT_KINDS);
export type ConflictKindWire = z.infer<typeof ConflictKindSchema>;

export const RECONCILE_REASONS = [
  'merged-with-markers',
  'refused-conflict-markers',
  'refused-no-base',
  'refused-too-large',
  'disk-markers',
  'stale-external-write',
] as const;
export const ReconcileReasonSchema = z.enum(RECONCILE_REASONS);
export type ReconcileReasonWire = z.infer<typeof ReconcileReasonSchema>;

export const RESOLVE_STRATEGIES = ['mine', 'theirs', 'content', 'delete'] as const;
export const ResolveStrategySchema = z.enum(RESOLVE_STRATEGIES);
export type ResolveStrategyWire = z.infer<typeof ResolveStrategySchema>;

export const ConflictEntrySchema = z
  .object({
    file: z.string().min(1),
    detectedAt: z.string().min(1),
    conflict: ConflictKindSchema,
    reason: ReconcileReasonSchema.optional().catch(undefined),
    conflictKind: z.enum(['git', 'stale-external-write']).optional(),
    documentPath: z.string().nullable(),
    theirsSha: z.string().optional(),
    baseSha: z.string().optional(),
  })
  .loose();
export type ConflictEntryWire = z.infer<typeof ConflictEntrySchema>;

export const ConflictsSuccessSchema = z
  .object({
    conflicts: z.array(ConflictEntrySchema),
  })
  .loose();
export type ConflictsSuccess = z.infer<typeof ConflictsSuccessSchema>;

export const ResolveConflictSuccessSchema = z.object({}).loose();
export type ResolveConflictSuccess = z.infer<typeof ResolveConflictSuccessSchema>;

export const ConflictContentSuccessSchema = z
  .object({
    file: z.string().min(1),
    base: z.string(),
    ours: z.string(),
    theirs: z.string(),
    kind: z.enum(['both-modified', 'delete-modify', 'modify-delete']),
    conflict: ConflictKindSchema,
    reason: ReconcileReasonSchema.optional().catch(undefined),
    conflictKind: z.enum(['git', 'stale-external-write']).optional(),
    resolutionOptions: z.array(ResolveStrategySchema),
  })
  .loose();
export type ConflictContentSuccess = z.infer<typeof ConflictContentSuccessSchema>;
