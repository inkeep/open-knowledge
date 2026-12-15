/**
 * Cluster A: agent-write-md / agent-patch / agent-undo Mutating handlers that write to Y.Docs
 * through the agent attribution path (precedent #per-session-actor-identity).
 */

import * as z from 'zod';
import { SUPPORTED_DOC_EXTENSIONS } from '../../constants/doc-extensions.ts';

import {
  FRONTMATTER_TYPES,
  FrontmatterListChangesSchema,
  FrontmatterMapSchema,
  FrontmatterPatchSchema,
} from '../../frontmatter/schema.ts';
import { responseEnum } from '../../public-api/response-enum.ts';
import {
  agentContentField,
  agentIdentityFields,
  checkWellFormedText,
  safeDocNameField,
  summaryField,
} from './_shared.ts';
import { agentWriteOutcomeWireFields } from './agent-write-outcome.ts';

export const AgentWriteMdRequestSchema = z
  .object({
    docName: safeDocNameField,
    summary: summaryField,
    markdown: agentContentField,
    position: z.enum(['append', 'prepend', 'replace']).optional(),
    extension: z.enum(SUPPORTED_DOC_EXTENSIONS).optional(),
    ...agentIdentityFields,
  })
  .loose();
export type AgentWriteMdRequest = z.infer<typeof AgentWriteMdRequestSchema>;

export const AgentPatchRequestSchema = z
  .object({
    docName: safeDocNameField,
    summary: summaryField,
    find: z.string().min(1).superRefine(checkWellFormedText),
    replace: agentContentField,
    occurrence: z.number().int().positive().optional(),
    ...agentIdentityFields,
  })
  .loose();
export type AgentPatchRequest = z.infer<typeof AgentPatchRequestSchema>;

export const AgentUndoRequestSchema = z
  .object({
    docName: safeDocNameField,
    connectionId: z.string().min(1),
    scope: z.enum(['last', 'session', 'file', 'count']).optional(),
    count: z.number().int().positive().optional(),
    ...agentIdentityFields,
  })
  .loose()
  .refine((body) => body.scope !== 'count' || body.count !== undefined, {
    error: "count is required when scope is 'count'",
    path: ['count'],
  });
export type AgentUndoRequest = z.infer<typeof AgentUndoRequestSchema>;

export const SummaryResponseFieldSchema = z
  .object({
    value: z.string(),
    truncatedFrom: z.number().int().nonnegative().nullable(),
    hint: z.string().nullable(),
  })
  .loose();
export type SummaryResponseField = z.infer<typeof SummaryResponseFieldSchema>;

export const ContentDivergenceCurrentStateSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('inline'), content: z.string() }),
  z.object({
    kind: z.literal('truncated'),
    byteLength: z.number().int().nonnegative(),
    hint: z.string(),
  }),
]);
export type ContentDivergenceCurrentState = z.infer<typeof ContentDivergenceCurrentStateSchema>;

export const ContentDivergenceWarningSchema = z
  .object({
    kind: z.literal('content_divergence'),
    intendedBytes: z.number().int().nonnegative(),
    actualBytes: z.number().int().nonnegative(),
    byteDelta: z.number().int(),
    divergenceType: z.string().optional(),
    currentState: ContentDivergenceCurrentStateSchema.optional(),
    hint: z.string().optional(),
  })
  .loose();
export type ContentDivergenceWarning = z.infer<typeof ContentDivergenceWarningSchema>;

export const OrphanHintSchema = z
  .object({
    type: z.literal('orphan'),
    parentCandidates: z.array(z.string()),
    message: z.string(),
  })
  .loose();
export type OrphanHint = z.infer<typeof OrphanHintSchema>;

export const RECONCILE_MERGE_OUTCOMES = ['clean', 'merged', 'both-kept', 'kept-live'] as const;
export type ReconcileMergeOutcome = (typeof RECONCILE_MERGE_OUTCOMES)[number];

export function isReconcileMergeOutcome(value: unknown): value is ReconcileMergeOutcome {
  return (RECONCILE_MERGE_OUTCOMES as readonly unknown[]).includes(value);
}

export const DiskEditReconciledWarningSchema = z
  .object({
    kind: z.literal('disk_edit_reconciled'),
    intendedBytes: z.number().int().nonnegative(),
    actualBytes: z.number().int().nonnegative(),
    byteDelta: z.number().int(),
    mergeOutcome: z.string().optional(),
    duplicatedBlocks: z.number().int().nonnegative().optional(),
    restoredDeletedHere: z.number().int().nonnegative().optional(),
    restoredDeletedOutside: z.number().int().nonnegative().optional(),
    nextStep: z.string().optional().meta({ deprecated: true }),
    hint: z.string().optional(),
  })
  .loose();
export type DiskEditReconciledWarning = z.infer<typeof DiskEditReconciledWarningSchema>;

export const WriteWarningSchema = z.discriminatedUnion('kind', [
  ContentDivergenceWarningSchema,
  DiskEditReconciledWarningSchema,
]);
export type WriteWarning = z.infer<typeof WriteWarningSchema>;

const WRITE_WARNING_KIND_TABLE = {
  content_divergence: true,
  disk_edit_reconciled: true,
} as const satisfies Record<WriteWarning['kind'], true>;

export type WriteWarningKind = keyof typeof WRITE_WARNING_KIND_TABLE;
export const WRITE_WARNING_KINDS = Object.keys(
  WRITE_WARNING_KIND_TABLE,
) as readonly WriteWarningKind[];

export function isWriteWarningKind(kind: string): kind is WriteWarningKind {
  return (WRITE_WARNING_KINDS as readonly string[]).includes(kind);
}

export function assertNeverWriteWarning(value: never): never {
  throw new Error(`Unexpected WriteWarning variant: ${JSON.stringify(value)}`);
}

export const RenderWarningSchema = z
  .object({
    kind: z.literal('mermaid_parse_error'),
    fenceIndex: z.number().int().positive(),
    fenceFirstLine: z.string(),
    message: z.string(),
    line: z.number().int().positive().optional(),
  })
  .loose();
export type RenderWarning = z.infer<typeof RenderWarningSchema>;

export const LocalTargetDiagnosticEvidenceSchema = z
  .object({
    href: z.string(),
    targetKind: z.string(),
    role: z.string(),
    sourceForm: z.string(),
    resolvedTarget: z.string().nullable(),
    reason: z.string(),
    resolutionMethod: z.string(),
    fallbackTarget: z.string().nullable().optional(),
    definition: z
      .object({ line: z.number().int().nonnegative(), label: z.string() })
      .loose()
      .optional(),
  })
  .loose();
export type LocalTargetDiagnosticEvidenceWire = z.infer<typeof LocalTargetDiagnosticEvidenceSchema>;

const LINT_VIOLATION_SEVERITIES = ['error', 'warning', 'info', 'hint'] as const;

export const LintViolationWarningSchema = z
  .object({
    kind: z.literal('lint_violation'),
    source: z.string(),
    code: z.string(),
    message: z.string(),
    severity: z.enum(LINT_VIOLATION_SEVERITIES),
    line: z.number().int().positive(),
    column: z.number().int().positive(),
    linkTarget: z.string().optional(),
    localTarget: LocalTargetDiagnosticEvidenceSchema.optional(),
  })
  .loose();
export type LintViolationWarning = z.infer<typeof LintViolationWarningSchema>;

export const NotApplicableFilterWarningSchema = z
  .object({
    kind: z.literal('not_applicable_filter'),
    filter: z.string(),
    message: z.string(),
  })
  .loose();
export type NotApplicableFilterWarning = z.infer<typeof NotApplicableFilterWarningSchema>;
export const LinkCheckDeferredWarningSchema = z
  .object({
    kind: z.literal('link_check_deferred'),
    message: z.string(),
  })
  .loose();
export type LinkCheckDeferredWarning = z.infer<typeof LinkCheckDeferredWarningSchema>;

export const AdvisoryWarningSchema = z.discriminatedUnion('kind', [
  ContentDivergenceWarningSchema,
  DiskEditReconciledWarningSchema,
  RenderWarningSchema,
  LintViolationWarningSchema,
  NotApplicableFilterWarningSchema,
  LinkCheckDeferredWarningSchema,
]);
export type AdvisoryWarning = z.infer<typeof AdvisoryWarningSchema>;

export const AdvisoryWarningsSchema = z.array(AdvisoryWarningSchema);

export const BROKEN_LINK_REASONS = [
  'no_such_document',
  'no_such_asset',
  'unresolvable',
  'excluded',
] as const;
export type BrokenLinkReason = (typeof BROKEN_LINK_REASONS)[number];

export const BrokenLinkSchema = z
  .object({
    href: z.string(),
    resolvedTo: z.string().nullable(),
    reason: z.enum(BROKEN_LINK_REASONS),
    localTarget: LocalTargetDiagnosticEvidenceSchema.optional(),
  })
  .loose();
export type BrokenLink = z.infer<typeof BrokenLinkSchema>;

export const BrokenLinksSchema = z.array(BrokenLinkSchema);
export const PublicBrokenLinksSchema = z.array(
  BrokenLinkSchema.extend({ reason: responseEnum(BROKEN_LINK_REASONS) }),
);

export const BROKEN_LINK_SUPPRESSION_REASONS = ['reserved-log-policy'] as const;
export type BrokenLinkSuppressionReason = (typeof BROKEN_LINK_SUPPRESSION_REASONS)[number];

export const BrokenLinkSuppressionSchema = z
  .object({
    reason: z.string().min(1),
    count: z.number().int().positive(),
  })
  .loose();
export type BrokenLinkSuppression = z.infer<typeof BrokenLinkSuppressionSchema>;

const HeldSaveDetailSchema = z.string().nullable().meta({
  description:
    'Addressed to the calling agent: what keeps a change that is in the document out of its file, what a person does to release its save, and what the agent does meanwhile, such as telling the user which file it is and not repeating the change. Relay the hold and its release to the user in your own words rather than showing this text as is. Set when the server names the hold: with `outcome` `refused` and `nextStep` `none`, such as for a page in a local folder whose file has a second hard link or is not UTF-8 text, whose name differs from another file only by letter case, or whose folder is a file on disk, and with `outcome` `projection-held`, such as while the computer refuses to write the page’s file or Git pauses folder sync; `null` otherwise.',
});

export const AgentWriteMdSuccessSchema = z
  .object({
    ...agentWriteOutcomeWireFields,
    detail: HeldSaveDetailSchema,
    appliedAt: z.iso.datetime(),
    hints: z.array(OrphanHintSchema).optional(),
    summary: SummaryResponseFieldSchema.nullable(),
    warnings: AdvisoryWarningsSchema,
    brokenLinks: BrokenLinksSchema,
    brokenLinkSuppression: BrokenLinkSuppressionSchema.nullable(),
  })
  .loose();
export type AgentWriteMdSuccess = z.infer<typeof AgentWriteMdSuccessSchema>;

export const AgentPatchSuccessSchema = z
  .object({
    ...agentWriteOutcomeWireFields,
    detail: HeldSaveDetailSchema,
    appliedAt: z.iso.datetime(),
    summary: SummaryResponseFieldSchema.nullable(),
    warnings: AdvisoryWarningsSchema,
    brokenLinks: BrokenLinksSchema,
    brokenLinkSuppression: BrokenLinkSuppressionSchema.nullable(),
  })
  .loose();
export type AgentPatchSuccess = z.infer<typeof AgentPatchSuccessSchema>;

const AGENT_UNDO_SCOPES = ['last', 'session', 'count'] as const;
const AGENT_UNDO_SCOPE_DESCRIPTION = 'The undo scope that was applied.';

export const AgentUndoSuccessSchema = z
  .object({
    ...agentWriteOutcomeWireFields,
    detail: HeldSaveDetailSchema,
    docName: z.string().min(1).meta({
      description:
        'Brain-relative name of the document: a page’s path without its extension, or a text document’s path.',
    }),
    scope: z.enum(AGENT_UNDO_SCOPES).meta({ description: AGENT_UNDO_SCOPE_DESCRIPTION }),
    undone: z.boolean().meta({
      description: 'True when at least one edit was undone; false when the session had none left.',
    }),
  })
  .loose();
export type AgentUndoSuccess = z.infer<typeof AgentUndoSuccessSchema>;

export const FrontmatterPatchRequestSchema = z
  .object({
    docName: safeDocNameField,
    patch: FrontmatterPatchSchema,
    listChanges: FrontmatterListChangesSchema.optional(),
    types: z.record(z.string(), z.enum(FRONTMATTER_TYPES)).optional(),
    summary: summaryField,
    ...agentIdentityFields,
  })
  .loose();
export type FrontmatterPatchRequest = z.infer<typeof FrontmatterPatchRequestSchema>;

export const FrontmatterPatchSuccessSchema = z
  .object({
    ...agentWriteOutcomeWireFields,
    detail: HeldSaveDetailSchema,
    appliedAt: z.iso.datetime(),
    changedKeys: z.array(z.string()),
    properties: FrontmatterMapSchema,
    summary: SummaryResponseFieldSchema.nullable(),
    warnings: AdvisoryWarningsSchema,
    brokenLinks: BrokenLinksSchema,
    brokenLinkSuppression: BrokenLinkSuppressionSchema.nullable(),
  })
  .loose();
export type FrontmatterPatchSuccess = z.infer<typeof FrontmatterPatchSuccessSchema>;
