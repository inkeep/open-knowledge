import { SlidePreviewError } from '@inkeep/openknowledge-core/slides-preview';
import {
  type SlideAdmissionRequest,
  SlideAdmissionResponseSchema,
} from '../../shared/slide-admission-protocol.ts';
import { getLogger } from '../desktop-logger.ts';
import {
  admitDeckEnvelope,
  type DeckAdmission,
  type DeckSource,
  deckAdmissionError,
  deckReferences,
} from './admission.ts';

export interface SlideAdmissionProcess {
  postMessage(message: SlideAdmissionRequest): void;
  on(event: 'message', listener: (message: unknown) => void): unknown;
  on(event: 'exit', listener: (code: number | null) => void): unknown;
  on(event: 'error', listener: (type: string, location: string) => void): unknown;
  kill(): boolean;
}

interface Helper {
  readonly process: SlideAdmissionProcess;
  ready: boolean;
}

interface Pending {
  readonly id: number;
  readonly source: DeckSource;
  readonly resolve: (source: DeckSource) => void;
  readonly reject: (error: unknown) => void;
  timer: ReturnType<typeof setTimeout>;
  dispatched: boolean;
}

const SLIDE_ADMISSION_DEADLINE_MS = 10_000;
const SLIDE_ADMISSION_START_DEADLINE_MS = 30_000;
const SLIDE_ADMISSION_CRASH_LIMIT = 2;
const SLIDE_ADMISSION_CRASH_MEMORY = 64;

function revisionKey(source: DeckSource): string {
  return JSON.stringify([source.projectId, source.docId, source.epoch, source.seq]);
}

function freeze(source: DeckSource): DeckSource {
  for (const asset of source.assets) {
    Object.freeze(asset.references);
    Object.freeze(asset);
  }
  Object.freeze(source.assets);
  return Object.freeze(source);
}

export function createProcessDeckAdmission(options: {
  readonly fork: () => SlideAdmissionProcess;
  readonly deadlineMs?: number;
  readonly startDeadlineMs?: number;
}): DeckAdmission {
  const log = getLogger('cloud-slides');
  const deadlineMs = options.deadlineMs ?? SLIDE_ADMISSION_DEADLINE_MS;
  const startDeadlineMs = options.startDeadlineMs ?? SLIDE_ADMISSION_START_DEADLINE_MS;
  const admitted = new WeakSet<object>();
  const inflight = new Map<object, Promise<DeckSource>>();
  const crashes = new Map<string, number>();
  let helper: Helper | undefined;
  let pending: Pending | undefined;
  let queue: Promise<unknown> = Promise.resolve();
  let nextId = 0;
  let disposed = false;

  const context = (current: Pending | undefined) =>
    current ? { docId: current.source.docId, requestId: current.id } : {};

  const settle = (): Pending | undefined => {
    const current = pending;
    pending = undefined;
    if (current) clearTimeout(current.timer);
    return current;
  };

  const stopHelper = (): void => {
    const running = helper;
    helper = undefined;
    running?.process.kill();
  };

  const dispatch = (running: Helper, current: Pending): void => {
    clearTimeout(current.timer);
    current.timer = setTimeout(() => {
      if (pending !== current) return;
      log.warn(
        { event: 'cloud.slides.admission.deadline', deadlineMs, ...context(current) },
        'Deck admission timed out',
      );
      settle();
      stopHelper();
      current.reject(deckAdmissionError({ code: 'limit' }, false));
    }, deadlineMs);
    current.dispatched = true;
    running.process.postMessage({
      id: current.id,
      content: current.source.content,
      references: deckReferences(current.source),
    });
  };

  const startHelper = (): Helper => {
    const running: Helper = { process: options.fork(), ready: false };
    running.process.on('message', (message) => {
      if (helper !== running) return;
      const parsed = SlideAdmissionResponseSchema.safeParse(message);
      if (!parsed.success) {
        log.error(
          { event: 'cloud.slides.admission.malformed', err: parsed.error, ...context(pending) },
          'Deck admission helper sent a malformed reply',
        );
        stopHelper();
        settle()?.reject(new SlidePreviewError({ code: 'runtime' }, true));
        return;
      }
      const response = parsed.data;
      if ('ready' in response) {
        running.ready = true;
        if (pending) dispatch(running, pending);
        return;
      }
      if (pending === undefined || response.id !== pending.id) return;
      const current = settle();
      if (current === undefined) return;
      if (response.ok) {
        crashes.delete(revisionKey(current.source));
        const source = freeze(current.source);
        admitted.add(source);
        current.resolve(source);
      } else if ('diagnostic' in response) {
        current.reject(deckAdmissionError(response.diagnostic, response.retryable));
      } else {
        const cause = new Error(response.message);
        if (response.stack) cause.stack = response.stack;
        log.error(
          { event: 'cloud.slides.admission.failed', err: cause, ...context(current) },
          'Deck admission failed unexpectedly',
        );
        const failure = new SlidePreviewError({ code: 'runtime' }, false);
        failure.cause = cause;
        current.reject(failure);
      }
    });
    running.process.on('exit', (code) => {
      if (helper !== running) return;
      helper = undefined;
      const current = settle();
      const checking = current?.dispatched === true;
      let crashCount = 0;
      if (current && checking) {
        const key = revisionKey(current.source);
        crashCount = (crashes.get(key) ?? 0) + 1;
        crashes.delete(key);
        crashes.set(key, crashCount);
        if (crashes.size > SLIDE_ADMISSION_CRASH_MEMORY) {
          const oldest = crashes.keys().next().value;
          if (oldest !== undefined) crashes.delete(oldest);
        }
      }
      log.warn(
        {
          event: 'cloud.slides.admission.exited',
          code,
          ready: running.ready,
          pending: current !== undefined,
          checking,
          crashCount,
          ...context(current),
        },
        'Deck admission helper exited',
      );
      current?.reject(
        new SlidePreviewError({ code: 'runtime' }, crashCount < SLIDE_ADMISSION_CRASH_LIMIT),
      );
    });
    running.process.on('error', (type, location) => {
      log.error(
        {
          event: 'cloud.slides.admission.error',
          err: { type, location },
          ready: running.ready,
          ...context(helper === running ? pending : undefined),
        },
        'Deck admission helper reported a fatal error',
      );
    });
    helper = running;
    return running;
  };

  const admitInChild = (source: DeckSource): Promise<DeckSource> =>
    new Promise((resolve, reject) => {
      if (disposed) {
        reject(new SlidePreviewError({ code: 'runtime' }, true));
        return;
      }
      const running = helper ?? startHelper();
      const current: Pending = {
        id: ++nextId,
        source,
        resolve,
        reject,
        timer: setTimeout(() => {
          if (pending !== current) return;
          log.warn(
            {
              event: 'cloud.slides.admission.start.timeout',
              deadlineMs: startDeadlineMs,
              ready: running.ready,
              ...context(current),
            },
            'Deck admission helper did not start',
          );
          settle();
          stopHelper();
          reject(new SlidePreviewError({ code: 'runtime' }, true));
        }, startDeadlineMs),
        dispatched: false,
      };
      pending = current;
      if (!running.ready) return;
      try {
        dispatch(running, current);
      } catch (error) {
        settle();
        throw error;
      }
    });

  return {
    admit(input) {
      if (typeof input === 'object' && input !== null) {
        if (admitted.has(input)) return Promise.resolve(input as DeckSource);
        const shared = inflight.get(input);
        if (shared) return shared;
      }
      let source: DeckSource;
      try {
        source = admitDeckEnvelope(input);
      } catch (error) {
        return Promise.reject(error);
      }
      const result = queue.then(() => admitInChild(source));
      queue = result.catch(() => undefined);
      if (typeof input === 'object' && input !== null) {
        inflight.set(input, result);
        const forget = () => inflight.delete(input);
        result.then(forget, forget);
      }
      return result;
    },
    dispose() {
      disposed = true;
      stopHelper();
      settle()?.reject(new SlidePreviewError({ code: 'runtime' }, true));
    },
  };
}
