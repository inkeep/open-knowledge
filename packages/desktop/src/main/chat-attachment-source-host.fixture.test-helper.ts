import { open } from 'node:fs/promises';
import { setupAttachmentSourceHost } from '../utility/chat-attachment-source-host.ts';

const STOPS_ANSWERING = '.stuck';

function requestedPath(data: unknown): string | undefined {
  if (typeof data !== 'object' || data === null || !('path' in data)) return undefined;
  return typeof data.path === 'string' ? data.path : undefined;
}

async function holdOn(fifo: string): Promise<void> {
  const held = await open(fifo, 'r');
  await held.read(Buffer.alloc(1), 0, 1, null);
}

process.on('disconnect', () => process.kill(process.pid, 'SIGKILL'));

setupAttachmentSourceHost({
  on: (_event, handler) =>
    process.on('message', (data: unknown) => {
      const path = requestedPath(data);
      if (path?.endsWith(STOPS_ANSWERING)) {
        void holdOn(`${path}.fifo`);
        return;
      }
      handler({ data });
    }),
  postMessage: (value) => process.send?.(value),
});
