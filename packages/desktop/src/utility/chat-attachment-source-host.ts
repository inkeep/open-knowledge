import { excludeWorkingDirectoryFromProgramLookup } from '@inkeep/openknowledge-core/util/windows-program-lookup';
import {
  AttachmentRefusal,
  readAttachmentSource,
  type SourceProgress,
} from '../main/chat-attachment-source.ts';
import { errnoCode } from '../main/errno-code.ts';
import {
  AttachmentSourceCommandSchema,
  type AttachmentSourceMessage,
  type AttachmentSourceRequest,
} from '../shared/chat-attachment-source-protocol.ts';

const MOVED_INTERVAL_MS = 100;

export interface AttachmentSourceParentPort {
  on(event: 'message', handler: (event: { data: unknown }) => void): void;
  postMessage(value: AttachmentSourceMessage): void;
}

type ReadSource = typeof readAttachmentSource;

function refusedAnswer(id: number, error: unknown): AttachmentSourceMessage {
  if (error instanceof AttachmentRefusal)
    return { id, ok: false, refusal: { reason: error.reason, ...error.detail } };
  const message = error instanceof Error ? error.message : String(error);
  const code = errnoCode(error);
  return { id, ok: false, failure: code === undefined ? { message } : { message, code } };
}

async function serve(
  port: AttachmentSourceParentPort,
  request: AttachmentSourceRequest,
  signal: AbortSignal,
  read: ReadSource,
): Promise<void> {
  const { id } = request;
  let movedAt = Number.NEGATIVE_INFINITY;
  const progress: SourceProgress = {
    signal,
    inspect() {},
    transfer: (phase) => port.postMessage({ id, phase }),
    moved() {
      const at = performance.now();
      if (at - movedAt < MOVED_INTERVAL_MS) return;
      movedAt = at;
      port.postMessage({ id, moved: true });
    },
    unbound: () => port.postMessage({ id, unbound: true }),
    settle: () => port.postMessage({ id, settled: true }),
    wait: (ms) => new Promise((resume) => setTimeout(resume, ms)),
  };
  const { result, released } = read(request, progress, (unmarked) =>
    port.postMessage({ id, unmarked }),
  );
  port.postMessage(
    await result.then(
      ({ original, copied }): AttachmentSourceMessage => ({ id, ok: true, original, copied }),
      (error: unknown) => refusedAnswer(id, error),
    ),
  );
  const { closeError } = await released;
  port.postMessage(
    closeError === undefined
      ? { id, released: true }
      : { id, released: true, code: errnoCode(closeError) ?? 'unknown' },
  );
}

export function setupAttachmentSourceHost(
  port: AttachmentSourceParentPort,
  read: ReadSource = readAttachmentSource,
  stopSelf: () => void = () => process.kill(process.pid, 'SIGKILL'),
): void {
  const reads = new Set<AbortController>();
  port.on('message', (event) => {
    const command = AttachmentSourceCommandSchema.parse(event.data);
    if ('stop' in command) {
      for (const abandoned of reads)
        abandoned.abort(new AttachmentRefusal('unresponsive', { cause: 'abandoned' }));
      stopSelf();
      return;
    }
    const abandoned = new AbortController();
    reads.add(abandoned);
    void serve(port, command, abandoned.signal, read).finally(() => reads.delete(abandoned));
  });
  port.postMessage({ ready: true });
}

const parentPort = (process as NodeJS.Process & { parentPort?: AttachmentSourceParentPort })
  .parentPort;
if (parentPort) {
  excludeWorkingDirectoryFromProgramLookup();
  setupAttachmentSourceHost(parentPort);
}
