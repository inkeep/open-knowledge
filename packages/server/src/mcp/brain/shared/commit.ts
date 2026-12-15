import type { RawWriterId } from '../../../agent-id.ts';
import { normalizeSummary } from '../../../agent-write-summary.ts';
import {
  type ExecCallDeps,
  type ExecCallOutcome,
  type ExecCallRequest,
  runExecCall,
} from '../../../bash/exec-call.ts';
import type { StoredHeadVersion } from '../../../storage/providers.ts';
import type { BrainCaller } from './caller.ts';
import {
  type AgentPresenceWriter,
  callerSessionIdentity,
  callerWriteFlash,
  callerWritePresence,
} from './presence.ts';
import type { ToolRequestExtra } from './result.ts';
import { requestClientInfo } from './run.ts';
import type { ToolError } from './schemas.ts';

export interface BrainExecDeps {
  readonly execRequestRefusal?: () => Promise<ToolError | undefined>;
  readonly exec: ExecCallDeps;
  readonly caller: (extra: ToolRequestExtra | undefined) => BrainCaller;
  readonly clientName?: (extra: ToolRequestExtra | undefined) => string | undefined;
  readonly abortSignal?: AbortSignal;
  readonly agentPresence?: AgentPresenceWriter;
  readonly brainUrl?: () => Promise<string | undefined>;
  readonly suppliedWriterId?: RawWriterId;
}

export interface ExecCommand {
  readonly command: string;
  readonly stdin?: string;
  readonly summary?: string;
  readonly fallbackSummary?: string;
  readonly cwd?: string;
  readonly rerun?: boolean;
  readonly advise?: boolean;
  readonly base?: ReadonlyMap<string, StoredHeadVersion>;
  readonly refuseUnreadOverwrites?: boolean;
  readonly expectedHeads?: ExecCallRequest['expectedHeads'];
}

export function callSignal(
  deps: Pick<BrainExecDeps, 'abortSignal'>,
  extra: ToolRequestExtra | undefined,
): AbortSignal | undefined {
  const signals = [extra?.mcpReq.signal, deps.abortSignal].filter((signal) => signal !== undefined);
  return signals.length > 0 ? AbortSignal.any(signals) : undefined;
}

export function runCallerCommand(
  deps: BrainExecDeps,
  extra: ToolRequestExtra | undefined,
  input: ExecCommand,
): Promise<ExecCallOutcome> {
  const caller = deps.caller(extra);
  const summary = normalizeSummary(input.summary);
  const signal = callSignal(deps, extra);
  const clientName = deps.clientName?.(extra) ?? (extra && requestClientInfo(extra)?.name);
  return runExecCall(deps.exec, {
    actionAccess: caller.actionAccess,
    command: input.command,
    stdin: input.stdin,
    cwd: input.cwd,
    rerun: input.rerun,
    advise: input.advise,
    signal,
    connectionId: caller.connectionId,
    derivedConnection: caller.derivedConnection,
    base: input.base,
    refuseUnreadOverwrites: input.refuseUnreadOverwrites,
    expectedHeads: input.expectedHeads,
    enforceStorageQuota: true,
    limitWrittenFiles: true,
    session: caller.session,
    suppliedWriterId: deps.suppliedWriterId,
    attribution: {
      actor: caller.actor,
      onBehalfOf: caller.onBehalfOf,
      ...(caller.writer === undefined ? {} : { writer: caller.writer }),
      summary: summary.kind === 'value' ? summary.value : input.fallbackSummary,
    },
    flash: callerWriteFlash(caller),
    ...(caller.connectionId !== undefined
      ? { writerIdentity: callerSessionIdentity(caller, clientName) }
      : {}),
    ...(deps.agentPresence === undefined
      ? {}
      : { presence: callerWritePresence(deps.agentPresence, caller, clientName) }),
  });
}
