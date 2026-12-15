import type { CloudBrainDestination } from '@inkeep/openknowledge-core';
import type { OkDeepLinkPayload } from '@inkeep/openknowledge-core/desktop-bridge';

export function destinationDeepLink(
  destination: CloudBrainDestination,
  cloudBrainUrl?: string,
): OkDeepLinkPayload {
  const brain = cloudBrainUrl === undefined ? {} : { cloudProjectUrl: cloudBrainUrl };
  if (destination.agentSession !== undefined) {
    return { kind: 'agent-session', agentSession: destination.agentSession, ...brain };
  }
  if (destination.thread !== undefined) {
    return { kind: 'thread', thread: destination.thread, ...brain };
  }
  return {
    kind: 'doc',
    path: destination.path,
    ...(destination.anchor === undefined ? {} : { anchor: destination.anchor }),
    ...brain,
  };
}
