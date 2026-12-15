import { AsyncLocalStorage } from 'node:async_hooks';
import { localServerContract } from '@inkeep/openknowledge-core/local-api';
import { createMachineTransitionLog } from '@inkeep/openknowledge-core/machine-transition-log';
import {
  listPublicApiProcedures,
  PUBLIC_API_CLIENT_TIMEOUT_MS,
} from '@inkeep/openknowledge-core/public-api';
import type { BrainOpenPhase } from '@inkeep/openknowledge-core/schemas/cc1';
import {
  BrainOpenRefusal,
  getLogger,
  READ_TIMEOUT_MS,
  ServerMutationShuttingDownError,
  type WriteAdmission,
  type WriteAdmissionCall,
} from '@inkeep/openknowledge-server';
import {
  BRAIN_OPEN_GATE_CHECKING,
  BRAIN_OPEN_GATE_TRANSITIONS,
  type BrainOpenCheckFailures,
  type BrainOpenGateEvent,
  type BrainOpenGateState,
  type BrainOpenGateStep,
  brainOpenAdmission,
  brainOpenGateClientPhase,
  brainOpenGatePhase,
  brainOpenGateStateOf,
  stepBrainOpenGate,
} from './brain-open-gate-machine.ts';
import { waitedSinceArrival } from './request-arrival.ts';

export const BRAIN_OPEN_ANSWER_MARGIN_MS = 5_000;

export const BRAIN_OPEN_HOLD_MS = PUBLIC_API_CLIENT_TIMEOUT_MS - BRAIN_OPEN_ANSWER_MARGIN_MS;

export const BRAIN_OPEN_READ_HOLD_MS = READ_TIMEOUT_MS - BRAIN_OPEN_ANSWER_MARGIN_MS;

// oxlint-disable-next-line ok/no-hand-kept-operation-list -- operations admitted while a brain opens; no route metadata field declares this yet
const ADMITTED_WHILE_OPENING: ReadonlySet<string> = new Set([
  'local_brainOpen_retry',
  'local_clientLogs_submit',
  'local_agents_handOff',
]);

const LOCAL_API_OPERATIONS: ReadonlySet<string> = new Set(
  listPublicApiProcedures(localServerContract).map(({ route }) => route.operationId),
);

for (const operationId of ADMITTED_WHILE_OPENING)
  if (!LOCAL_API_OPERATIONS.has(operationId))
    throw new Error(
      `Local procedure "${operationId}" is admitted while a brain opens but the contract defines no such operation`,
    );

export interface BrainOpenGate extends WriteAdmission {
  phase(): BrainOpenPhase;
  clientPhase(): BrainOpenPhase;
  readonly opened: Promise<void>;
  readonly settled: Promise<'open' | 'failed' | 'closed'>;
  onPhase(listener: (phase: BrainOpenPhase) => void): () => void;
  checking(done: number, total: number): void;
  waitToRead(call: WriteAdmissionCall): Promise<void>;
  open(): Promise<void>;
  fail(failures: BrainOpenCheckFailures, failureCount: number): void;
  close(): void;
  isClosed(): boolean;
}

interface HeldRequest {
  readonly kind: 'read' | 'write';
  readonly operationId: string | undefined;
  readonly start: () => Promise<void>;
  readonly refuse: (error: unknown) => void;
  readonly waitBehindEarlierWrites: () => void;
}

export function createBrainOpenGate(
  options: { readonly holdMs?: number; readonly initial?: BrainOpenPhase } = {},
): BrainOpenGate {
  const holdMs = options.holdMs ?? BRAIN_OPEN_HOLD_MS;
  const log = getLogger('brain-open');
  let state: BrainOpenGateState =
    options.initial === undefined
      ? BRAIN_OPEN_GATE_CHECKING
      : brainOpenGateStateOf(options.initial);
  let applied: Promise<void> = Promise.resolve();
  const held: HeldRequest[] = [];
  const listeners = new Set<(phase: BrainOpenPhase) => void>();
  const insideAdmitted = new AsyncLocalStorage<true>();
  const run = <T>(write: () => Promise<T>): Promise<T> => insideAdmitted.run(true, write);
  const opened = Promise.withResolvers<void>();
  const settled = Promise.withResolvers<'open' | 'failed' | 'closed'>();
  if (state.kind === 'open') {
    opened.resolve();
    settled.resolve('open');
  }
  if (state.kind === 'failed') settled.resolve('failed');

  const refuseHeld = (cause: 'failed' | 'closed', error: () => unknown): void => {
    const refused = held.splice(0);
    for (const request of refused) request.refuse(error());
    if (refused.length > 0)
      log.info(
        { cause, ...heldCounts(refused) },
        'Requests held while the brain opened were refused',
      );
  };
  const transitions = createMachineTransitionLog({
    machine: 'project-open',
    transitions: BRAIN_OPEN_GATE_TRANSITIONS,
    logger: log,
  });
  const announce = (): void => {
    const phase = brainOpenGateClientPhase(state);
    for (const listener of listeners) listener(phase);
  };
  const send = (event: BrainOpenGateEvent): BrainOpenGateStep => {
    const from = state;
    const { step, next } = stepBrainOpenGate(from, event);
    if (step.kind === 'refuse') transitions.refused(event.kind, from.kind, step.refusal);
    if (step.kind !== 'move') return step;
    state = next;
    transitions.moved(event.kind, from.kind, next.kind);
    switch (next.kind) {
      case 'checking':
        announce();
        break;
      case 'applying':
        opened.resolve();
        settled.resolve('open');
        for (const write of held) write.waitBehindEarlierWrites();
        applied = Promise.resolve().then(applyHeld);
        break;
      case 'open':
        announce();
        break;
      case 'failed':
        announce();
        settled.resolve('failed');
        refuseHeld('failed', () => BrainOpenRefusal.failed());
        break;
      case 'closed':
        if (from.kind === 'closed') break;
        settled.resolve('closed');
        refuseHeld('closed', () => new ServerMutationShuttingDownError());
        listeners.clear();
        break;
      default: {
        const unhandled: never = next;
        throw new Error(`unhandled brain open state: ${String(unhandled)}`);
      }
    }
    return step;
  };
  const hold = <T>(
    kind: HeldRequest['kind'],
    write: () => Promise<T>,
    call: WriteAdmissionCall,
    refusal: () => BrainOpenRefusal,
    limitMs: number,
  ): Promise<T> => {
    const { signal } = call;
    if (signal?.aborted) return Promise.reject(signal.reason);
    const answer = Promise.withResolvers<T>();
    const settle = (): void => {
      clearTimeout(deadline);
      signal?.removeEventListener('abort', onAbort);
    };
    const leave = (error: unknown): void => {
      const index = held.indexOf(entry);
      if (index >= 0) held.splice(index, 1);
      entry.refuse(error);
    };
    const onAbort = (): void => leave(signal?.reason);
    const refuseLate = (late: () => BrainOpenRefusal): void => {
      const error = late();
      log.info(
        { operation: call.operationId ?? 'unnamed', stage: error.stage, waitedMs: limitMs },
        kind === 'read'
          ? 'A read held while the brain opened waited too long and was refused'
          : 'A write held while the brain opened waited too long and was refused',
      );
      leave(error);
    };
    let late = refusal;
    const deadline = setTimeout(
      () => refuseLate(late),
      Math.max(0, limitMs - waitedSinceArrival()),
    );
    const entry: HeldRequest = {
      kind,
      operationId: call.operationId,
      start: async () => {
        settle();
        try {
          answer.resolve(await run(write));
        } catch (error) {
          answer.reject(error);
        }
      },
      refuse: (error) => {
        settle();
        answer.reject(error);
      },
      waitBehindEarlierWrites: () => {
        late = BrainOpenRefusal.applying;
      },
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    held.push(entry);
    return answer.promise;
  };
  const admitWithin = <T>(
    kind: HeldRequest['kind'],
    write: () => Promise<T>,
    call: WriteAdmissionCall,
    limitMs: number,
  ): Promise<T> => {
    if (ADMITTED_WHILE_OPENING.has(call.operationId ?? '')) return write();
    if (insideAdmitted.getStore() === true) return write();
    const admission = brainOpenAdmission(state);
    switch (admission) {
      case 'admit':
        return run(write);
      case 'hold-checking':
        return hold(kind, write, call, BrainOpenRefusal.opening, limitMs);
      case 'hold-applying':
        return hold(kind, write, call, BrainOpenRefusal.applying, limitMs);
      case 'refuse-failed':
        return Promise.reject(BrainOpenRefusal.failed());
      case 'refuse-closing':
        return Promise.reject(new ServerMutationShuttingDownError());
      default: {
        const unhandled: never = admission;
        throw new Error(`unhandled brain open admission: ${String(unhandled)}`);
      }
    }
  };
  const applyHeld = async (): Promise<void> => {
    const startedAt = performance.now();
    const ran: HeldRequest[] = [];
    for (let next = held.shift(); next !== undefined; next = held.shift()) {
      ran.push(next);
      await next.start();
    }
    send({ kind: 'held-applied' });
    if (ran.length > 0)
      log.info(
        { ...heldCounts(ran), durationMs: Math.round(performance.now() - startedAt) },
        'Requests held while the brain opened went ahead',
      );
  };

  return {
    phase: () => brainOpenGatePhase(state),
    clientPhase: () => brainOpenGateClientPhase(state),
    opened: opened.promise,
    settled: settled.promise,
    onPhase(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    admitsNow(call) {
      if (ADMITTED_WHILE_OPENING.has(call.operationId ?? '')) return true;
      if (insideAdmitted.getStore() === true) return true;
      return brainOpenAdmission(state) === 'admit';
    },
    admit(write, call) {
      return admitWithin('write', write, call, holdMs);
    },
    async waitToRead(call) {
      await admitWithin('read', async () => undefined, call, BRAIN_OPEN_READ_HOLD_MS).catch(
        (error: unknown) => {
          throw error instanceof BrainOpenRefusal ? error.forRead() : error;
        },
      );
    },
    checking(done, total) {
      send({ kind: 'progress', done, total });
    },
    async open() {
      if (send({ kind: 'check-passed' }).kind !== 'move') return;
      await applied;
    },
    fail(failures, failureCount) {
      send({ kind: 'check-failed', failures, failureCount });
    },
    isClosed: () => state.kind === 'closed',
    close() {
      send({ kind: 'brain-closed' });
    },
  };
}

function heldCounts(requests: readonly HeldRequest[]) {
  return {
    writes: requests.filter((request) => request.kind === 'write').length,
    reads: requests.filter((request) => request.kind === 'read').length,
    operations: [...new Set(requests.map((request) => request.operationId ?? 'unnamed'))],
  };
}
