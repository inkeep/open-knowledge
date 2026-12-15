import type { ThreadInstallFailureReason } from '@inkeep/openknowledge-core/acp/thread-protocol';
import type { AgentLaunchError, isAgentInstallFailure } from './launch.ts';
import type { ThreadOpError } from './thread-manager.ts';

declare const LaunchError: typeof AgentLaunchError;
declare const OpError: typeof ThreadOpError;
declare const isInstallFailure: typeof isAgentInstallFailure;

export const installFailureNamesItsReason = new LaunchError('install-failed', 'download failed', {
  installReason: 'download-failed',
});

// @ts-expect-error an install failure names why it failed
export const installFailureWithoutReason = new LaunchError('install-failed', 'install failed');

export const otherLaunchFailuresNameNoInstallReason = new LaunchError(
  'command-not-found',
  'npx was not found',
  // @ts-expect-error only an install failure carries an install reason
  { installReason: 'download-failed' },
);

export const installOpErrorCarriesItsReason = new OpError('install-failed', 'install failed', {
  installReason: 'checksum-mismatch',
});

export const otherOpErrorsCarryNoInstallReason = new OpError(
  'spawn-failed',
  'the agent failed to start',
  // @ts-expect-error only an install failure carries an install reason
  { installReason: 'checksum-mismatch' },
);

// @ts-expect-error an install failure names why it failed
export const installOpErrorWithoutReason = new OpError('install-failed', 'install failed');

export function installFailureReasonOf(err: AgentLaunchError): ThreadInstallFailureReason | null {
  return isInstallFailure(err) ? err.installReason : null;
}
