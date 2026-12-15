import {
  type CommentOperation,
  type CommentThread,
  commentOperationTarget,
} from '@inkeep/openknowledge-core/comments-api';
import { isSameResourceId } from '@inkeep/openknowledge-core/resource-ids';
import { useEffect } from 'react';
import { isAppUpdateRequired } from '@/lib/app-update-required';
import {
  brainAccountChangePending,
  getBrainSessionRevision,
  registerBrainSessionRestore,
} from '@/lib/brain-session-ended';
import { type BrainRequestScope, takeBrainRequestScope } from '@/lib/public-api-client';
import { offlineWithoutServer, subscribeOfflineWithoutServer } from '@/lib/server-reachability';
import { subscribeSystemChannel, systemChannelState } from '@/lib/system-channel-liveness';
import {
  operationMayStartAgents,
  operationRequestsAgents,
  startRequestedCommentAgents,
} from './comment-agent-requests';
import {
  type CommentDraftChange,
  type CommentDraftSession,
  type CommentOutboxRecord,
  claimCommentOutbox,
  commentDraftStorageFailure,
  holdCommentOutbox,
  listCommentOutbox,
  openCommentDraftSession,
  readCommentOutboxHold,
  subscribeCommentDraftChanges,
  updateCommentOutbox,
} from './comment-draft-repository';
import {
  classifyOutboxRecord,
  messagesCarryPost,
  type OutboxCheck,
  type OutboxRecordEvent,
  type OutboxRecordTrigger,
  outboxRecordLabel,
  PARK_AFTER_ATTEMPTS,
  SIGNED_OUT_STATUS,
  stepOutboxRecord,
} from './machines/outbox-record-machine';
import {
  OUTBOX_CONNECTED,
  OUTBOX_SCHEDULER_IDLE,
  type OutboxConnection,
  type OutboxSchedulerEvent,
  type OutboxSchedulerEventKind,
  type OutboxSchedulerLabel,
  type OutboxSchedulerState,
  outboxDisconnected,
  outboxPassDelay,
  outboxReconnectAt,
  outboxRetryAt,
  outboxSchedulerLabel,
  stepOutboxScheduler,
} from './machines/outbox-scheduler-machine';
import { trackCommentsTransitions } from './machines/transition-telemetry';
import { reportOutboxRecordTransition } from './outbox-record-telemetry';
import { useCommentDraftScope } from './use-comment-draft';
import { canStartCommentAgents } from './use-mentionable-agents';
import {
  applyCommentOperation,
  type CommentsFailure,
  readCommentThread,
  readCommentThreadMessages,
} from './v1-client';
import { attachPendingCommentAnchor, releasePendingCommentAnchor } from './v1-lifecycle';
import {
  type CommentsSnapshot,
  currentCommentsScope,
  forgetPostedCommentThread,
  getLoadedCommentsScopes,
  refreshCommentThreads,
  showPostedCommentThread,
  subscribeToLoadedCommentsScopes,
} from './v1-store';

const CLAIM_LEASE_MS = 90_000;
const ANCHOR_HANDOFF_MS = 10_000;

function nextDelay(attempts: number): number {
  const ceiling = Math.min(60_000, 1000 * 2 ** Math.min(attempts, 6));
  return Math.ceil(ceiling / 2 + Math.random() * (ceiling / 2));
}

function storableTime(time: number): number {
  return Math.min(Number.MAX_SAFE_INTEGER, time);
}

const FINAL_REFUSALS: ReadonlySet<CommentsFailure['reason']> = new Set([
  'forbidden',
  'not-author',
  'not-found',
  'state-invalid',
  'invalid-request',
]);

type FailureOutcome = 'failed' | 'blocked' | 'retry' | 'disconnected';

function failureOutcome(result: CommentsFailure): FailureOutcome {
  if (result.source === 'client') {
    if (result.reason === 'unavailable') return 'disconnected';
    return result.reason === 'invalid-request' ? 'failed' : 'retry';
  }
  if (result.source !== 'api') return 'retry';
  if (result.reason === 'unauthenticated' || result.status === 429) return 'blocked';
  return FINAL_REFUSALS.has(result.reason) ? 'failed' : 'retry';
}

function deduplicatedByOperationId(operation: CommentOperation): boolean {
  return operation.kind === 'create' || operation.kind === 'reply';
}

function checkAfter(operation: CommentOperation, result: CommentsFailure): OutboxCheck | undefined {
  if (result.reason !== 'unconfirmed') return undefined;
  return deduplicatedByOperationId(operation) && result.source !== 'response'
    ? 'resend'
    : 'read-back';
}

function checkBeforeAttempt(record: CommentOutboxRecord): OutboxCheck | undefined {
  if (record.unconfirmed !== undefined) return record.unconfirmed;
  const sentByEarlierBuild =
    record.attemptMarkers !== true &&
    record.attempts > 0 &&
    !deduplicatedByOperationId(record.operation);
  return sentByEarlierBuild ? 'read-back' : undefined;
}

function pacedByServer(result: CommentsFailure): boolean {
  return result.retryAfterMs !== undefined || result.status === 429;
}

function inLoop(record: CommentOutboxRecord): boolean {
  const { kind } = classifyOutboxRecord(record);
  return kind === 'queued' || kind === 'sending' || kind === 'waiting' || kind === 'signed-out';
}

function signedOut(record: CommentOutboxRecord): boolean {
  return classifyOutboxRecord(record).kind === 'signed-out';
}

function pendingAnchor(
  record: CommentOutboxRecord,
): record is CommentOutboxRecord & { threadId: string } {
  const state = classifyOutboxRecord(record);
  return state.kind === 'posted' && state.awaiting === 'anchor-handoff' && state.threadId !== null;
}

function listedIn(record: CommentOutboxRecord, snapshot: CommentsSnapshot): boolean {
  const { operation, threadId } = record;
  if (threadId === null) return false;
  return snapshot.threads.some(
    (thread) =>
      isSameResourceId('commentThread', thread.id, threadId) &&
      (operation.kind === 'create' || messagesCarryPost(operation, thread.messages)),
  );
}

function heldAnswer(
  status: number | null,
  facts: {
    readonly check: OutboxCheck | undefined;
    readonly uncount: boolean;
    readonly at: number;
  },
): OutboxRecordEvent {
  return status === SIGNED_OUT_STATUS
    ? { kind: 'held-signed-out', ...facts }
    : { kind: 'held', ...facts, lastStatus: status };
}

function report(
  operationId: string,
  record: CommentOutboxRecord | null,
  trigger: OutboxRecordTrigger,
): void {
  reportOutboxRecordTransition(operationId, outboxRecordLabel(record, trigger), trigger);
}

function agentsCanStart(record: CommentOutboxRecord): boolean {
  return canStartCommentAgents() || !operationRequestsAgents(record.operation);
}

function sending(record: CommentOutboxRecord): boolean {
  return inLoop(record) && !signedOut(record) && agentsCanStart(record);
}

type Answer =
  | {
      readonly state: 'applied';
      readonly threadId: string;
      readonly created: CommentThread | null;
    }
  | { readonly state: 'absent' }
  | { readonly state: 'failed'; readonly failure: CommentsFailure };

async function send(operation: CommentOperation, scope: BrainRequestScope): Promise<Answer> {
  const result = await applyCommentOperation(operation, scope);
  return result.ok
    ? {
        state: 'applied',
        threadId: result.value.thread.id,
        created: result.value.kind === 'create' ? result.value.created : null,
      }
    : { state: 'failed', failure: result };
}

async function settle(operation: CommentOperation): Promise<Answer> {
  const { threadId, messageId } = commentOperationTarget(operation);
  const read = await readCommentThreadMessages(threadId);
  if (!read.ok) {
    return read.source === 'api' && read.reason === 'not-found'
      ? { state: 'absent' }
      : { state: 'failed', failure: read };
  }
  const applied = { state: 'applied', threadId: read.value.id, created: null } as const;
  if (operation.kind === 'create') return applied;
  const message = read.value.messages.find((candidate) =>
    isSameResourceId('commentMessage', candidate.id, messageId),
  );
  return message !== undefined &&
    (operation.kind === 'reply' || message.body === operation.payload.body)
    ? applied
    : { state: 'absent' };
}

async function startRequestedAgents(operation: CommentOperation, threadId: string): Promise<void> {
  if (!canStartCommentAgents() || !(await operationMayStartAgents(operation))) return;
  const read = await readCommentThread(threadId);
  if (read.ok)
    await startRequestedCommentAgents(read.value, commentOperationTarget(operation).messageId);
}

function dueEvent(): OutboxSchedulerEvent {
  if (isAppUpdateRequired()) return { kind: 'update-required' };
  if (offlineWithoutServer()) return { kind: 'gated', by: 'offline' };
  return brainAccountChangePending() ? { kind: 'gated', by: 'account-change' } : { kind: 'due' };
}

function movedRecord(
  outcome: ReturnType<typeof stepOutboxRecord>,
): CommentOutboxRecord | null | undefined {
  return outcome.step.kind === 'move' ? outcome.next : undefined;
}

export function CommentOutboxCoordinator() {
  'use no memo';
  const scope = useCommentDraftScope();
  useEffect(() => {
    if (!scope) return;
    let active = true;
    let scheduler: OutboxSchedulerState = OUTBOX_SCHEDULER_IDLE;
    const schedulerTelemetry = trackCommentsTransitions<
      OutboxSchedulerLabel,
      OutboxSchedulerEventKind
    >('outbox_scheduler', 'ready');
    let timer: { readonly id: number; readonly at: number } | null = null;
    let failedPasses = 0;
    let connection: OutboxConnection = OUTBOX_CONNECTED;
    const checking = new Set<string>();
    const checkBackoff = new Map<string, { readonly failures: number; readonly retryAt: number }>();
    const holder = crypto.randomUUID();
    const reported = new Set<string>();
    const shownThreads = new Set<string>();
    const halted = () => scheduler.kind === 'halted';
    const loadedScopes = () => getLoadedCommentsScopes(currentCommentsScope(null).workspaceId);
    const postedScopes = (record: CommentOutboxRecord) =>
      loadedScopes().filter((loaded) => loaded.docId === null || loaded.docId === record.docId);
    const pendingPosted = (record: CommentOutboxRecord) =>
      record.status === 'confirmed' &&
      record.parked === undefined &&
      !pendingAnchor(record) &&
      postedScopes(record).length > 0;
    let loadedScopeKey = JSON.stringify(loadedScopes());
    const claimedElsewhere = (record: CommentOutboxRecord, now: number) =>
      record.claim !== undefined && record.claim.holder !== holder && record.claim.until > now;
    const arm = (delay: number) => {
      if (!active || halted() || isAppUpdateRequired()) return;
      if (timer !== null) window.clearTimeout(timer.id);
      const id = window.setTimeout(() => {
        timer = null;
        if (active) dispatch(dueEvent());
      }, delay);
      timer = { id, at: Date.now() + delay };
    };
    const armNoLaterThan = (delay: number) => {
      if (timer === null || Date.now() + delay < timer.at) arm(delay);
    };
    const dispatch = (event: OutboxSchedulerEvent) => {
      const { step, next, effect } = stepOutboxScheduler(scheduler, event);
      if (step.kind !== 'move') return;
      scheduler = next;
      schedulerTelemetry.enter(outboxSchedulerLabel(next), event.kind);
      if (effect?.kind === 'arm') arm(effect.delay);
      else if (effect?.kind === 'start') void run(effect.force, effect.restored);
    };
    const reportFailure = (
      stage: string,
      error: unknown,
      check?: { readonly operationId: string; readonly kind: string; readonly failures: number },
    ) => {
      const failure = commentDraftStorageFailure(error);
      if (failure === null) {
        console.error(
          check === undefined
            ? '[comments] a pass over queued comments stopped on an unexpected error'
            : '[comments] checking a posted comment against its list failed',
          { stage, error, ...check },
        );
      } else {
        const key = `${stage}:${failure}`;
        if (!reported.has(key)) {
          reported.add(key);
          console.warn('[comments] queued comments could not be read or saved on this device', {
            stage,
            failure,
            ...check,
          });
        }
      }
    };
    const reconcilePosted = async (
      session: CommentDraftSession,
      record: CommentOutboxRecord,
      refresh: (docId: string | null) => Promise<CommentsSnapshot>,
      enterStage: (stage: string) => void,
    ) => {
      const eligible = (current: CommentOutboxRecord, now: number) =>
        pendingPosted(current) && current.nextAttemptAt <= now;
      if (!eligible(record, Date.now())) return;
      const id = record.operation.operationId;
      const claimed = await claimCommentOutbox(session, id, (current, holdUntil) => {
        const now = Date.now();
        if (
          !active ||
          brainAccountChangePending() ||
          holdUntil > now ||
          claimedElsewhere(current, now) ||
          !eligible(current, now)
        )
          return undefined;
        return (
          movedRecord(
            stepOutboxRecord(current, {
              kind: 'check-claimed',
              holder,
              until: storableTime(now + CLAIM_LEASE_MS),
            }),
          ) ?? undefined
        );
      });
      if (claimed === null) return;
      if (claimed.claim?.holder !== holder) {
        report(id, claimed, 'check-claimed');
        return;
      }
      const revise = async (event: OutboxRecordEvent) => {
        const write = { moved: false };
        const stored = await updateCommentOutbox(session, id, (current) => {
          if (current.status !== 'confirmed' || current.claim?.holder !== holder) return undefined;
          const next = movedRecord(stepOutboxRecord(current, event));
          write.moved = next !== undefined;
          return next;
        });
        if (write.moved && event.kind !== 'check-released') report(id, stored, event.kind);
        return write.moved;
      };
      const scopes = postedScopes(claimed);
      if (scopes.length === 0) {
        await revise({ kind: 'check-released', uncount: true });
        return;
      }
      const revision = getBrainSessionRevision();
      const sessionMoved = () =>
        !active || brainAccountChangePending() || getBrainSessionRevision() !== revision;
      enterStage('reconcile-read');
      const snapshots = await Promise.all(scopes.map((loaded) => refresh(loaded.docId)));
      if (sessionMoved()) {
        await revise({ kind: 'check-released', uncount: false });
        return;
      }
      const ready = snapshots.every((snapshot) => snapshot.status === 'ready');
      let failure = snapshots.find((snapshot) => snapshot.status !== 'ready')?.failure ?? null;
      let reason = failure?.reason ?? 'list-not-ready';
      const { operation } = claimed;
      const listed = ready && snapshots.every((snapshot) => listedIn(claimed, snapshot));
      let complete = listed;
      let goneBecause: 'absent' | 'replaced' = 'absent';
      if (ready && !listed) {
        const read = await readCommentThreadMessages(commentOperationTarget(operation).threadId);
        complete = read.ok
          ? !messagesCarryPost(operation, read.value.messages)
          : read.source === 'api' && read.reason === 'not-found';
        if (
          read.ok &&
          operation.kind === 'edit' &&
          read.value.messages.some((message) =>
            isSameResourceId('commentMessage', message.id, operation.messageId),
          )
        )
          goneBecause = 'replaced';
        failure = read.ok ? null : read;
        reason = read.ok ? 'list-stale' : read.reason;
      }
      if (failure?.reason === 'client-outdated') {
        dispatch({ kind: 'outdated' });
        await revise({ kind: 'check-released', uncount: true });
        return;
      }
      if (sessionMoved()) {
        await revise({ kind: 'check-released', uncount: false });
        return;
      }
      enterStage('reconcile-answer');
      if (complete) {
        const removed = await revise({ kind: listed ? 'listed' : 'gone' });
        if (operation.kind === 'create') releasePendingCommentAnchor(id);
        if (!removed) return;
        if (!listed)
          console.warn(
            goneBecause === 'replaced'
              ? '[comments] a posted edit was replaced by later text on the server, so its local copy was removed'
              : '[comments] a posted comment is no longer on the server, so its local copy was removed',
            { operationId: id, kind: operation.kind, threadId: claimed.threadId, reason },
          );
        return;
      }
      const now = Date.now();
      const parked =
        claimed.attempts >= PARK_AFTER_ATTEMPTS || failure?.status === SIGNED_OUT_STATUS;
      await revise({
        kind: 'list-failed',
        lastStatus: failure?.status ?? (reason === 'list-stale' ? 200 : null),
        at: storableTime(now + Math.max(nextDelay(claimed.attempts), failure?.retryAfterMs ?? 0)),
        park: parked,
      });
      console.warn('[comments] a posted comment could not be reconciled with loaded comments', {
        operationId: id,
        kind: operation.kind,
        threadId: claimed.threadId,
        docId: claimed.docId,
        attempts: claimed.attempts,
        reason,
        failure,
        parked,
      });
      if (failure !== null && pacedByServer(failure))
        await holdCommentOutbox(
          session,
          storableTime(now + (failure.retryAfterMs ?? nextDelay(claimed.attempts))),
        );
    };
    const startCheck = (
      session: CommentDraftSession,
      record: CommentOutboxRecord,
      refresh: (docId: string | null) => Promise<CommentsSnapshot>,
    ) => {
      const id = record.operation.operationId;
      if (checking.has(id) || (checkBackoff.get(id)?.retryAt ?? 0) > Date.now()) return;
      checking.add(id);
      let stage = 'reconcile-claim';
      void reconcilePosted(session, record, refresh, (next) => {
        stage = next;
      }).then(
        () => {
          checking.delete(id);
          checkBackoff.delete(id);
        },
        (error: unknown) => {
          checking.delete(id);
          const failures = (checkBackoff.get(id)?.failures ?? 0) + 1;
          const delay = nextDelay(failures);
          checkBackoff.set(id, { failures, retryAt: Date.now() + delay });
          reportFailure(stage, error, {
            operationId: id,
            kind: record.operation.kind,
            failures,
          });
          armNoLaterThan(delay);
        },
      );
    };
    const run = async (force: boolean, restored: boolean) => {
      let stage = 'open';
      let delay: number | null = null;
      try {
        delay = await pass(force, restored, (next) => {
          stage = next;
        });
      } catch (error) {
        failedPasses += 1;
        reportFailure(stage, error);
        delay = nextDelay(failedPasses);
      } finally {
        dispatch({ kind: 'pass-ended', delay });
      }
    };
    const pass = async (
      force: boolean,
      restored: boolean,
      enterStage: (stage: string) => void,
    ): Promise<number | null> => {
      const requestScope = takeBrainRequestScope();
      const session = await openCommentDraftSession(scope);
      enterStage('list');
      const records = await listCommentOutbox(session);
      const connectable = force || Date.now() >= outboxReconnectAt(connection);
      const due = (record: CommentOutboxRecord, now: number) =>
        connectable && sending(record) && record.nextAttemptAt <= now;
      const woken = (record: CommentOutboxRecord) =>
        inLoop(record) &&
        agentsCanStart(record) &&
        ((restored && signedOut(record)) ||
          (force && (record.status === 'blocked' || record.status === 'unknown')));
      const listedAt = Date.now();
      const candidates = records.filter((record) => {
        if (claimedElsewhere(record, listedAt)) return false;
        return due(record, listedAt) || woken(record);
      });
      for (const item of candidates) {
        if (!active || brainAccountChangePending() || requestScope.signal.aborted) break;
        const id = item.operation.operationId;
        enterStage('claim');
        const before: { check?: OutboxCheck; counted?: boolean } = {};
        const claimed = await claimCommentOutbox(session, id, (record, holdUntil) => {
          const now = Date.now();
          if (holdUntil > now || claimedElsewhere(record, now)) return undefined;
          const counted = due(record, now) || (restored && signedOut(record));
          if (!counted && !woken(record)) return undefined;
          before.counted = counted;
          before.check = checkBeforeAttempt(record);
          const started =
            before.check === undefined && !deduplicatedByOperationId(record.operation)
              ? 'read-back'
              : before.check;
          return (
            movedRecord(
              stepOutboxRecord(record, {
                kind: 'claimed',
                holder,
                until: storableTime(now + CLAIM_LEASE_MS),
                counted,
                check: started,
              }),
            ) ?? undefined
          );
        });
        if (claimed === null) continue;
        const recordAnswer = async (
          event: OutboxRecordEvent,
        ): Promise<{ readonly mine: boolean; readonly stored: CommentOutboxRecord | null }> => {
          const claim = { held: false };
          const stored = await updateCommentOutbox(session, id, (record) => {
            if (record.claim?.holder !== holder) return undefined;
            claim.held = true;
            return movedRecord(stepOutboxRecord(record, event));
          });
          if (claim.held) report(id, stored, event.kind);
          return { mine: claim.held, stored };
        };
        if (requestScope.signal.aborted) {
          await recordAnswer({
            kind: 'disconnected',
            check: before.check,
            uncount: before.counted === true,
            at: Date.now(),
          });
          break;
        }
        reportOutboxRecordTransition(id, 'claimed', 'claimed');
        const prior = before.check;
        const revision = getBrainSessionRevision();
        reportOutboxRecordTransition(id, 'sending', 'sent');
        const answer =
          prior === 'read-back'
            ? await settle(item.operation)
            : await send(item.operation, requestScope);
        enterStage('record-answer');
        if (answer.state !== 'applied' && requestScope.signal.aborted) {
          const unconfirmed =
            answer.state === 'failed' ? checkAfter(item.operation, answer.failure) : undefined;
          await recordAnswer({
            kind: 'disconnected',
            check: unconfirmed ?? prior,
            uncount: false,
            at: Date.now(),
          });
          break;
        }
        if (answer.state === 'applied') {
          connection = OUTBOX_CONNECTED;
          const handoff =
            item.anchorState === 'pending' &&
            attachPendingCommentAnchor(id, answer.threadId) === 'missing';
          const answeredAt = Date.now();
          const { mine } = await recordAnswer({
            kind: 'applied',
            threadId: answer.threadId,
            handoff,
            at: handoff ? storableTime(answeredAt + ANCHOR_HANDOFF_MS) : answeredAt,
          });
          if (!mine) continue;
          if (answer.created !== null && active && getBrainSessionRevision() === revision) {
            shownThreads.add(answer.created.id);
            showPostedCommentThread(answer.created);
          }
          void startRequestedAgents(item.operation, answer.threadId).catch((error: unknown) => {
            console.warn('[comments] the agent a posted comment asked for could not be started', {
              error,
            });
          });
          if (!active) break;
          continue;
        }
        if (answer.state === 'absent') {
          connection = OUTBOX_CONNECTED;
          await recordAnswer({ kind: 'absent' });
          if (!active) break;
          continue;
        }
        const result = answer.failure;
        if (result.reason === 'client-outdated') {
          dispatch({ kind: 'outdated' });
          await recordAnswer(
            heldAnswer(result.status, {
              check: prior,
              uncount: before.counted === true,
              at: Date.now(),
            }),
          );
          break;
        }
        const unconfirmed = checkAfter(item.operation, result);
        if (brainAccountChangePending() || getBrainSessionRevision() !== revision) {
          await recordAnswer(
            heldAnswer(result.status, {
              check: unconfirmed ?? prior,
              uncount: false,
              at: Date.now(),
            }),
          );
          break;
        }
        if (result.source === 'api' && result.reason === 'project-storage-full') {
          await recordAnswer({
            kind: 'storage-full',
            check: prior,
            lastStatus: result.status,
            at: Date.now(),
          });
          continue;
        }
        const verdict = failureOutcome(result);
        if (verdict === 'disconnected') {
          const backoff = outboxDisconnected(connection, Date.now(), nextDelay);
          connection = backoff;
          await recordAnswer({
            kind: 'disconnected',
            check: prior,
            uncount: before.counted === true,
            at: backoff.until,
          });
          break;
        }
        connection = OUTBOX_CONNECTED;
        const refusedAfterLoss = prior !== undefined && verdict === 'failed';
        const outcome = refusedAfterLoss ? 'retry' : verdict;
        const check = unconfirmed ?? (refusedAfterLoss ? 'read-back' : prior);
        const readBackFirst = check === 'read-back' && prior !== 'read-back';
        const answeredAt = Date.now();
        const facts = {
          check,
          lastStatus: result.status,
          at: storableTime(
            answeredAt + Math.max(nextDelay(claimed.attempts), result.retryAfterMs ?? 0),
          ),
        };
        const status = outcome === 'failed' || outcome === 'blocked' ? outcome : 'unknown';
        const parks =
          !readBackFirst && agentsCanStart(claimed) && claimed.attempts >= PARK_AFTER_ATTEMPTS;
        const recorded = await recordAnswer(
          status === 'failed'
            ? {
                kind: 'refused',
                ...facts,
                ...(result.reason === 'not-author' ? { refusal: 'not-author' as const } : {}),
              }
            : status === 'blocked' && result.status === SIGNED_OUT_STATUS
              ? { kind: 'paused', check: facts.check, at: facts.at }
              : parks
                ? { kind: 'gave-up', ...facts }
                : { kind: 'deferred', status, ...facts },
        );
        if (!recorded.mine) continue;
        if (outcome === 'failed' && item.anchorState === 'pending') releasePendingCommentAnchor(id);
        if (unconfirmed !== undefined) void refreshCommentThreads(currentCommentsScope(item.docId));
        if (outcome === 'blocked' && result.reason === 'unauthenticated') break;
        if (pacedByServer(result)) {
          enterStage('hold');
          await holdCommentOutbox(
            session,
            result.retryAfterMs === undefined
              ? (recorded.stored?.nextAttemptAt ?? answeredAt)
              : storableTime(answeredAt + result.retryAfterMs),
          );
          break;
        }
        if (!active) break;
      }
      if (halted()) return null;
      enterStage('anchor-check');
      dispatch({ kind: 'settling' });
      const listed = await listCommentOutbox(session);
      const refreshed = new Map<string | null, Promise<CommentsSnapshot>>();
      const refresh = (docId: string | null) => {
        let pending = refreshed.get(docId);
        if (pending === undefined) {
          pending = refreshCommentThreads(currentCommentsScope(docId));
          refreshed.set(docId, pending);
        }
        return pending;
      };
      let changed = false;
      for (const record of listed) {
        if (halted()) return null;
        if (!active) continue;
        if (pendingPosted(record)) {
          if (record.nextAttemptAt <= Date.now()) startCheck(session, record, refresh);
          continue;
        }
        if (!pendingAnchor(record)) continue;
        const id = record.operation.operationId;
        const attached = attachPendingCommentAnchor(id, record.threadId);
        if (attached === 'missing' && record.nextAttemptAt > Date.now()) continue;
        const settled = await updateCommentOutbox(session, id, (current) =>
          pendingAnchor(current)
            ? movedRecord(stepOutboxRecord(current, { kind: 'anchor-settled', at: Date.now() }))
            : undefined,
        );
        report(id, settled, 'anchor-settled');
        changed = true;
        if (settled !== null && pendingPosted(settled) && settled.nextAttemptAt <= Date.now())
          startCheck(session, settled, refresh);
      }
      const next =
        changed || listed.some((record) => record.status === 'confirmed')
          ? await listCommentOutbox(session)
          : listed;
      failedPasses = 0;
      for (const threadId of shownThreads) {
        if (
          next.some(
            (record) =>
              record.threadId !== null &&
              isSameResourceId('commentThread', record.threadId, threadId),
          )
        )
          continue;
        shownThreads.delete(threadId);
        forgetPostedCommentThread(threadId);
      }
      const waiting = next.filter(
        (record) =>
          sending(record) ||
          ((pendingPosted(record) || pendingAnchor(record)) &&
            !checking.has(record.operation.operationId)),
      );
      if (waiting.length === 0) return null;
      const hold = await readCommentOutboxHold(session);
      const now = Date.now();
      const reconnectAt = outboxReconnectAt(connection);
      return outboxPassDelay(
        waiting.map((record) =>
          outboxRetryAt(
            Math.max(
              record.nextAttemptAt,
              checkBackoff.get(record.operation.operationId)?.retryAt ?? 0,
            ),
            {
              hold,
              reconnectAt,
              claimedUntil: claimedElsewhere(record, now) ? (record.claim?.until ?? 0) : 0,
            },
          ),
        ),
        now,
      );
    };
    const stop = subscribeCommentDraftChanges((event: CommentDraftChange) => {
      if (event.backendId !== scope.backendId || event.principalId !== scope.principalId) return;
      dispatch({ kind: event.kind === 'retry-requested' ? 'woken' : 'changed' });
    });
    const stopRestore = registerBrainSessionRestore(() => dispatch({ kind: 'restored' }));
    const stopScopes = subscribeToLoadedCommentsScopes(() => {
      const next = JSON.stringify(loadedScopes());
      if (next === loadedScopeKey) return;
      loadedScopeKey = next;
      dispatch({ kind: 'woken' });
    });
    const resume = () => dispatch({ kind: 'resumed' });
    const stopReachability = subscribeOfflineWithoutServer(() => {
      if (!offlineWithoutServer()) resume();
    });
    let collaborationLive = systemChannelState() === 'live';
    const stopCollaboration = subscribeSystemChannel(() => {
      const live = systemChannelState() === 'live';
      if (live && !collaborationLive) resume();
      collaborationLive = live;
    });
    window.addEventListener('online', resume);
    window.addEventListener('focus', resume);
    dispatch({ kind: 'woken' });
    return () => {
      active = false;
      for (const threadId of shownThreads) forgetPostedCommentThread(threadId);
      stop();
      stopRestore();
      stopScopes();
      stopReachability();
      stopCollaboration();
      if (timer !== null) window.clearTimeout(timer.id);
      window.removeEventListener('online', resume);
      window.removeEventListener('focus', resume);
    };
  }, [scope]);
  return null;
}
