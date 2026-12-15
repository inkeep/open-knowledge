import {
  isThreadInstallFailureReason,
  type ThreadFailureDetail,
  type ThreadInstallFailureReason,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import { t } from '@lingui/core/macro';

export function threadInstallFailureCopy(
  reason: ThreadInstallFailureReason,
  agentName: string,
): string {
  switch (reason) {
    case 'download-failed':
      return t`${agentName} couldn't be downloaded. Check your internet connection and try again.`;
    case 'package-unavailable':
      return t`${agentName} couldn't be installed because the version it needs isn't available. Try again later. If it keeps failing, check your package manager's registry settings or wait for a new version of the agent.`;
    case 'release-too-new':
      return t`${agentName} couldn't be installed because your package manager's release-date policy doesn't allow its release yet. The policy is set in your package manager's configuration, such as npm's min-release-age or uv's exclude-newer. Try again later, once an allowed release is available.`;
    case 'not-approved':
      return t`${agentName} didn't start because running it without a published checksum wasn't approved. Try again to be asked again.`;
    case 'timed-out':
      return t`Installing ${agentName} took too long. Try again.`;
    case 'checksum-mismatch':
      return t`${agentName} wasn't installed because its download was damaged or didn't match the published file. Try again, or wait for a new version if it keeps failing.`;
    case 'archive-unusable':
      return t`${agentName} couldn't be installed because its download didn't contain a working program. Try again, or wait for a new version if it keeps failing.`;
    case 'disk-or-permission':
      return t`${agentName} couldn't be installed because its files couldn't be saved. Check free disk space and folder permissions.`;
    case 'runtime-unavailable':
      return t`${agentName} couldn't be installed because the Node.js or uv runtime it needs isn't working. Fix it as the error explains, then try again.`;
    case 'recent-failure':
      return t`${agentName} failed to install recently. Select Try again to download it again.`;
    case 'installer-error':
      return t`${agentName} couldn't be installed because the installer reported an error. Try again, and check the error if it keeps failing.`;
    default:
      return reason satisfies never;
  }
}

export function threadInstallFailureHeadline(
  failure: ThreadFailureDetail,
  agentName: string,
): string | null {
  return failure.reason === 'connect' && isThreadInstallFailureReason(failure.installReason)
    ? threadInstallFailureCopy(failure.installReason, agentName)
    : null;
}

export function sessionSetupExplanation(failure: ThreadFailureDetail | null): string | null {
  if (failure?.reason !== 'session-setup') return null;
  switch (failure.explanation) {
    case 'windows-runtime-omitted':
      return t`Your npm settings exclude the package Claude needs on Windows. Allow optional packages in npm or configure a working Claude executable, then try again.`;
    default:
      return null;
  }
}
