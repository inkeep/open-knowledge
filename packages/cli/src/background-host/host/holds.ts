import { existsSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  type CallAdmission,
  type ControlConnection,
  ControlError,
  HOLD_KINDS,
  type HoldKind,
  HoldRequestSchema,
  type HostTrigger,
  isInsideTestSandbox,
  type ProcessHolds,
  sandboxedTestStateRoot,
} from '@inkeep/openknowledge-core/server';
import type { OwnEndReason } from './host-lifecycle-state.ts';

const STATUS_READS: ReadonlySet<string> = new Set(['status', 'processes', 'menu-view']);

const SYNC_WANTED_BY: ReadonlySet<HoldKind> = new Set(['app', 'icon', 'sync']);

export const IDLE_WAIT_MS = 10 * 60_000;
export const ATTACH_WAIT_MS = 20_000;
export const TEST_IDLE_WAIT_ENV = 'OK_TEST_IDLE_WAIT_MS';
export const TEST_STOP_HOLD_ENV = 'OK_TEST_STOP_HOLD_FILE';
const TEST_STOP_HOLD_POLL_MS = 50;
export const ENDING_REFUSAL = 'It is ending and took no request.';

export type CallWay = 'gateway' | 'token' | 'command' | 'window';

export interface SteadyClock {
  now(): number;
  after(ms: number, fire: () => void): () => void;
}

export const runtimeSteadyClock: SteadyClock = {
  now: () => performance.now(),
  after: (ms, fire) => {
    const timer = setTimeout(fire, ms);
    timer.unref();
    return () => clearTimeout(timer);
  },
};

export interface IdleEnd {
  readonly clock: SteadyClock;
  readonly waitMs: number;
  readonly endable: () => boolean;
  readonly end: (reason: OwnEndReason) => void;
  readonly record: (fields: Record<string, unknown>, message: string) => void;
}

export interface Holds {
  take(kind: HoldKind): () => void;
  admitCall(way: CallWay): CallAdmission | 'ending';
  admitControlRequest(kind: string, connection: ControlConnection): CallAdmission | undefined;
  holdConnection(params: Record<string, unknown>, connection: ControlConnection): null;
  holdSyncFor(connection: ControlConnection, ended?: () => void): void;
  connectionClosed(connection: ControlConnection): void;
  report(): ProcessHolds;
  working(): ProcessHolds;
  keepingRunning(): ProcessHolds;
  serving(firstWaitMs: number): void;
  replaced(): void;
  workFinished(): Promise<void>;
  callsAndUploadsFinished(): Promise<void>;
  checkEnd(): void;
  ending(): boolean;
  waitEndsInMs(): number;
}

export interface HoldsOptions {
  readonly onFolderSync?: (wanted: boolean) => void;
  readonly idleEnd?: IdleEnd;
}

export function startedForCall(trigger: HostTrigger): boolean {
  switch (trigger) {
    case 'pipe':
    case 'cli':
      return true;
    case 'user':
    case 'app':
    case 'menu':
    case 'login':
    case 'update':
      return false;
  }
}

export function idleWaitMs(env: NodeJS.ProcessEnv, warn: (message: string) => void): number {
  const value = env[TEST_IDLE_WAIT_ENV];
  if (value === undefined || value === '') return IDLE_WAIT_MS;
  const ms = Number(value);
  if (sandboxedTestStateRoot(env) === undefined) {
    warn(`${TEST_IDLE_WAIT_ENV}=${value} is ignored outside a test sandbox`);
    return IDLE_WAIT_MS;
  }
  if (!Number.isSafeInteger(ms) || ms <= 0) {
    warn(`${TEST_IDLE_WAIT_ENV}=${value} is ignored because it is not a positive whole number`);
    return IDLE_WAIT_MS;
  }
  return ms;
}

export function testStopHold(env: NodeJS.ProcessEnv): (() => Promise<void>) | undefined {
  const file = env[TEST_STOP_HOLD_ENV];
  if (file === undefined || file === '') return undefined;
  return async () => {
    if (!isInsideTestSandbox(file)) return;
    while (existsSync(file)) await sleep(TEST_STOP_HOLD_POLL_MS);
  };
}

export function createHolds(options: HoldsOptions = {}): Holds {
  const counts = new Map<HoldKind, number>();
  const connections = new Map<number, () => void>();
  const idle = options.idleEnd;
  let phase: 'starting' | 'serving' | 'ending' = 'starting';
  let deadline = Number.NEGATIVE_INFINITY;
  let lastAnswerAt: number | undefined;
  let cancelTimer: (() => void) | undefined;
  let installReplaced = false;
  const workWaiters = new Map<() => void, (kind: HoldKind) => boolean>();
  const held = () => [...counts.values()].some((count) => count > 0);
  const delaysReplacedEnd = (kind: HoldKind) => !SYNC_WANTED_BY.has(kind);
  const callOrUpload = (kind: HoldKind) => kind === 'call' || kind === 'upload';
  const holding = (which: (kind: HoldKind) => boolean) =>
    [...counts].some(([kind, count]) => count > 0 && which(kind));
  const finishedOf = (which: (kind: HoldKind) => boolean): Promise<void> =>
    holding(which)
      ? new Promise<void>((finished) => {
          const once = () => {
            workWaiters.delete(once);
            finished();
          };
          workWaiters.set(once, which);
        })
      : Promise.resolve();
  const report = (): ProcessHolds =>
    HOLD_KINDS.flatMap((kind) => {
      const count = counts.get(kind) ?? 0;
      return count > 0 ? [{ kind, count }] : [];
    });
  const working = (): ProcessHolds => report().filter((hold) => delaysReplacedEnd(hold.kind));
  const syncWanted = () => [...SYNC_WANTED_BY].some((kind) => (counts.get(kind) ?? 0) > 0);

  const arm = () => {
    if (idle === undefined) return;
    cancelTimer?.();
    cancelTimer = idle.clock.after(Math.max(0, Math.ceil(deadline - idle.clock.now())), checkEnd);
  };

  function checkEnd(): void {
    if (idle === undefined || phase !== 'serving' || !idle.endable()) return;
    if (installReplaced) {
      phase = 'ending';
      cancelTimer?.();
      cancelTimer = undefined;
      idle.record(
        { event: 'background-host.replaced-end', reason: 'bundle-replaced' },
        'ending: the files it runs from were replaced',
      );
      idle.end('bundle-replaced');
      return;
    }
    if (held()) return;
    const now = idle.clock.now();
    if (now < deadline) {
      arm();
      return;
    }
    phase = 'ending';
    cancelTimer?.();
    cancelTimer = undefined;
    idle.record(
      {
        event: 'background-host.idle-end',
        reason: 'idle',
        sinceLastAnswerMs: lastAnswerAt === undefined ? null : Math.round(now - lastAnswerAt),
      },
      'ending: nothing was using it',
    );
    idle.end('idle');
  }

  const count = (kind: HoldKind, by: 1 | -1) => {
    const before = syncWanted();
    counts.set(kind, (counts.get(kind) ?? 0) + by);
    const after = syncWanted();
    if (before !== after) options.onFolderSync?.(after);
    if (by === 1) return;
    for (const [finished, which] of workWaiters) if (!holding(which)) finished();
    checkEnd();
  };
  const take = (kind: HoldKind) => {
    count(kind, 1);
    let taken = true;
    return () => {
      if (!taken) return;
      taken = false;
      count(kind, -1);
    };
  };
  const answered = (way: CallWay) => {
    if (idle === undefined) return;
    const now = idle.clock.now();
    lastAnswerAt = now;
    deadline = now + idle.waitMs;
    idle.record({ event: 'background-host.call.answered', way }, 'a call was answered');
    if (phase === 'serving') arm();
  };
  const admitCall = (way: CallWay): CallAdmission | 'ending' => {
    if (phase === 'ending' || installReplaced) return 'ending';
    const restarts = way !== 'window';
    if (restarts && idle !== undefined) {
      const now = idle.clock.now();
      idle.record(
        {
          event: 'background-host.call.arrived',
          way,
          sinceLastAnswerMs: lastAnswerAt === undefined ? null : Math.round(now - lastAnswerAt),
        },
        'a call arrived',
      );
    }
    const release = take('call');
    let open = true;
    return (outcome) => {
      if (!open) return;
      open = false;
      if (outcome === 'answered' && restarts) answered(way);
      release();
    };
  };
  return {
    take,
    admitCall,
    admitControlRequest: (kind, connection) => {
      if (connection.client === 'app' || connection.client === 'tray' || STATUS_READS.has(kind))
        return undefined;
      const admission = admitCall('command');
      if (admission === 'ending') throw new ControlError('ending', ENDING_REFUSAL);
      return admission;
    },
    holdConnection: (params, connection) => {
      if (connection.client !== 'app' && connection.client !== 'tray')
        throw new ControlError('unsupported', 'Only the app and the menu bar or tray hold it.');
      if (!HoldRequestSchema.safeParse(params).success)
        throw new ControlError('bad-request', 'hold takes no fields.');
      if (phase === 'ending') throw new ControlError('ending', ENDING_REFUSAL);
      if (!connections.has(connection.id))
        connections.set(connection.id, take(connection.client === 'app' ? 'app' : 'icon'));
      return null;
    },
    holdSyncFor: (connection, ended) => {
      if (phase === 'ending') throw new ControlError('ending', ENDING_REFUSAL);
      if (connections.has(connection.id)) return;
      const release = take('sync');
      connections.set(connection.id, () => {
        release();
        ended?.();
      });
    },
    connectionClosed: (connection) => {
      const release = connections.get(connection.id);
      connections.delete(connection.id);
      release?.();
    },
    report,
    working,
    keepingRunning: () => (installReplaced ? working() : report()),
    serving: (firstWaitMs) => {
      if (idle === undefined || phase !== 'starting') return;
      phase = 'serving';
      deadline = Math.max(deadline, idle.clock.now() + firstWaitMs);
      arm();
      if (installReplaced) checkEnd();
    },
    replaced: () => {
      installReplaced = true;
      checkEnd();
    },
    workFinished: () => finishedOf(delaysReplacedEnd),
    callsAndUploadsFinished: () => finishedOf(callOrUpload),
    checkEnd,
    ending: () => phase === 'ending',
    waitEndsInMs: () =>
      idle === undefined || phase !== 'serving'
        ? 0
        : Math.max(0, Math.ceil(deadline - idle.clock.now())),
  };
}
