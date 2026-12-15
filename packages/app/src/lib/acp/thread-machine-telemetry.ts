import type {
  ThreadErrorCode,
  ThreadInstallFailureReason,
  ThreadRefusalReason,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import { type Attributes, type Context, ROOT_CONTEXT, trace } from '@opentelemetry/api';
import type { Transition, TransitionRefusal } from '../machines/transition-tracker';
import type { RequestEndedRecord, RequestEndingKind } from './pending-requests';

const TRACER_NAME = 'openknowledge-app';
const MACHINE_TRACE_SPAN_LIMIT = 500;

export type ThreadMachineName =
  | 'recovery'
  | 'turn_request'
  | 'composer_send'
  | 'channel'
  | 'pending_request';

export interface ThreadMachineTelemetry {
  transition<Label extends string, Trigger extends string>(
    machine: ThreadMachineName,
    transition: Transition<Label, Trigger>,
  ): void;
  refusal<Label extends string, Trigger extends string, Refusal extends string>(
    machine: ThreadMachineName,
    refusal: TransitionRefusal<Label, Trigger, Refusal>,
  ): void;
}

export interface ThreadChannelTelemetry extends ThreadMachineTelemetry {
  requestEnded(record: RequestEndedRecord): void;
}

interface MachineTrace {
  readonly parent: Context;
  spans: number;
}

function machineTrace(
  sessionName: string,
  sessionAttributes: Attributes,
): (name: string, attributes: Attributes) => void {
  let session: MachineTrace | null = null;
  const openTrace = (): MachineTrace | null => {
    if (session !== null && session.spans < MACHINE_TRACE_SPAN_LIMIT) return session;
    const root = trace
      .getTracer(TRACER_NAME)
      .startSpan(sessionName, { attributes: sessionAttributes }, ROOT_CONTEXT);
    const recording = root.isRecording();
    root.end();
    session = recording ? { parent: trace.setSpan(ROOT_CONTEXT, root), spans: 1 } : null;
    return session;
  };
  return (name, attributes) => {
    try {
      const current = openTrace();
      if (current === null) return;
      trace.getTracer(TRACER_NAME).startSpan(name, { attributes }, current.parent).end();
      current.spans += 1;
    } catch (err) {
      console.warn(
        '[agent-thread-telemetry] span emit failed:',
        err instanceof Error ? err : String(err),
      );
    }
  };
}

function machineTelemetry(
  emit: (name: string, attributes: Attributes) => void,
): ThreadMachineTelemetry {
  return {
    transition: (machine, transition) =>
      emit(`ok.agent_thread.${machine}.transition`, { ...transition }),
    refusal: (machine, refusal) => emit(`ok.agent_thread.${machine}.refusal`, { ...refusal }),
  };
}

export function threadMachineTelemetry(threadId: string): ThreadMachineTelemetry {
  return machineTelemetry(machineTrace('ok.agent_thread.session', { 'thread.id': threadId }));
}

export type PendingRequestLabel =
  | Exclude<RequestEndingKind, 'refused'>
  | `refused:${ThreadErrorCode}`
  | `refused:${ThreadErrorCode}:${ThreadRefusalReason}`
  | `refused:install-failed:${ThreadInstallFailureReason}`;

function pendingRequestLabel(record: RequestEndedRecord): PendingRequestLabel {
  if (record.ending !== 'refused') return record.ending;
  if (record.reason !== undefined) return `refused:${record.code}:${record.reason}`;
  if (record.code === 'install-failed' && record.installReason !== undefined) {
    return `refused:install-failed:${record.installReason}`;
  }
  return `refused:${record.code}`;
}

export function threadChannelTelemetry(): ThreadChannelTelemetry {
  const telemetry = machineTelemetry(machineTrace('ok.agent_thread.client_session', {}));
  return {
    ...telemetry,
    requestEnded: (record) =>
      telemetry.transition('pending_request', {
        trigger: record.request,
        from: 'waiting',
        to: pendingRequestLabel(record),
        durationMs: record.durationMs,
      }),
  };
}
