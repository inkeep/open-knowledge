import type { BrokenLinkReason } from '../schemas/api/agent-write.ts';

export type LocalTargetKind = 'document' | 'file' | 'unknown';

export type LocalTargetRole = 'link' | 'image';

export type LocalTargetSourceForm =
  | 'markdown-inline'
  | 'markdown-reference'
  | 'html-img'
  | 'wiki-link'
  | 'wiki-embed';

export type LocalTargetResolutionMethod =
  | 'source-relative'
  | 'root-relative'
  | 'tolerant'
  | 'basename'
  | 'none';

export interface LocalTargetDiagnosticEvidence extends Record<string, unknown> {
  href: string;
  targetKind: LocalTargetKind;
  role: LocalTargetRole;
  sourceForm: LocalTargetSourceForm;
  resolvedTarget: string | null;
  reason: BrokenLinkReason;
  resolutionMethod: LocalTargetResolutionMethod;
  fallbackTarget: string | null;
  definition?: {
    [key: string]: unknown;
    line: number;
    label: string;
  };
}
