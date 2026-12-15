import type { DesktopLogger } from './desktop-logger.ts';

export type ShutdownLatchReason = 'before-quit' | 'prepare-for-relaunch' | 'before-quit-for-update';

export type QuitCancelSource =
  | 'person-stayed'
  | 'question-withdrawn'
  | 'page-refused-unload'
  | 'uninstall-window'
  | 'update-quit-postponed';

export interface ShutdownLatchesDeps {
  captureRestoreSnapshot(reason: ShutdownLatchReason): void;
  discardRestoreSnapshot(): void;
  focusTrackingResumed(): void;
  logger: Pick<DesktopLogger, 'info'>;
}

export function createShutdownLatches(deps: ShutdownLatchesDeps) {
  let latchedFor: ShutdownLatchReason | null = null;

  return {
    latch(reason: ShutdownLatchReason): void {
      if (latchedFor !== null) return;
      latchedFor = reason;
      deps.logger.info({ reason }, 'project focus tracking frozen for shutdown');
      deps.captureRestoreSnapshot(reason);
    },
    release(source: QuitCancelSource): void {
      if (latchedFor === null) return;
      const reason = latchedFor;
      latchedFor = null;
      deps.discardRestoreSnapshot();
      deps.logger.info({ reason, source }, 'project focus tracking resumed after a cancelled quit');
      deps.focusTrackingResumed();
    },
    latched(): boolean {
      return latchedFor !== null;
    },
  };
}
