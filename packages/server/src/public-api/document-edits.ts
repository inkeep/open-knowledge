import { createHash } from 'node:crypto';
import { causeOf, writeSummaryFilledIn } from '@inkeep/openknowledge-core/public-api';
import { ORPCError } from '@orpc/server';
import { AgentSessionCapacityError, DocumentClosingError } from '../agent-sessions.ts';
import { BrainOperationError } from '../brain-operation-error.ts';
import { agentWriteProblem } from '../brain-responses.ts';
import { ResidentLimitError } from '../resident-limit.ts';
import { WRITE_TIMEOUT_MS } from './boundary.ts';
import { lostWriteAnswer } from './handler.ts';
import {
  createKeyedChangeLedger,
  KEYED_CHANGE_ANSWER_BUDGET,
  KEYED_CHANGE_ANSWER_BUDGET_PER_CALLER,
  KEYED_CHANGE_INTERRUPTED,
  KEYED_CHANGE_KEY_REUSED,
  KEYED_CHANGE_KEYS_PER_BRAIN,
  KEYED_CHANGE_KEYS_PER_CALLER,
  KEYED_CHANGE_WINDOW_MS,
  type KeyedChangeLedger,
  type KeyedChangeRecord,
  storedAnswerBytes,
} from './keyed-changes.ts';
import type { OperationContext } from './operations.ts';

interface DetachedFailure {
  readonly code: string;
  readonly message: string;
  readonly data?: unknown;
}

export type DocumentEditAnswerLimit = 'caller-answers' | 'project-answers';
export type DocumentEditLimit = 'caller-keys' | 'project-keys' | DocumentEditAnswerLimit;

interface DroppedEditAnswer {
  readonly answerLength: number;
  readonly projectBudget: number;
  readonly callerBudget: number;
  readonly over: readonly DocumentEditAnswerLimit[];
  readonly reportedCommit: boolean;
}

export interface DocumentEditRefusals {
  readonly reused: (message: string) => unknown;
  readonly full: (limit: DocumentEditLimit, message: string, retryAfterSeconds: number) => unknown;
  readonly forgotten: (answer: DroppedEditAnswer) => void;
  readonly replayed: (error: unknown) => unknown;
}

export type DocumentEditReplay = 'applied' | 'replayed';

export class ForgottenAnswerError extends Error {
  readonly reportedCommit: boolean;

  constructor(reportedCommit: boolean) {
    super('The answer was too large to remember.');
    this.name = 'ForgottenAnswerError';
    this.reportedCommit = reportedCommit;
  }
}

const RUNNING_ANSWER_RESERVATION = 64 * 1024;
const RUNNING_RETRY_AFTER_SECONDS = WRITE_TIMEOUT_MS / 1000;

const IDEMPOTENCY_KEYS_FULL =
  'Too many of your keyed changes are remembered right now. Retry with the same key after `Retry-After`.';

const IDEMPOTENCY_BRAIN_KEYS_FULL =
  'This brain is remembering too many keyed edits right now. Retry with the same key after `Retry-After`.';

const IDEMPOTENCY_CALLER_ANSWERS_FULL =
  'Too many of your keyed answers are remembered right now. Retry with the same key after `Retry-After`.';

const IDEMPOTENCY_ANSWERS_FULL =
  'This brain is remembering too many keyed answers right now. Retry with the same key after `Retry-After`.';

const REFUSED_BEFORE_CHANGING: ReadonlySet<string> = new Set([
  'BAD_REQUEST',
  'FORBIDDEN',
  'NOT_FOUND',
  'CONFLICT',
  'PRECONDITION_FAILED',
]);

function refusesBeforeChanging(code: string): boolean {
  const status = causeOf(code)?.status;
  return REFUSED_BEFORE_CHANGING.has(code) || (status !== undefined && status < 500);
}

const prewriteRefusals = new WeakSet<ORPCError<string, unknown>>();

export function changedNothing(error: unknown): boolean {
  if (!(error instanceof ORPCError)) return false;
  const data: unknown = error.data;
  const committed =
    typeof data === 'object' && data !== null && 'committed' in data ? data.committed : undefined;
  if (committed !== undefined) return committed === false;
  if (typeof data === 'object' && data !== null && 'strandedDocs' in data) return false;
  return prewriteRefusals.has(error) || (error.defined && refusesBeforeChanging(error.code));
}

function detachedFailure(error: unknown): DetachedFailure {
  return error instanceof ORPCError
    ? {
        code: error.code,
        message: error.message,
        data: jsonSafe(error.data),
      }
    : {
        code: 'INTERNAL_SERVER_ERROR',
        message: error instanceof Error ? error.message : String(error),
      };
}

function claimsCommit(record: DetachedFailure): boolean {
  const { data } = record;
  return (
    typeof data === 'object' && data !== null && 'committed' in data && data.committed === true
  );
}

function jsonSafe(data: unknown): unknown {
  if (data === undefined) return undefined;
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(data);
  } catch {
    const committed =
      typeof data === 'object' && data !== null && 'committed' in data ? data.committed : undefined;
    return typeof committed === 'boolean' ? { committed } : undefined;
  }
  return serialized === undefined ? undefined : (JSON.parse(serialized) as unknown);
}

export function refusedBeforeWriting(error: unknown): unknown {
  if (error instanceof ORPCError && error.code !== 'INTERNAL_SERVER_ERROR') {
    if (error.data?.committed !== true) prewriteRefusals.add(error);
    return error;
  }
  const problem =
    error instanceof AgentSessionCapacityError ||
    error instanceof DocumentClosingError ||
    error instanceof ResidentLimitError
      ? agentWriteProblem(error, 'public-api')
      : undefined;
  if (problem === undefined) return error;
  const extensions = { ...problem.options?.extensions, committed: false };
  return new BrainOperationError(
    { ...problem, options: { ...problem.options, extensions } },
    { cause: error },
  );
}

export type DocumentEditIdempotency = ReturnType<typeof createDocumentEditIdempotency>;

export function createDocumentEditIdempotency(
  options: {
    readonly ledger?: KeyedChangeLedger;
    readonly capacity?: number;
    readonly now?: () => number;
    readonly capacityPerCaller?: number;
    readonly answerBudget?: number;
    readonly answerBudgetPerCaller?: number;
    readonly runningReservation?: number;
  } = {},
) {
  const now = options.now ?? (() => performance.now());
  const ledger = options.ledger ?? createKeyedChangeLedger();
  const brainCapacity = options.capacity ?? KEYED_CHANGE_KEYS_PER_BRAIN;
  const capacity = options.capacityPerCaller ?? KEYED_CHANGE_KEYS_PER_CALLER;
  const answerBudget = options.answerBudget ?? KEYED_CHANGE_ANSWER_BUDGET;
  const callerBudget = options.answerBudgetPerCaller ?? KEYED_CHANGE_ANSWER_BUDGET_PER_CALLER;
  const reservation = options.runningReservation ?? RUNNING_ANSWER_RESERVATION;
  const running = new WeakMap<KeyedChangeRecord, Promise<unknown>>();
  const usage = (entries: Iterable<KeyedChangeRecord>, at: number, exclude?: KeyedChangeRecord) => {
    let count = 0;
    let bytes = 0;
    let firstExpiry = Infinity;
    let firstAnswerExpiry = Infinity;
    let applying = false;
    for (const record of entries) {
      if (record === exclude) continue;
      count++;
      firstExpiry = Math.min(firstExpiry, record.expiresAt);
      if (record.state === 'running' && running.has(record)) {
        applying = true;
        bytes += reservation;
      } else if (record.state === 'answered') {
        const size = storedAnswerBytes(record);
        bytes += size;
        if (size > 0) firstAnswerExpiry = Math.min(firstAnswerExpiry, record.expiresAt);
      }
    }
    const secondsUntil = (expiry: number) =>
      Math.max(1, Math.min(3600, Math.ceil((expiry - at) / 1000)));
    return {
      count,
      bytes,
      keyDelay: secondsUntil(firstExpiry),
      answerDelay: applying ? RUNNING_RETRY_AFTER_SECONDS : secondsUntil(firstAnswerExpiry),
    };
  };
  return {
    async run<T>(
      edit: {
        readonly kind: string;
        readonly idempotencyKey: string | undefined;
        readonly request: unknown;
        readonly context: OperationContext;
        readonly session?: string;
      },
      refusals: DocumentEditRefusals,
      apply: () => Promise<T>,
    ): Promise<{ readonly answer: T; readonly replay: DocumentEditReplay }> {
      const { kind, idempotencyKey, request, context, session } = edit;
      if (idempotencyKey === undefined) return { answer: await apply(), replay: 'applied' };
      const at = now();
      ledger.forgetExpired(at);
      const caller = context.actor.actor.id;
      const fingerprint = createHash('sha256')
        .update(JSON.stringify([kind, request, context.agent?.session ?? session ?? null]))
        .digest('base64url');
      const earlier = ledger.read(caller, idempotencyKey);
      if (earlier !== undefined) {
        if (earlier.fingerprint !== fingerprint) throw refusals.reused(KEYED_CHANGE_KEY_REUSED);
        if (earlier.state === 'running') {
          const pending = running.get(earlier);
          if (pending === undefined)
            throw refusals.replayed(lostWriteAnswer(KEYED_CHANGE_INTERRUPTED));
          try {
            return { answer: (await pending) as T, replay: 'replayed' };
          } catch (error) {
            throw refusals.replayed(error);
          }
        }
        if (earlier.state === 'unremembered')
          throw refusals.replayed(new ForgottenAnswerError(earlier.reportedCommit === true));
        if (earlier.failed) {
          const failure = JSON.parse(earlier.answer) as DetachedFailure;
          throw refusals.replayed(
            new ORPCError(failure.code, { message: failure.message, data: failure.data }),
          );
        }
        return {
          answer: (earlier.answer === ''
            ? undefined
            : writeSummaryFilledIn(JSON.parse(earlier.answer))) as T,
          replay: 'replayed',
        };
      }
      const held = usage(ledger.callerRecords(caller), at);
      if (held.count >= capacity)
        throw refusals.full('caller-keys', IDEMPOTENCY_KEYS_FULL, held.keyDelay);
      if (held.bytes + reservation > callerBudget)
        throw refusals.full('caller-answers', IDEMPOTENCY_CALLER_ANSWERS_FULL, held.answerDelay);
      const total = usage(ledger.records(), at);
      if (total.count >= brainCapacity)
        throw refusals.full('project-keys', IDEMPOTENCY_BRAIN_KEYS_FULL, total.keyDelay);
      if (total.bytes + reservation > answerBudget)
        throw refusals.full('project-answers', IDEMPOTENCY_ANSWERS_FULL, total.answerDelay);

      const expiresAt = at + KEYED_CHANGE_WINDOW_MS;
      const record: KeyedChangeRecord = { state: 'running', fingerprint, expiresAt };
      ledger.write(caller, idempotencyKey, record);
      const remember = (value: T | undefined, failure?: DetachedFailure) => {
        if (ledger.read(caller, idempotencyKey) !== record) return;
        try {
          const answer = JSON.stringify(failure ?? value) ?? '';
          const answerLength = Buffer.byteLength(answer);
          const over: DocumentEditAnswerLimit[] = [];
          if (usage(ledger.records(), at, record).bytes + answerLength > answerBudget)
            over.push('project-answers');
          if (usage(ledger.callerRecords(caller), at, record).bytes + answerLength > callerBudget)
            over.push('caller-answers');
          if (over.length === 0) {
            ledger.write(caller, idempotencyKey, {
              state: 'answered',
              fingerprint,
              expiresAt,
              answer,
              ...(failure === undefined ? {} : { failed: true }),
            });
            return;
          }
          const reportedCommit = failure === undefined || claimsCommit(failure);
          ledger.write(caller, idempotencyKey, {
            state: 'unremembered',
            fingerprint,
            expiresAt,
            ...(reportedCommit ? { reportedCommit: true } : {}),
          });
          refusals.forgotten({
            answerLength,
            projectBudget: answerBudget,
            callerBudget,
            over,
            reportedCommit,
          });
        } catch (error) {
          throw lostWriteAnswer(KEYED_CHANGE_INTERRUPTED, error);
        }
      };
      const execute = async () => {
        let value: T;
        try {
          value = await apply();
        } catch (error) {
          if (ledger.read(caller, idempotencyKey) === record && changedNothing(error))
            ledger.forget(caller, idempotencyKey);
          else remember(undefined, detachedFailure(error));
          throw error;
        }
        remember(value);
        return value;
      };
      const pending = execute();
      running.set(record, pending);
      try {
        return { answer: await pending, replay: 'applied' };
      } finally {
        running.delete(record);
      }
    },
  };
}
