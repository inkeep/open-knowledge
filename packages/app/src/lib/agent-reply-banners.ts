import type { CC1AgentReplyPayload } from '@inkeep/openknowledge-core/schemas/cc1';
import type { OkDesktopNotificationShowRequest } from '@/lib/desktop-bridge-types';

interface AgentReplyBannerDeps {
  readonly notifications: { show(request: OkDesktopNotificationShowRequest): Promise<void> };
  readonly isFocused: () => boolean;
}

export function raiseAgentReplyBanner(
  reply: CC1AgentReplyPayload,
  deps: AgentReplyBannerDeps,
): void {
  if (deps.isFocused()) return;
  void deps.notifications.show({
    subject: `agent-reply:${reply.threadId}`,
    content: {
      kind: 'agent-reply',
      agentName: reply.agentName,
      title: reply.title,
      thread: reply.threadId,
    },
  });
}
