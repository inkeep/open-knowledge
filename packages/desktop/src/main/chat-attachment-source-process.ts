import {
  type AttachmentSourceCommand,
  type AttachmentSourceMessage,
  AttachmentSourceMessageSchema,
} from '../shared/chat-attachment-source-protocol.ts';
import {
  AttachmentRefusal,
  type AttachmentSources,
  type RefusalDetail,
  type SourceDigests,
  type SourceNotes,
  type SourceProgress,
  type SourceRequest,
} from './chat-attachment-source.ts';
import { errnoCode } from './errno-code.ts';

export interface ProcessAttachmentSources extends AttachmentSources {
  dispose(): Promise<void>;
}

export interface AttachmentSourceProcess {
  readonly pid: number | undefined;
  postMessage(message: AttachmentSourceCommand): void;
  on(event: 'spawn', listener: () => void): unknown;
  on(event: 'message', listener: (message: unknown) => void): unknown;
  on(event: 'exit', listener: (code: number | null) => void): unknown;
  on(event: 'error', listener: (type: string, location: string) => void): unknown;
}

type ReadOutcome = { readonly digests: SourceDigests } | { readonly error: unknown };

interface PendingRead {
  readonly id: number;
  readonly request: SourceRequest;
  readonly progress: SourceProgress;
  readonly notes: SourceNotes;
  readonly settle: (outcome: ReadOutcome) => void;
}

interface Helper {
  readonly process: AttachmentSourceProcess;
  ready: boolean;
  read: PendingRead | undefined;
  settled: boolean;
  reported: boolean;
  retiring: boolean;
  signalOnSpawn: boolean;
  timer: ReturnType<typeof setTimeout> | undefined;
}

interface SourceReaderLog {
  warn(fields: Record<string, unknown>, message: string): void;
  error(fields: Record<string, unknown>, message: string): void;
}

type Refused = Extract<AttachmentSourceMessage, { refusal: unknown }>['refusal'];

const SOURCE_READER_START_DEADLINE_MS = 10_000;
const SOURCE_READER_RELEASE_DEADLINE_MS = 10_000;
const SOURCE_READER_STOP_GRACE_MS = 2_000;

const stopped = () => new AttachmentRefusal('cancelled', { cause: 'source-reader-stopped' });

function refusalDetail(refused: Refused): RefusalDetail {
  if (!('cause' in refused)) return { code: refused.code };
  return refused.code === undefined
    ? { cause: refused.cause }
    : { cause: refused.cause, code: refused.code };
}

export function createProcessAttachmentSources(options: {
  readonly fork: () => AttachmentSourceProcess;
  readonly kill?: (pid: number, signal: NodeJS.Signals) => void;
  readonly log?: SourceReaderLog;
  readonly startDeadlineMs?: number;
  readonly releaseDeadlineMs?: number;
  readonly stopGraceMs?: number;
  readonly disposeDeadlineMs?: number;
}): ProcessAttachmentSources {
  const kill = options.kill ?? ((pid, signal) => process.kill(pid, signal));
  const startDeadlineMs = options.startDeadlineMs ?? SOURCE_READER_START_DEADLINE_MS;
  const releaseDeadlineMs = options.releaseDeadlineMs ?? SOURCE_READER_RELEASE_DEADLINE_MS;
  const stopGraceMs = options.stopGraceMs ?? SOURCE_READER_STOP_GRACE_MS;
  const disposeDeadlineMs = options.disposeDeadlineMs ?? 2 * stopGraceMs;
  const helpers = new Set<Helper>();
  let idle: Helper | undefined;
  let nextId = 0;
  let disposed = false;
  let disposal: PromiseWithResolvers<void> | undefined;
  let disposeDeadline: ReturnType<typeof setTimeout> | undefined;

  const answer = (helper: Helper, outcome: ReadOutcome): void => {
    if (helper.read === undefined || helper.settled) return;
    helper.settled = true;
    helper.read.settle(outcome);
  };

  const signal = (helper: Helper): void => {
    if (!helpers.has(helper)) return;
    const { pid } = helper.process;
    if (pid === undefined) {
      helper.signalOnSpawn = true;
      return;
    }
    try {
      kill(pid, 'SIGKILL');
    } catch (error) {
      const code = errnoCode(error) ?? 'unknown';
      if (code !== 'ESRCH')
        options.log?.warn(
          { kind: 'storage-failed', cause: 'source-reader-stop-failed', code, pid },
          'chat attachment source reader could not be stopped',
        );
    }
  };

  const retire = (helper: Helper): void => {
    if (helper.retiring) return;
    helper.retiring = true;
    if (idle === helper) idle = undefined;
    clearTimeout(helper.timer);
    if (helper.ready) helper.process.postMessage({ stop: true });
    helper.timer = setTimeout(() => signal(helper), stopGraceMs);
  };

  const stop = (helper: Helper, error: unknown): void => {
    answer(helper, { error });
    retire(helper);
  };

  const awaitRelease = (helper: Helper): void => {
    clearTimeout(helper.timer);
    helper.timer = setTimeout(() => {
      options.log?.warn(
        {
          kind: 'storage-failed',
          cause: 'source-reader-release-timeout',
          deadlineMs: releaseDeadlineMs,
        },
        'chat attachment source reader did not release its file in time',
      );
      retire(helper);
    }, releaseDeadlineMs);
  };

  const dispatch = (helper: Helper): void => {
    const read = helper.read;
    if (read === undefined) return;
    read.progress.inspect();
    helper.process.postMessage({ id: read.id, ...read.request });
  };

  const release = (helper: Helper, code: string | undefined): void => {
    if (helper.retiring) return;
    clearTimeout(helper.timer);
    if (code !== undefined)
      helper.read?.notes.closeFailed(Object.assign(new Error('source not closed'), { code }));
    helper.read = undefined;
    helper.settled = false;
    helper.reported = false;
    if (disposed || idle !== undefined) retire(helper);
    else idle = helper;
  };

  const receive = (helper: Helper, message: unknown): void => {
    if (!helpers.has(helper)) return;
    const parsed = AttachmentSourceMessageSchema.safeParse(message);
    if (!parsed.success) {
      stop(helper, new AttachmentRefusal('storage-failed', { cause: 'source-reader-malformed' }));
      return;
    }
    const data = parsed.data;
    if ('ready' in data) {
      if (helper.retiring) {
        helper.process.postMessage({ stop: true });
        return;
      }
      clearTimeout(helper.timer);
      helper.ready = true;
      dispatch(helper);
      return;
    }
    const read = helper.read;
    if (read === undefined || data.id !== read.id) return;
    if ('released' in data) {
      release(helper, data.code);
      return;
    }
    if (helper.reported || helper.retiring) return;
    if ('phase' in data) read.progress.transfer(data.phase);
    else if ('moved' in data) read.progress.moved();
    else if ('unbound' in data) read.progress.unbound();
    else if ('settled' in data) read.progress.settle();
    else if ('unmarked' in data) read.notes.unmarked(data.unmarked);
    else {
      helper.reported = true;
      answer(
        helper,
        data.ok
          ? { digests: { original: data.original, copied: data.copied } }
          : 'refusal' in data
            ? { error: new AttachmentRefusal(data.refusal.reason, refusalDetail(data.refusal)) }
            : {
                error: Object.assign(
                  new Error(data.failure.message),
                  data.failure.code === undefined ? {} : { code: data.failure.code },
                ),
              },
      );
      awaitRelease(helper);
    }
  };

  const start = (): Helper => {
    const helper: Helper = {
      process: options.fork(),
      ready: false,
      read: undefined,
      settled: false,
      reported: false,
      retiring: false,
      signalOnSpawn: false,
      timer: undefined,
    };
    helpers.add(helper);
    helper.timer = setTimeout(
      () =>
        stop(helper, new AttachmentRefusal('storage-failed', { cause: 'source-reader-unready' })),
      startDeadlineMs,
    );
    helper.process.on('spawn', () => {
      if (helper.signalOnSpawn) signal(helper);
    });
    helper.process.on('message', (message) => receive(helper, message));
    helper.process.on('error', (type, location) => {
      options.log?.error(
        { event: 'chat-attachments.source-reader.error', err: { type, location } },
        'Chat attachment source reader reported a fatal error',
      );
    });
    helper.process.on('exit', (code) => {
      if (!helpers.delete(helper)) return;
      clearTimeout(helper.timer);
      if (idle === helper) idle = undefined;
      answer(helper, {
        error: new AttachmentRefusal('storage-failed', {
          cause: 'source-reader-exited',
          code: `exit-${code ?? 'signal'}`,
        }),
      });
      if (disposal !== undefined && helpers.size === 0) {
        clearTimeout(disposeDeadline);
        disposal.resolve();
      }
    });
    return helper;
  };

  return {
    read(request, progress, notes) {
      return new Promise<SourceDigests>((resolve, reject) => {
        if (disposed) throw stopped();
        const helper = idle ?? start();
        if (idle === helper) idle = undefined;
        nextId += 1;
        const read: PendingRead = {
          id: nextId,
          request,
          progress,
          notes,
          settle: (outcome) =>
            'digests' in outcome ? resolve(outcome.digests) : reject(outcome.error),
        };
        helper.read = read;
        progress.signal.addEventListener(
          'abort',
          () => {
            if (helper.read === read && !helper.settled) stop(helper, progress.signal.reason);
          },
          { once: true },
        );
        if (helper.ready) dispatch(helper);
      });
    },
    dispose() {
      disposed = true;
      for (const helper of helpers) {
        if (helper.retiring) signal(helper);
        stop(helper, stopped());
      }
      if (disposal !== undefined) return disposal.promise;
      const waiting = Promise.withResolvers<void>();
      disposal = waiting;
      if (helpers.size === 0) {
        waiting.resolve();
        return waiting.promise;
      }
      disposeDeadline = setTimeout(() => {
        options.log?.warn(
          {
            kind: 'storage-failed',
            cause: 'source-reader-dispose-timeout',
            deadlineMs: disposeDeadlineMs,
            running: helpers.size,
          },
          'chat attachment source readers had not exited by the dispose deadline',
        );
        waiting.resolve();
      }, disposeDeadlineMs);
      return waiting.promise;
    },
  };
}
