import { type AgentFlashEntry, evictStaleEntries } from '@inkeep/openknowledge-core';
import type * as Y from 'yjs';
import { withLiveAgentClientId } from './live-agent-client-id.ts';
import type { StagedWriteFlash } from './providers.ts';

export function publishAgentFlash(document: Y.Doc, entry: AgentFlashEntry): void {
  const activity = document.getMap('agent-flash');
  evictStaleEntries(activity);
  activity.set(entry.agentId, entry);
}

export function flashAgentWrite(
  document: Y.Doc,
  sourceBefore: string | undefined,
  flash: StagedWriteFlash | undefined,
): boolean {
  if (flash === undefined || document.getText('source').toString() === sourceBefore) return false;
  const entry: AgentFlashEntry = {
    agentId: flash.agentId,
    ...(flash.threadId === undefined ? {} : { threadId: flash.threadId }),
    ...(flash.principalId === undefined ? {} : { principalId: flash.principalId }),
    timestamp: Date.now(),
    type: 'replace',
    description: 'Edited',
  };
  withLiveAgentClientId(document, () => publishAgentFlash(document, entry));
  return true;
}
