import type { ThreadRefusalReason } from '@inkeep/openknowledge-core/acp/thread-protocol';
import { t } from '@lingui/core/macro';
import { agentHostUnavailable } from '@/lib/acp/agent-host';

export function threadChannelUnavailableCopy(): string {
  if (agentHostUnavailable()) return t`The agent service didn't start. Retry, or restart the app.`;
  return t`Couldn't connect to the agent service. Make sure the OpenKnowledge server is running and up to date (restart it if it was already running), then try again.`;
}

export function threadChannelDroppedCopy(): string {
  return t`The connection to the agent service dropped before an answer came back. If nothing changes, try again.`;
}

export function threadRefusalCopy(reason: ThreadRefusalReason, agentName: string): string {
  switch (reason) {
    case 'closing':
      return t`This chat is closing.`;
    case 'archived':
      return t`This chat is closed. Resume it to continue.`;
    case 'not-archived':
      return t`This chat is already open.`;
    case 'resuming':
      return t`This chat is still resuming. Try again in a moment.`;
    case 'retrying':
      return t`${agentName} is starting over. Try again once it's ready.`;
    case 'signing-in':
      return t`A sign-in is still in progress. Try again once it finishes.`;
    case 'no-session':
      return t`${agentName} isn't ready for messages yet.`;
    case 'not-failed':
      return t`${agentName} is already running, so there's nothing to retry.`;
    case 'not-awaiting-sign-in':
      return t`${agentName} isn't waiting for a sign-in.`;
    case 'queue-full':
      return t`Too many messages are already waiting. Let ${agentName} catch up first.`;
    case 'closed-during-operation':
      return t`The chat was closed before this finished.`;
    case 'restarted-during-sign-in':
      return t`${agentName} restarted during the sign-in. Sign in again.`;
    default:
      return reason satisfies never;
  }
}
