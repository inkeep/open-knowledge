import { addressForLog } from './app-windows/window-rule-listeners.ts';
import { logIpcError } from './ipc-log.ts';
import { openExternalFailureReason } from './shell-allowlist.ts';

export function logOpenExternalFailure(url: string, err: unknown): void {
  logIpcError({
    event: 'ipc.error',
    channel: 'ok:shell:open-external',
    handler: 'openClickedAddress',
    reason: openExternalFailureReason(err),
    details: { target: addressForLog(url) },
  });
}
