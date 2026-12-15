import { prepareSourceDiff } from '@/lib/diff-presentation/prepare-source-diff';
import type { DiffJob, DiffReply, WorkerMessage } from '@/lib/diff-presentation/protocol';

export class SourceDiffWorker {
  onmessage: ((event: MessageEvent<WorkerMessage>) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onmessageerror: (() => void) | null = null;
  private stopped = false;
  constructor() {
    queueMicrotask(() => {
      if (!this.stopped)
        this.onmessage?.({ data: { kind: 'ready' } } as MessageEvent<WorkerMessage>);
    });
  }
  postMessage(job: DiffJob) {
    queueMicrotask(() => {
      if (this.stopped) return;
      const diff = job.mode === 'source' ? prepareSourceDiff(job.before, job.after) : null;
      const reply: DiffReply =
        job.mode === 'source' && diff
          ? { mode: 'source', ok: true, diff }
          : { mode: job.mode, ok: false, reason: 'ceiling' };
      this.onmessage?.({ data: reply } as MessageEvent<WorkerMessage>);
    });
  }
  terminate() {
    this.stopped = true;
  }
}

export function sourceDiffFixture(before: string, after: string) {
  const diff = prepareSourceDiff(before, after);
  if (!diff) throw new Error('Source fixture exceeds comparison limits');
  return diff;
}
