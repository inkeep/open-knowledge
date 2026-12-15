import type { FileDiffMetadata } from '@pierre/diffs';
import type { JSONContent } from '@tiptap/core';
import type { MarkChange, SpanChange } from '../rendered-diff/block-diff';

export type DiffMode = 'rendered' | 'source';
export type FailureReason =
  | 'parse'
  | 'budget'
  | 'ceiling'
  | 'worker'
  | 'schema'
  | 'startup'
  | 'load'
  | 'compute'
  | 'initialization';
type WorkerFailureReason = Extract<FailureReason, 'parse' | 'ceiling' | 'compute'>;
export interface FailureDiagnostic {
  phase:
    | 'parse'
    | 'compare'
    | 'nodes'
    | 'stat'
    | 'serialize'
    | 'source'
    | 'preview'
    | 'hydrate'
    | 'startup'
    | 'deadline'
    | 'transport';
  name: string;
  message: string;
  stack?: string;
}
export interface RawPreview {
  before: string;
  after: string;
  truncated: boolean;
  nearFirstChange: boolean;
}
export interface DiffStat {
  additions: number;
  deletions: number;
}
export interface PreparedSourceDiff {
  beforeLength: number;
  afterLength: number;
  fileDiff: FileDiffMetadata;
  stat: DiffStat;
}
export interface ComparisonInput {
  identity: string;
  before: string;
  after: string;
}
export interface DiffJob extends ComparisonInput {
  mode: DiffMode;
}
export type DiffReply =
  | {
      mode: 'rendered';
      ok: true;
      beforeDoc: JSONContent;
      afterDoc: JSONContent;
      changes: readonly SpanChange[];
      markChanges: readonly MarkChange[];
      stat: DiffStat | null;
    }
  | { mode: 'source'; ok: true; diff: PreparedSourceDiff }
  | {
      mode: DiffMode;
      ok: false;
      reason: WorkerFailureReason;
      diagnostic?: FailureDiagnostic;
      preview?: RawPreview;
    };
export type WorkerMessage = { kind: 'ready' } | DiffReply;

export const JOB_DEADLINE_MS = 2_500;
export const WORKER_STARTUP_DEADLINE_MS = 10_000;
export const SOURCE_INPUT_CEILING = 400_000;
export const SOURCE_ROW_CEILING = 6000;
export const SOURCE_COMPARISON_BUDGET = 2_100_000;
export const RAW_PREVIEW_CEILING = 20_000;
export const PREVIEW_INPUT_CEILING = 4_000_000;
export const MAIN_PREVIEW_SCAN_CEILING = 100_000;
export const RENDERED_NODE_CEILING = 12_000;

export const RENDERED_DIFF_SIZE_CEILING = 200_000;

export function acceptsRenderedInput(before: string, after: string): boolean {
  return before.length <= RENDERED_DIFF_SIZE_CEILING && after.length <= RENDERED_DIFF_SIZE_CEILING;
}

export function acceptsSourceInput(before: string, after: string): boolean {
  return before.length + after.length <= SOURCE_INPUT_CEILING;
}

export function failureDiagnostic(
  phase: FailureDiagnostic['phase'],
  error: unknown,
): FailureDiagnostic {
  return {
    phase,
    name: (error instanceof Error ? error.name : typeof error).slice(0, 200),
    message: (error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : String(error)
    ).slice(0, 2000),
    ...(error instanceof Error && error.stack ? { stack: error.stack.slice(0, 4000) } : {}),
  };
}

export function acceptsPreviewInput(before: string, after: string): boolean {
  return before.length + after.length <= PREVIEW_INPUT_CEILING;
}
