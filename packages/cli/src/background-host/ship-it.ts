import type { DesktopProduct } from '@inkeep/openknowledge-core';

export interface LaunchctlPrint {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export const LAUNCHCTL_TIMEOUT_MS = 5_000;
export const LAUNCHCTL_NO_SUCH_DOMAIN = 112;
const LAUNCHCTL_NO_SUCH_SERVICE = 113;
const SHIPIT_INSTALLING_STATES: ReadonlySet<string> = new Set(['running', 'spawn scheduled']);

export type ShipItJob =
  | { readonly kind: 'installing' }
  | { readonly kind: 'idle' }
  | { readonly kind: 'unreadable'; readonly code: number; readonly stderr: string }
  | { readonly kind: 'unrecognized'; readonly state: string | null };

export function shipItTarget(product: Pick<DesktopProduct, 'appId'>, uid: number): string {
  return `gui/${uid}/${product.appId}.ShipIt`;
}

export function readShipItJob(result: LaunchctlPrint): ShipItJob {
  if (result.code === LAUNCHCTL_NO_SUCH_DOMAIN || result.code === LAUNCHCTL_NO_SUCH_SERVICE)
    return { kind: 'idle' };
  if (result.code !== 0) return { kind: 'unreadable', code: result.code, stderr: result.stderr };
  const state = /^\tstate = (.+)$/m.exec(result.stdout)?.[1];
  if (state !== undefined && SHIPIT_INSTALLING_STATES.has(state)) return { kind: 'installing' };
  return state === 'not running'
    ? { kind: 'idle' }
    : { kind: 'unrecognized', state: state ?? null };
}
