import type { ThreadStatus } from '@inkeep/openknowledge-core/acp/thread-protocol';
import type { AgentThreadClient } from '@/lib/acp/thread-client';

export function threadStatusReached(
  client: AgentThreadClient,
  threadId: string,
  status: ThreadStatus,
  signal: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const settle = (end: () => void) => {
      unsubscribe();
      signal.removeEventListener('abort', ended);
      end();
    };
    const check = () => {
      if (client.getThread(threadId)?.info.status === status) settle(resolve);
    };
    const ended = () =>
      settle(() => {
        const held = new Error(
          `Thread ${threadId} held status ${String(client.getThread(threadId)?.info.status)}, not ${status}, when the test ended`,
        );
        console.error(held.message);
        reject(held);
      });
    const unsubscribe = client.subscribe(check);
    signal.addEventListener('abort', ended);
    if (signal.aborted) ended();
    else check();
  });
}
