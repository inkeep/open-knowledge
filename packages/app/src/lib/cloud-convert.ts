import type {
  CloudConvertInclude,
  CloudConvertPreview,
  CloudConvertStage,
} from '@/lib/desktop-bridge-types';

const CLOUD_BRAIN_NAME_MAX_LENGTH = 120;

export const CONVERT_STATUS_POLL_MS = 1_000;

export type CloudConvertReadyPreview = Extract<CloudConvertPreview, { ok: true }>;

export type CloudConvertPreviewFailureReason = Extract<
  CloudConvertPreview,
  { ok: false }
>['reason'];

export const CLOUD_CONVERT_INCLUDE_ALL: CloudConvertInclude = {
  history: true,
  comments: true,
  attachments: true,
  settings: true,
};

const TERMINAL_STAGES: ReadonlySet<CloudConvertStage> = new Set([
  'ready',
  'needs-attention',
  'stopped',
  'failed',
]);

export function isConvertStageTerminal(stage: CloudConvertStage): boolean {
  return TERMINAL_STAGES.has(stage);
}

export type CloudBrainNameProblem = 'empty' | 'too-long';

export function cloudBrainNameProblem(name: string): CloudBrainNameProblem | null {
  const trimmed = name.trim();
  if (trimmed.length === 0) return 'empty';
  if (trimmed.length > CLOUD_BRAIN_NAME_MAX_LENGTH) return 'too-long';
  return null;
}
