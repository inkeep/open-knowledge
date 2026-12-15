import { currentDesktopProduct } from '@inkeep/openknowledge-core/constants/product';
import type { BackgroundHostStatus } from '@inkeep/openknowledge-core/desktop-bridge';
import {
  type BrainServerReady,
  type BrainServerStartFailure,
  CANCEL_BRAIN_SERVER_START_REQUEST,
  type CancelBrainServerStartReply,
  CancelBrainServerStartReplySchema,
  type ControlClient,
  ControlError,
  type ControlErrorCode,
  LEAVE_BRAIN_SERVER_START_REQUEST,
  type LeaveBrainServerStartReply,
  LeaveBrainServerStartReplySchema,
  LOCATE_BRAIN_REQUEST,
  type LocateBrainReply,
  readLocateBrainReply,
  readStartBrainServerReply,
  START_BRAIN_SERVER_REQUEST,
  type StartBrainServerProgress,
  StartBrainServerProgressSchema,
  type StartBrainServerReply,
  type StartBrainServerRequest,
} from '@inkeep/openknowledge-core/server';
import type { Counter, Histogram, Meter } from '@opentelemetry/api';
import type { DesktopLogger } from '../../desktop-logger.ts';

export type BrainServerControl = Pick<ControlClient, 'request' | 'onClose'>;

export type BrainServerConnection =
  | { readonly kind: 'connected'; readonly control: BrainServerControl }
  | {
      readonly kind: 'unavailable';
      readonly status: BackgroundHostStatus;
      readonly message: string;
    };

export type BrainServerClientFailure =
  | {
      readonly kind: 'background-unavailable';
      readonly message: string;
      readonly status: BackgroundHostStatus;
    }
  | { readonly kind: 'background-disconnected'; readonly message: string }
  | { readonly kind: 'background-outdated'; readonly message: string }
  | {
      readonly kind: 'background-refused';
      readonly message: string;
      readonly code: ControlErrorCode;
    }
  | { readonly kind: 'reply-unreadable'; readonly message: string };

export type BrainServerFailure = BrainServerStartFailure | BrainServerClientFailure;

export type BrainServerStartResult =
  | BrainServerReady
  | { readonly kind: 'failed'; readonly failure: BrainServerFailure };

type Answered<Reply> =
  | Reply
  | { readonly kind: 'failed'; readonly failure: BrainServerClientFailure };

type Asked<Reply> =
  | { readonly kind: 'answered'; readonly reply: Reply }
  | {
      readonly kind: 'failed';
      readonly failure: BrainServerClientFailure;
      readonly cause?: unknown;
    };

export type BrainServerCancelResult = Answered<CancelBrainServerStartReply>;
export type BrainServerLeaveResult = Answered<LeaveBrainServerStartReply>;
export type BrainLocationResult = Answered<LocateBrainReply>;

export type BrainServerImportProgress = Readonly<StartBrainServerProgress>;

export interface BrainServerClient {
  start(
    request: StartBrainServerRequest,
    options?: { readonly onImportProgress?: (progress: BrainServerImportProgress) => void },
  ): Promise<BrainServerStartResult>;
  cancel(waiterId: string): Promise<BrainServerCancelResult>;
  leave(waiterId: string): Promise<BrainServerLeaveResult>;
  locate(brainId: string): Promise<BrainLocationResult>;
}

export interface BrainServerClientDeps {
  readonly connect: () => Promise<BrainServerConnection>;
  readonly logger: Pick<DesktopLogger, 'info' | 'warn'>;
  readonly meter: () => Pick<Meter, 'createCounter' | 'createHistogram'>;
  readonly now?: () => number;
}

const DISCONNECTED_MESSAGE =
  'The background process stopped before the brain finished opening. Try opening it again.';
const restartStep = () =>
  `Quit ${currentDesktopProduct().productName}, open it again, and try again.`;
const outdatedMessage = () =>
  `The background process running now is too old to open brains. ${restartStep()}`;
const unreadableMessage = () =>
  `The background process sent a reply this app can't read. ${restartStep()}`;
const CANCELED_BEFORE_SENT_MESSAGE = 'Opening the brain was canceled.';

const OUTCOME = 'ok.project_server.outcome';
const STORAGE = 'ok.project_server.storage';
const FAILURE_KIND = 'ok.project_server.failure_kind';
const WAIT_PHASE = 'ok.project_server.wait_phase';
const BACKGROUND_STATUS = 'ok.project_server.background_status';
const WAIT_BUCKETS_MS = [
  10, 50, 100, 250, 500, 1_000, 2_500, 5_000, 10_000, 15_000, 30_000, 60_000, 120_000,
];

interface BrainServerInstruments {
  readonly starts: Counter;
  readonly failures: Counter;
  readonly waitMs: Histogram;
}

function createInstruments(
  meter: Pick<Meter, 'createCounter' | 'createHistogram'>,
): BrainServerInstruments {
  return {
    starts: meter.createCounter('ok.project_server.starts', {
      description: 'Project server start-or-reuse requests the app sent, by outcome and storage',
    }),
    failures: meter.createCounter('ok.project_server.failures', {
      description: 'Project server start-or-reuse requests that failed, by failure kind',
    }),
    waitMs: meter.createHistogram('ok.project_server.wait_ms', {
      description:
        'How long an open waited, split into reaching the background process and the start itself',
      unit: 'ms',
      advice: { explicitBucketBoundaries: WAIT_BUCKETS_MS },
    }),
  };
}

interface PendingStart {
  readonly waiterId: string;
  readonly abandon: () => void;
  abandoned: boolean;
  left: boolean;
  ending: boolean;
  sentOn: BrainServerControl | null;
}

interface StartWaits {
  readonly backgroundMs: number;
  readonly startMs: number | null;
}

function targetForLog({ target }: StartBrainServerRequest) {
  return target.kind === 'folder' ? { kind: target.kind, folder: target.folder } : target;
}

function storageOf(
  request: StartBrainServerRequest,
  result: BrainServerStartResult,
): BrainServerReady['storage'] | null {
  if (result.kind === 'ready') return result.storage;
  return request.target.kind === 'id' ? null : request.target.kind;
}

export function createBrainServerClient(deps: BrainServerClientDeps): BrainServerClient {
  const now = deps.now ?? (() => performance.now());
  const pending = new Set<PendingStart>();
  const watched = new WeakSet<BrainServerControl>();
  const closed = new WeakSet<BrainServerControl>();
  let instruments: BrainServerInstruments | null = null;
  const metrics = () => {
    instruments ??= createInstruments(deps.meter());
    return instruments;
  };

  const watchClose = (control: BrainServerControl) => {
    if (watched.has(control)) return;
    watched.add(control);
    control.onClose(() => closed.add(control));
  };

  const failureFromRejection = (
    error: unknown,
    control: BrainServerControl,
  ): BrainServerClientFailure => {
    if (closed.has(control) || !(error instanceof ControlError))
      return { kind: 'background-disconnected', message: DISCONNECTED_MESSAGE };
    if (error.code === 'unsupported')
      return { kind: 'background-outdated', message: outdatedMessage() };
    return { kind: 'background-refused', code: error.code, message: error.message };
  };

  const ask = async <Reply>(
    control: BrainServerControl,
    kind: string,
    params: Record<string, unknown>,
    read: (reply: unknown) => Reply,
  ): Promise<Asked<Reply>> => {
    let reply: unknown;
    try {
      reply = await control.request(kind, params);
    } catch (error) {
      return { kind: 'failed', failure: failureFromRejection(error, control), cause: error };
    }
    try {
      return { kind: 'answered', reply: read(reply) };
    } catch (error) {
      return {
        kind: 'failed',
        failure: { kind: 'reply-unreadable', message: unreadableMessage() },
        cause: error,
      };
    }
  };

  const answer = <Reply extends { readonly kind: string }>(
    asked: Asked<Reply>,
    fields: Readonly<Record<string, unknown>>,
    message: string,
  ): Answered<Reply> => {
    if (asked.kind === 'answered') {
      deps.logger.info({ ...fields, result: asked.reply.kind }, message);
      return asked.reply;
    }
    const { failure, cause } = asked;
    deps.logger.warn(
      {
        ...fields,
        result: failure.kind,
        failure,
        ...(cause === undefined ? {} : { err: cause }),
      },
      message,
    );
    return { kind: 'failed', failure };
  };

  const endWait = async <Reply>(
    waiterId: string,
    kind: string,
    read: (reply: unknown) => Reply,
    unsent: { readonly ended: NoInfer<Reply>; readonly notWaiting: NoInfer<Reply> },
  ): Promise<{ readonly asked: Asked<Reply>; readonly sent: boolean }> => {
    const attempts = [...pending].filter((attempt) => attempt.waiterId === waiterId);
    for (const attempt of attempts) {
      attempt.ending = true;
      if (attempt.sentOn !== null) continue;
      attempt.abandoned = true;
      attempt.abandon();
    }
    const control = attempts.find((attempt) => attempt.sentOn !== null)?.sentOn ?? null;
    if (control === null)
      return {
        asked: {
          kind: 'answered',
          reply: attempts.length === 0 ? unsent.notWaiting : unsent.ended,
        },
        sent: false,
      };
    return { asked: await ask(control, kind, { waiterId }, read), sent: true };
  };

  const importProgressOf =
    (
      request: StartBrainServerRequest,
      attempt: PendingStart,
      onImportProgress: (progress: BrainServerImportProgress) => void,
    ) =>
    (progress: unknown) => {
      if (attempt.ending) return;
      const read = StartBrainServerProgressSchema.safeParse(progress);
      if (read.success) {
        onImportProgress(read.data);
        return;
      }
      deps.logger.warn(
        {
          event: 'brain-server.start.progress-unreadable',
          target: targetForLog(request),
          waiterId: request.waiterId,
          err: read.error,
        },
        'skipped an import progress update this app cannot read; the project goes on opening',
      );
    };

  const settle = (
    request: StartBrainServerRequest,
    attempt: PendingStart,
    result: BrainServerStartResult,
    waits: StartWaits,
    cause?: unknown,
  ): BrainServerStartResult => {
    const left = attempt.left && result.kind === 'failed' && result.failure.kind === 'canceled';
    const outcome = result.kind === 'ready' ? result.outcome : left ? 'left' : 'failed';
    const storage = storageOf(request, result);
    const storageAttribute = storage === null ? {} : { [STORAGE]: storage };
    const { traceparent } = request.serverOptions;
    const trace = traceparent === undefined ? {} : { traceparent };
    const recorded = metrics();
    recorded.starts.add(1, { [OUTCOME]: outcome, ...storageAttribute });
    recorded.waitMs.record(waits.backgroundMs, { [WAIT_PHASE]: 'background', [OUTCOME]: outcome });
    if (waits.startMs !== null)
      recorded.waitMs.record(waits.startMs, { [WAIT_PHASE]: 'start', [OUTCOME]: outcome });
    if (result.kind === 'ready') {
      deps.logger.info(
        {
          event: 'brain-server.start.ready',
          target: targetForLog(request),
          waiterId: request.waiterId,
          outcome,
          storage: result.storage,
          pid: result.server.pid,
          port: result.server.port,
          lockDir: result.lockDir,
          waitedMs: result.waitedMs,
          ...waits,
          ...trace,
        },
        'the background process has the project server ready',
      );
      return result;
    }
    if (left) {
      const sent = attempt.sentOn !== null;
      deps.logger.info(
        {
          event: 'brain-server.start.left',
          target: targetForLog(request),
          waiterId: request.waiterId,
          sent,
          ...waits,
          ...trace,
        },
        sent
          ? 'the window stopped waiting on the project server start, which goes on'
          : 'the window stopped waiting before the project server start was sent, so none began',
      );
      return result;
    }
    const { failure } = result;
    recorded.failures.add(1, {
      [FAILURE_KIND]: failure.kind,
      ...storageAttribute,
      ...(failure.kind === 'background-unavailable' ? { [BACKGROUND_STATUS]: failure.status } : {}),
    });
    deps.logger[failure.kind === 'canceled' ? 'info' : 'warn'](
      {
        event: 'brain-server.start.failed',
        target: targetForLog(request),
        waiterId: request.waiterId,
        failure,
        ...waits,
        ...trace,
        ...(cause === undefined ? {} : { err: cause }),
      },
      'the project server was not started or reused',
    );
    return result;
  };

  return {
    async start(request, options = {}) {
      const abandonment = Promise.withResolvers<'abandoned'>();
      const attempt: PendingStart = {
        waiterId: request.waiterId,
        abandon: () => abandonment.resolve('abandoned'),
        abandoned: false,
        left: false,
        ending: false,
        sentOn: null,
      };
      const { onImportProgress } = options;
      pending.add(attempt);
      try {
        const requestedAt = now();
        deps.logger.info(
          {
            event: 'brain-server.start.requested',
            target: targetForLog(request),
            mode: request.mode,
            waiterId: request.waiterId,
          },
          'asking the background process to start or reuse the project server',
        );
        const reached = await Promise.race([deps.connect(), abandonment.promise]);
        const backgroundMs = now() - requestedAt;
        if (reached === 'abandoned' || attempt.abandoned)
          return settle(
            request,
            attempt,
            {
              kind: 'failed',
              failure: { kind: 'canceled', message: CANCELED_BEFORE_SENT_MESSAGE },
            },
            { backgroundMs, startMs: null },
          );
        if (reached.kind === 'unavailable')
          return settle(
            request,
            attempt,
            {
              kind: 'failed',
              failure: {
                kind: 'background-unavailable',
                status: reached.status,
                message: reached.message,
              },
            },
            { backgroundMs, startMs: null },
          );
        const { control } = reached;
        watchClose(control);
        attempt.sentOn = control;
        const sentAt = now();
        let reply: unknown;
        try {
          reply = await control.request(START_BRAIN_SERVER_REQUEST, request, {
            onProgress: onImportProgress && importProgressOf(request, attempt, onImportProgress),
          });
        } catch (error) {
          return settle(
            request,
            attempt,
            { kind: 'failed', failure: failureFromRejection(error, control) },
            { backgroundMs, startMs: now() - sentAt },
            error,
          );
        }
        const waits = { backgroundMs, startMs: now() - sentAt };
        let read: StartBrainServerReply;
        try {
          read = readStartBrainServerReply(reply);
        } catch (error) {
          return settle(
            request,
            attempt,
            { kind: 'failed', failure: { kind: 'reply-unreadable', message: unreadableMessage() } },
            waits,
            error,
          );
        }
        return settle(request, attempt, read, waits);
      } finally {
        pending.delete(attempt);
      }
    },

    async cancel(waiterId) {
      const { asked, sent } = await endWait(
        waiterId,
        CANCEL_BRAIN_SERVER_START_REQUEST,
        (reply) => CancelBrainServerStartReplySchema.parse(reply),
        { ended: { kind: 'canceling' }, notWaiting: { kind: 'not-waiting' } },
      );
      return answer(
        asked,
        { event: 'brain-server.cancel', waiterId, sent },
        'asked to cancel a project server start',
      );
    },

    async leave(waiterId) {
      for (const attempt of pending) if (attempt.waiterId === waiterId) attempt.left = true;
      const { asked, sent } = await endWait(
        waiterId,
        LEAVE_BRAIN_SERVER_START_REQUEST,
        (reply) => LeaveBrainServerStartReplySchema.parse(reply),
        { ended: { kind: 'left' }, notWaiting: { kind: 'not-waiting' } },
      );
      return answer(
        asked,
        { event: 'brain-server.leave', waiterId, sent },
        'stopped waiting on a project server start without canceling it',
      );
    },

    async locate(brainId) {
      const reached = await deps.connect();
      let asked: Asked<LocateBrainReply>;
      if (reached.kind === 'unavailable') {
        asked = {
          kind: 'failed',
          failure: {
            kind: 'background-unavailable',
            status: reached.status,
            message: reached.message,
          },
        };
      } else {
        watchClose(reached.control);
        asked = await ask(
          reached.control,
          LOCATE_BRAIN_REQUEST,
          { projectId: brainId },
          readLocateBrainReply,
        );
      }
      return answer(
        asked,
        { event: 'brain-server.locate', projectId: brainId },
        'asked the background process where a project lives',
      );
    },
  };
}
