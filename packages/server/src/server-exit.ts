export const DESTROY_STEP_TIMEOUT_MS = Number(process.env.OK_DESTROY_STEP_TIMEOUT_MS) || 5000;

export type ServerExitReason =
  | 'external-signal'
  | 'folder-gone'
  | 'idle-shutdown'
  | 'parent-exit'
  | 'retire'
  | 'unspecified';

export interface ServerExitDetail {
  signal?: NodeJS.Signals;
}
