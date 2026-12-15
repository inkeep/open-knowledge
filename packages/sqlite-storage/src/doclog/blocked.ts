import { getLogger } from '@inkeep/openknowledge-server/storage-core';
import type { LogBlockCause } from './log-state.ts';

const log = getLogger('sqlite-storage:doclog');

export const LOG_BLOCKED_EVENT = 'doclog.blocked';

export interface LogBlockReport {
  readonly docId: string;
  readonly epoch: string;
  readonly cause: Exclude<LogBlockCause, 'gap'>;
  readonly detail: string;
  readonly from?: number;
  readonly through?: number;
  readonly stateBytes?: number;
  readonly limitBytes?: number;
  readonly unfinishedStarts?: number;
  readonly errors?: number;
}

export function reportLogBlocked(report: LogBlockReport): void {
  log.error({ event: LOG_BLOCKED_EVENT, ...report }, 'document log is blocked from sealing');
}
