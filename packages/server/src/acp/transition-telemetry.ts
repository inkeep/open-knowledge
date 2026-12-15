import type {
  ThreadFailureDetail,
  ThreadSavedLogFailureReason,
  ThreadStatus,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import { trace } from '@opentelemetry/api';
import type { PinoLogger } from '../logger.ts';
import type {
  ThreadSavedLogEventKind,
  ThreadSavedLogRefusal,
  ThreadSavedLogStateKind,
} from './thread-saved-log-machine.ts';
import type { AcpThreadStatusTrigger } from './thread-status-state.ts';
import type { ThreadTurnEventKind, ThreadTurnStateKind } from './thread-turn-machine.ts';

type ThreadStatusTransition = {
  readonly threadId: string;
  readonly agentId: string;
  readonly trigger: AcpThreadStatusTrigger;
  readonly from: ThreadStatus;
  readonly to: ThreadStatus;
  readonly reason?: ThreadFailureDetail['reason'];
  readonly durationMs: number;
};

type ThreadTurnTransition = {
  readonly threadId: string;
  readonly agentId: string;
  readonly trigger: ThreadTurnEventKind;
  readonly from: ThreadTurnStateKind;
  readonly to: ThreadTurnStateKind;
  readonly durationMs: number;
};

type ThreadSavedLogTransition = {
  readonly threadId: string;
  readonly trigger: ThreadSavedLogEventKind;
  readonly from: ThreadSavedLogStateKind;
  readonly to: ThreadSavedLogStateKind;
  readonly reason?: ThreadSavedLogFailureReason;
  readonly durationMs: number;
};

export interface AcpTransitions {
  readonly thread_status: ThreadStatusTransition;
  readonly turn: ThreadTurnTransition;
  readonly saved_log: ThreadSavedLogTransition;
}

type ThreadSavedLogRefusalReport = {
  readonly threadId: string;
  readonly trigger: ThreadSavedLogEventKind;
  readonly state: ThreadSavedLogStateKind;
  readonly refusal: ThreadSavedLogRefusal;
};

export interface AcpRefusals {
  readonly saved_log: ThreadSavedLogRefusalReport;
}

export function reportAcpRefusal<Machine extends keyof AcpRefusals>(
  log: PinoLogger,
  machine: Machine,
  refusal: AcpRefusals[Machine],
): void {
  const event = `acp.${machine}.refused`;
  trace.getActiveSpan()?.addEvent(event, { ...refusal });
  log.warn(
    { event, ...refusal },
    `[acp-threads] ${machine} refused ${refusal.trigger} in ${refusal.state}: ${refusal.refusal}`,
  );
}

export function reportAcpTransition<Machine extends keyof AcpTransitions>(
  log: PinoLogger,
  machine: Machine,
  transition: AcpTransitions[Machine],
): void {
  const event = `acp.${machine}.transition`;
  trace.getActiveSpan()?.addEvent(event, { ...transition });
  log.info(
    { event, ...transition },
    `[acp-threads] ${machine} ${transition.from} -> ${transition.to} on ${transition.trigger}`,
  );
}
