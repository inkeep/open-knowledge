import {
  getLogger,
  incrementRebuildQuarantine,
  incrementRebuildRefusal,
  QuarantinedDocumentError,
  type RebuildRefusalReason,
} from '@inkeep/openknowledge-server/storage-runtime';
import type {
  RebuildGuardDocState,
  RebuildGuardStore,
  RebuildRestartCause,
} from '../db/contract.ts';

export type RebuildCaller =
  | 'search-projection'
  | 'mirror-lagging'
  | 'mirror-wait'
  | 'link-backfill'
  | 'keyframe'
  | 'lagging-head-read'
  | 'stored-head-read'
  | 'open'
  | 'history-read'
  | 'stored-state-read'
  | 'migration-restore'
  | 'comment-anchor';

export type RebuildReleaseOutcome = 'done' | 'threw';

type RebuildBusyCause = 'lock-timeout' | 'flush-timeout' | 'marker-write-failed' | 'flush-failed';

type RebuildRefusal =
  | { readonly reason: 'quarantined' }
  | { readonly reason: 'busy'; readonly cause: RebuildBusyCause; readonly error?: unknown };

export interface RebuildRequest {
  readonly caller: RebuildCaller;
  readonly docId: string;
  readonly epoch: string;
  readonly storedBytes: number;
}

export interface RebuildSpan {
  readonly kind: 'watched';
  readonly release: (outcome: RebuildReleaseOutcome) => void;
}

export type RebuildAdmission =
  | { readonly kind: 'unwatched' }
  | RebuildSpan
  | { readonly kind: 'refused'; readonly reason: RebuildRefusalReason };

export type RebuildCheck = Pick<RebuildRequest, 'caller' | 'docId' | 'epoch'>;

export interface RebuildGuard {
  check(request: RebuildCheck): RebuildRefusalReason | undefined;
  admit(request: RebuildRequest): Promise<RebuildAdmission>;
  recover(cause: RebuildRestartCause): void;
  forget(docId: string): void;
}

export const REBUILD_WATCH_BYTES = 1024 * 1024;
export const REBUILD_QUARANTINE_STRIKES = 2;
export const REBUILD_LOCK_TIMEOUT_MS = 10_000;
export const REBUILD_FLUSH_TIMEOUT_MS = 10_000;

export class RebuildRefusedError extends Error {
  readonly reason: RebuildRefusalReason;
  readonly caller: RebuildCaller;
  readonly docId: string;
  constructor(reason: RebuildRefusalReason, request: Pick<RebuildRequest, 'caller' | 'docId'>) {
    super(`Rebuild of ${request.docId} refused for ${request.caller}: ${reason}`);
    this.name = 'RebuildRefusedError';
    this.reason = reason;
    this.caller = request.caller;
    this.docId = request.docId;
  }
}

export function assertNotQuarantined(guard: RebuildGuard | undefined, request: RebuildCheck): void {
  if (guard?.check(request) !== undefined) throw new QuarantinedDocumentError();
}

export interface RebuildGuardLog {
  warn(fields: Record<string, unknown>, message: string): void;
}

export interface RebuildGuardOptions {
  readonly store: RebuildGuardStore;
  readonly flush: (writeMarker: () => void) => Promise<void>;
  readonly instance: string;
  readonly now?: () => number;
  readonly log?: RebuildGuardLog;
  readonly watchBytes?: number;
  readonly lockTimeoutMs?: number;
  readonly flushTimeoutMs?: number;
}

interface LiveSpan {
  readonly docId: string;
  readonly epoch: string;
  holders: number;
  live: boolean;
  readonly flushed: Promise<RebuildRefusal | undefined>;
  readonly finish: () => void;
}

const STRIKES_ON = {
  'first-recorded-start': true,
  'new-version': false,
  'reset-with-sockets': true,
  'hibernation-wake': false,
  'idle-restart': true,
  unrecorded: true,
} as const satisfies Record<RebuildRestartCause, boolean>;

function withinMs<T>(
  promise: Promise<T>,
  ms: number,
): Promise<{ ok: true; value: T } | { ok: false }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<{ ok: false }>((resolve) => {
    timer = setTimeout(() => resolve({ ok: false }), ms);
  });
  return Promise.race([promise.then((value) => ({ ok: true as const, value })), timeout]).finally(
    () => clearTimeout(timer),
  );
}

export function createRebuildGuard(options: RebuildGuardOptions): RebuildGuard {
  const {
    store,
    flush,
    instance,
    now = Date.now,
    log = getLogger('sqlite-storage:rebuild-guard'),
    watchBytes = REBUILD_WATCH_BYTES,
    lockTimeoutMs = REBUILD_LOCK_TIMEOUT_MS,
    flushTimeoutMs = REBUILD_FLUSH_TIMEOUT_MS,
  } = options;
  const spans = new Map<string, LiveSpan>();
  let lock: Promise<void> = Promise.resolve();

  const quarantined = (docId: string, epoch: string): boolean =>
    store.readDoc(docId, epoch)?.quarantinedAt !== undefined;

  const logRefusal = (
    request: RebuildCheck & { readonly storedBytes?: number },
    refusal: RebuildRefusal,
  ): void => {
    incrementRebuildRefusal();
    log.warn(
      {
        event: 'rebuild.refused',
        docId: request.docId,
        epoch: request.epoch,
        caller: request.caller,
        ...(request.storedBytes === undefined ? {} : { storedBytes: request.storedBytes }),
        reason: refusal.reason,
        ...(refusal.reason === 'busy' ? { cause: refusal.cause } : {}),
        ...(refusal.reason === 'busy' && refusal.error !== undefined ? { err: refusal.error } : {}),
      },
      'Rebuild refused',
    );
  };

  const refuse = (request: RebuildRequest, refusal: RebuildRefusal): RebuildAdmission => {
    logRefusal(request, refusal);
    return { kind: 'refused', reason: refusal.reason };
  };

  const settle = (request: RebuildRequest, outcome: RebuildReleaseOutcome): void => {
    if (outcome !== 'done') return;
    const state = store.readDoc(request.docId, request.epoch);
    if (state === undefined || (state.strikes[request.caller] ?? 0) === 0) return;
    const { [request.caller]: _cleared, ...strikes } = state.strikes;
    store.writeDoc(request.docId, request.epoch, { ...state, strikes });
  };

  const spanOf = (span: LiveSpan, request: RebuildRequest): RebuildSpan => {
    let released = false;
    return {
      kind: 'watched',
      release: (outcome) => {
        if (released) return;
        released = true;
        try {
          settle(request, outcome);
        } finally {
          span.holders -= 1;
          if (span.holders === 0) span.finish();
        }
      },
    };
  };

  const join = async (span: LiveSpan, request: RebuildRequest): Promise<RebuildAdmission> => {
    span.holders += 1;
    const joined = spanOf(span, request);
    const refusal = await span.flushed;
    if (refusal === undefined) return joined;
    joined.release('threw');
    return refuse(request, refusal);
  };

  return {
    check(request) {
      if (!quarantined(request.docId, request.epoch)) return undefined;
      logRefusal(request, { reason: 'quarantined' });
      return 'quarantined';
    },

    async admit(request) {
      if (quarantined(request.docId, request.epoch))
        return refuse(request, { reason: 'quarantined' });
      if (request.storedBytes < watchBytes) return { kind: 'unwatched' };
      const key = `${request.docId}\u0000${request.epoch}`;
      const pending = spans.get(key);
      if (pending !== undefined) return join(pending, request);

      const slot = Promise.withResolvers<void>();
      const previous = lock;
      lock = slot.promise;
      let markerWritten = false;
      const flushedSignal = Promise.withResolvers<RebuildRefusal | undefined>();
      const span: LiveSpan = {
        docId: request.docId,
        epoch: request.epoch,
        holders: 1,
        live: true,
        flushed: flushedSignal.promise,
        finish: () => {
          if (!span.live) return;
          span.live = false;
          spans.delete(key);
          try {
            if (markerWritten) store.deleteMarker();
          } finally {
            void previous.then(slot.resolve);
          }
        },
      };
      spans.set(key, span);
      const owner = spanOf(span, request);

      const prepare = async (): Promise<RebuildRefusal | undefined> => {
        if (!(await withinMs(previous, lockTimeoutMs)).ok)
          return { reason: 'busy', cause: 'lock-timeout' };
        if (quarantined(request.docId, request.epoch)) return { reason: 'quarantined' };
        let writeError: unknown;
        const writeMarker = () => {
          if (!span.live) return;
          try {
            store.writeMarker({
              docId: request.docId,
              epoch: request.epoch,
              caller: request.caller,
              storedBytes: request.storedBytes,
              startedAt: now(),
              instance,
            });
            markerWritten = true;
          } catch (error) {
            writeError = error;
          }
        };
        if (!(await withinMs(flush(writeMarker), flushTimeoutMs)).ok)
          return { reason: 'busy', cause: 'flush-timeout' };
        if (!markerWritten)
          return { reason: 'busy', cause: 'marker-write-failed', error: writeError };
        return undefined;
      };

      let refusal: RebuildRefusal | undefined;
      try {
        refusal = await prepare();
      } catch (error) {
        flushedSignal.resolve({ reason: 'busy', cause: 'flush-failed', error });
        owner.release('threw');
        throw error;
      }
      flushedSignal.resolve(refusal);
      if (refusal === undefined) return owner;
      owner.release('threw');
      return refuse(request, refusal);
    },

    recover(cause) {
      const marker = store.readMarker();
      if (marker === undefined) return;
      store.deleteMarker();
      if (!STRIKES_ON[cause]) return;
      const state: RebuildGuardDocState = store.readDoc(marker.docId, marker.epoch) ?? {
        strikes: {},
        lastCaller: marker.caller,
        lastStoredBytes: marker.storedBytes,
      };
      const strikes = (state.strikes[marker.caller] ?? 0) + 1;
      const quarantine = state.quarantinedAt === undefined && strikes >= REBUILD_QUARANTINE_STRIKES;
      const next: RebuildGuardDocState = {
        ...state,
        strikes: { ...state.strikes, [marker.caller]: strikes },
        lastCaller: marker.caller,
        lastStoredBytes: marker.storedBytes,
        ...(quarantine ? { quarantinedAt: now() } : {}),
      };
      store.writeDoc(marker.docId, marker.epoch, next);
      const fields = {
        docId: marker.docId,
        epoch: marker.epoch,
        caller: marker.caller,
        storedBytes: marker.storedBytes,
        strikes,
        restartCause: cause,
        markerInstance: marker.instance,
      };
      log.warn({ event: 'rebuild.strike', ...fields }, 'Rebuild crashed the brain object');
      if (!quarantine) return;
      incrementRebuildQuarantine();
      log.warn(
        { event: 'rebuild.quarantined', ...fields },
        'Document quarantined after repeated rebuild crashes',
      );
    },

    forget(docId) {
      store.deleteDoc(docId);
    },
  };
}

export async function runInSpan<T>(span: RebuildSpan, body: () => Promise<T>): Promise<T> {
  try {
    const value = await body();
    span.release('done');
    return value;
  } catch (error) {
    span.release('threw');
    throw error;
  }
}

export async function withRebuildGuard<T>(
  guard: RebuildGuard | undefined,
  request: RebuildRequest,
  body: () => Promise<T>,
): Promise<T> {
  if (guard === undefined) return body();
  const admission = await guard.admit(request);
  if (admission.kind === 'refused') throw new RebuildRefusedError(admission.reason, request);
  if (admission.kind === 'unwatched') return body();
  return runInSpan(admission, body);
}

export function checkRebuildGuard(guard: RebuildGuard | undefined, request: RebuildCheck): void {
  const reason = guard?.check(request);
  if (reason !== undefined) throw new RebuildRefusedError(reason, request);
}

export interface GuardedRebuildTarget {
  readonly caller: RebuildCaller;
  readonly docId: string;
  readonly epoch: string;
  readonly readStoredBytes: () => Promise<number>;
}

export async function guardRebuild<T>(
  guard: RebuildGuard | undefined,
  target: GuardedRebuildTarget,
  body: () => Promise<T>,
): Promise<T> {
  if (guard === undefined) return body();
  checkRebuildGuard(guard, target);
  return withRebuildGuard(
    guard,
    {
      caller: target.caller,
      docId: target.docId,
      epoch: target.epoch,
      storedBytes: await target.readStoredBytes(),
    },
    body,
  );
}
