import type { ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import type { ReactNode } from 'react';
import { staleSentence } from './summary';

export function StaleSettingsNotice({ info }: { info: ThreadInfo }): ReactNode {
  const stale = info.newChatSettingsStale ?? [];
  if (stale.length === 0) return null;
  return (
    <div
      className="flex flex-col gap-0.5 border-t bg-muted/40 px-3 py-1.5 text-muted-foreground text-xs"
      data-testid="agent-thread-new-chat-stale"
    >
      {stale.map((item) => (
        <p key={item.kind === 'config-option' ? `option:${item.optionId}` : item.kind}>
          {staleSentence(info.agent.name, item)}
        </p>
      ))}
    </div>
  );
}
