import {
  type CodexLegacyAgentIdentity,
  isCodexLegacyWarningUpdate,
} from '@inkeep/openknowledge-core/acp/codex-legacy-notice';
import {
  FIRST_MESSAGE_UNSEEN,
  type FirstMessageState,
  firstMessageSettledBy,
  nextFirstMessageState,
  type PermissionOption,
  type PiBridgeThreadState,
  type SessionUpdate,
  type ThreadConsentDecision,
  type ThreadEvent,
  type ThreadFailureDetail,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import {
  type AcpToolIdentity,
  acpReportedToolIdentity,
  shellCommandFromRawInput,
} from '@inkeep/openknowledge-core/acp/tool-call-input';
import { t } from '@lingui/core/macro';

type RenderedMessage =
  | {
      kind: 'message';
      role: 'user';
      text: string;
      sentText?: string;
      messageId: string;
      attachments?: readonly import('@inkeep/openknowledge-core/acp/thread-protocol').AttachmentPart[];
      sentAt?: number;
      seq?: number;
      unsent?: true;
    }
  | {
      kind: 'message';
      role: 'agent' | 'thought';
      text: string;
      messageId: string;
      turn: number;
      sentAt: number;
    };

export interface RenderedToolCall {
  kind: 'tool_call';
  toolCallId: string;
  title: string;
  toolKind: string;
  status: 'pending' | 'in_progress' | 'completed' | 'failed' | 'stopped';
  diffs: Array<{ path: string; oldText: string | null; newText: string }>;
  terminalIds: string[];
  content: string[];
  locations: Array<{ path: string; line?: number }>;
  rawInput: unknown;
  identity: AcpToolIdentity | null;
}

export interface RenderedPermission {
  kind: 'permission';
  requestId: string;
  title: string;
  toolKind: string;
  command: string | null;
  options: PermissionOption[];
  resolved: { optionId: string | null; auto: boolean } | null;
  toolCallId: string | null;
  mergedIntoToolCall: boolean;
}

interface RenderedNotice {
  kind: 'notice';
  text: string;
  tone: 'info' | 'error';
  failure: ThreadFailureDetail | null;
  superseded?: boolean;
  attempts: number;
  shownUserMessageSeq?: number;
  agentExited?: true;
}

interface RenderedAgentNotice {
  kind: 'agent_notice';
  source: 'codex_legacy';
  severity: 'warning';
  text: string;
  seq: number;
}

export interface RenderedTerminal {
  terminalId: string;
  command: string;
  args: string[];
  output: string;
  truncated: boolean;
  exit: { exitCode: number | null; signal: string | null } | null;
}

const TERMINAL_RENDER_CHAR_CAP = 64_000;

interface RenderedBinaryConsent {
  kind: 'binary_consent';
  requestId: string;
  agentName: string;
  version: string;
  archive: string;
  resolved: 'granted' | 'declined' | 'timeout' | 'closed' | null;
}

interface RenderedRuntimeConsent {
  kind: 'runtime_consent';
  requestId: string;
  runtime: 'node' | 'uv';
  displayName: string;
  provides: string;
  version: string;
  approxSizeMB: number;
  sourceHost: string;
  agentName: string;
  reason: 'missing' | 'broken' | 'damaged';
  resolved: ThreadConsentDecision | null;
  install: 'running' | 'done' | 'failed' | null;
  progress: { receivedBytes: number; totalBytes: number | null } | null;
}

interface RenderedPiBridgePrompt {
  requestId: string;
  agentName: string;
  cwd: string;
  otherExtensions: readonly string[];
}

interface RenderedPiBridgeOutcome {
  state: PiBridgeThreadState;
  detail: string | null;
}

interface RenderedPiBridgeBase {
  kind: 'pi_bridge';
  bridgePath: string;
  decision: ThreadConsentDecision | null;
}

type RenderedPiBridge =
  | (RenderedPiBridgeBase & {
      row: 'prompted';
      prompt: RenderedPiBridgePrompt;
      outcome: RenderedPiBridgeOutcome | null;
    })
  | (RenderedPiBridgeBase & { row: 'notice'; prompt: null; outcome: RenderedPiBridgeOutcome });

export interface RenderedProjectTrust {
  kind: 'project_trust';
  requestId: string;
  agentName: string;
  brainId: string;
  brainName: string;
  found: readonly string[];
  complete: boolean;
  decision: ThreadConsentDecision | null;
  saved: boolean;
}

export type RenderedItem =
  | RenderedMessage
  | RenderedToolCall
  | RenderedPermission
  | RenderedNotice
  | RenderedAgentNotice
  | RenderedBinaryConsent
  | RenderedRuntimeConsent
  | RenderedPiBridge
  | RenderedProjectTrust;

export interface PlanEntry {
  content: string;
  priority?: string;
  status?: string;
}

export type TurnOutcome = 'completed' | 'stopped' | 'failed';

export type RenderedTurn =
  | {
      startedAt: number;
      endedAt?: never;
      outcome?: never;
      itemsBefore?: never;
      noticeIndex?: never;
    }
  | {
      startedAt: number;
      endedAt: number;
      outcome: TurnOutcome;
      itemsBefore: number;
      noticeIndex?: number;
    };

export type EndedTurn = Extract<RenderedTurn, { outcome: TurnOutcome }>;

type CurrentTurn =
  | { phase: 'running'; startedAt: number; openedBy: number | null }
  | {
      phase: 'cancelled';
      startedAt: number;
      endedAt: number;
      openedBy: number | null;
      itemsBefore: number | null;
    }
  | {
      phase: 'ended';
      startedAt: number;
      endedAt: number;
      outcome: 'completed';
      openedBy: number | null;
    }
  | {
      phase: 'exited';
      startedAt: number;
      endedAt: number;
      outcome: 'failed' | 'stopped';
      openedBy: number | null;
      itemsBefore: number | null;
    }
  | { phase: 'settled'; turn: EndedTurn; openedBy: number | null; movesWithLateOutput: boolean };

interface SettledTurn {
  readonly turn: EndedTurn;
  readonly openedBy: number | null;
}

function renderCurrentTurn(turn: CurrentTurn, itemsBefore: number): RenderedTurn | null {
  if (turn.phase === 'running') return { startedAt: turn.startedAt };
  if (turn.phase === 'cancelled') return null;
  if (turn.phase === 'settled') return turn.turn;
  return {
    startedAt: turn.startedAt,
    endedAt: turn.endedAt,
    outcome: turn.outcome,
    itemsBefore: (turn.phase === 'exited' ? turn.itemsBefore : null) ?? itemsBefore,
  };
}

export interface ThreadRenderModel {
  items: RenderedItem[];
  plan: PlanEntry[];
  turnActive: boolean;
  turns: RenderedTurn[];
  openTurn?: number;
  tokenUsage: { used?: number; size?: number } | null;
  terminals: Record<string, RenderedTerminal>;
  permissionsByToolCall: Record<string, RenderedPermission>;
  toolCallSpans: Record<string, ItemSpan>;
  thoughtSpans: Record<number, ItemSpan>;
}

export interface ItemSpan {
  startedAt: number;
  endedAt: number | null;
}

export function isUnfinishedToolStatus(status: RenderedToolCall['status']): boolean {
  return status === 'pending' || status === 'in_progress';
}

function textFromContent(content: unknown): string | null {
  if (typeof content !== 'object' || content === null) return null;
  const c = content as { type?: string; text?: string };
  return c.type === 'text' && typeof c.text === 'string' ? c.text : null;
}

function shellCommandOf(toolKind: string, rawInput: unknown): string | null {
  return toolKind === 'execute' ? shellCommandFromRawInput(rawInput) : null;
}

function isSupersededByReady(failure: ThreadFailureDetail | null): boolean {
  return (
    failure !== null &&
    (failure.reason === 'connect' ||
      failure.reason === 'session-setup' ||
      failure.reason === 'auth-required' ||
      failure.reason === 'exited')
  );
}

function endsThinking(event: ThreadEvent): boolean {
  return (
    event.kind === 'turn_ended' || event.kind === 'turn_started' || event.kind === 'user_message'
  );
}

function decidesEndedTurn(event: Extract<ThreadEvent, { kind: 'status' }>): boolean {
  return event.failure !== undefined || event.status !== 'exited';
}

export class ThreadRenderModelBuilder {
  private readonly agent: CodexLegacyAgentIdentity | null;

  constructor(agent: CodexLegacyAgentIdentity | null) {
    this.agent = agent;
  }

  private items: RenderedItem[] = [];
  private plan: PlanEntry[] = [];
  private settledTurns: SettledTurn[] = [];
  private currentTurn: CurrentTurn | null = null;
  private turn = 0;
  private tokenUsage: ThreadRenderModel['tokenUsage'] = null;
  private terminals: Record<string, RenderedTerminal> = {};
  private toolCallIndex = new Map<string, number>();
  private permissionIndex = new Map<string, number>();
  private permissionByToolCall = new Map<string, number>();
  private permissionsByToolCall: Record<string, RenderedPermission> = {};
  private toolCallSpans: Record<string, ItemSpan> = {};
  private thoughtSpans: Record<number, ItemSpan> = {};
  private openThoughtIndex: number | null = null;
  private messageIndex = new Map<string, number>();
  private shownSeqOfUserMessage = new Map<number, number>();
  private shownUserMessageSeq: number | null = null;
  private firstMessage: FirstMessageState = FIRST_MESSAGE_UNSEEN;
  private runtimeConsentIndex = new Map<string, number>();
  private piBridgeIndex = new Map<string, number>();
  private projectTrustIndex = new Map<string, number>();
  private lastConsentIndex: number | null = null;
  private appliedCount = 0;
  private dirty = false;
  private snapshot: ThreadRenderModel = {
    items: [],
    plan: [],
    turnActive: false,
    turns: [],
    tokenUsage: null,
    terminals: {},
    permissionsByToolCall: {},
    toolCallSpans: {},
    thoughtSpans: {},
  };

  sync(events: readonly ThreadEvent[]): ThreadRenderModel {
    if (events.length < this.appliedCount) this.reset();
    for (let i = this.appliedCount; i < events.length; i++) {
      this.applyEvent(events[i], i);
    }
    this.appliedCount = events.length;
    if (this.dirty) {
      const settledTurns = this.settledTurns.map(({ turn }) => turn);
      const currentTurn =
        this.currentTurn === null ? null : renderCurrentTurn(this.currentTurn, this.items.length);
      this.snapshot = {
        items: [...this.items],
        plan: this.plan,
        turnActive: this.currentTurn?.phase === 'running',
        turns: currentTurn === null ? settledTurns : [...settledTurns, currentTurn],
        ...(this.currentTurn?.phase === 'running' ? { openTurn: this.turn } : {}),
        tokenUsage: this.tokenUsage,
        terminals: { ...this.terminals },
        permissionsByToolCall: { ...this.permissionsByToolCall },
        toolCallSpans: { ...this.toolCallSpans },
        thoughtSpans: { ...this.thoughtSpans },
      };
      this.dirty = false;
    }
    return this.snapshot;
  }

  private reset(): void {
    this.items = [];
    this.plan = [];
    this.settledTurns = [];
    this.currentTurn = null;
    this.turn = 0;
    this.tokenUsage = null;
    this.terminals = {};
    this.toolCallIndex = new Map();
    this.permissionIndex = new Map();
    this.permissionByToolCall = new Map();
    this.permissionsByToolCall = {};
    this.toolCallSpans = {};
    this.thoughtSpans = {};
    this.openThoughtIndex = null;
    this.messageIndex = new Map();
    this.shownSeqOfUserMessage = new Map();
    this.shownUserMessageSeq = null;
    this.firstMessage = FIRST_MESSAGE_UNSEEN;
    this.runtimeConsentIndex = new Map();
    this.piBridgeIndex = new Map();
    this.projectTrustIndex = new Map();
    this.lastConsentIndex = null;
    this.appliedCount = 0;
    this.dirty = true;
  }

  private settleFirstMessage(event: ThreadEvent, seq: number): void {
    const before = this.firstMessage;
    this.firstMessage = nextFirstMessageState(before, event, seq);
    const settled = firstMessageSettledBy(before, this.firstMessage);
    if (settled === null) return;
    if (settled.fate === 'sent') {
      this.shownUserMessageSeq = settled.seq;
      return;
    }
    const index = this.items.findIndex(
      (item) => item.kind === 'message' && item.role === 'user' && item.seq === settled.seq,
    );
    const item = this.items[index];
    if (item?.kind === 'message' && item.role === 'user')
      this.items[index] = { ...item, unsent: true };
  }

  private closePendingBinaryConsents(): void {
    for (let index = 0; index < this.items.length; index += 1) {
      const item = this.items[index];
      if (item.kind === 'binary_consent' && item.resolved === null) {
        this.items[index] = { ...item, resolved: 'closed' };
      }
    }
  }

  private applyEvent(event: ThreadEvent, seq: number): void {
    this.dirty = true;
    this.settleFirstMessage(event, seq);
    const itemCount = this.items.length;
    this.applyEventToItems(event, seq);
    this.timeItems(event, itemCount);
  }

  private timeItems(event: ThreadEvent, itemCount: number): void {
    const added = this.items.length > itemCount;
    const open = this.openThoughtIndex;
    if (open !== null && (added || endsThinking(event))) {
      this.thoughtSpans[open] = { ...this.thoughtSpans[open], endedAt: event.ts };
      this.openThoughtIndex = null;
    }
    if (event.kind === 'permission_resolved') {
      this.startToolSpanAtAnswer(event.requestId, event.ts);
      return;
    }
    if (event.kind !== 'session_update') return;
    const last = this.items.length - 1;
    const item = this.items[last];
    if (added && item?.kind === 'message' && item.role === 'thought') {
      this.thoughtSpans[last] = { startedAt: event.ts, endedAt: null };
      this.openThoughtIndex = last;
    }
    const toolCallId = (event.update as { toolCallId?: unknown }).toolCallId;
    if (typeof toolCallId !== 'string') return;
    const index = this.toolCallIndex.get(toolCallId);
    const call = index === undefined ? undefined : this.items[index];
    if (call?.kind !== 'tool_call') return;
    const finished = call.status === 'completed' || call.status === 'failed';
    const span = this.toolCallSpans[toolCallId];
    if (span === undefined) {
      if (!finished) this.toolCallSpans[toolCallId] = { startedAt: event.ts, endedAt: null };
    } else if (finished !== (span.endedAt !== null)) {
      this.toolCallSpans[toolCallId] = { ...span, endedAt: finished ? event.ts : null };
    }
  }

  private startToolSpanAtAnswer(requestId: string, answeredAt: number): void {
    const index = this.permissionIndex.get(requestId);
    const permission = index === undefined ? undefined : this.items[index];
    if (permission?.kind !== 'permission' || permission.toolCallId === null) return;
    const span = this.toolCallSpans[permission.toolCallId];
    if (span?.endedAt !== null) return;
    this.toolCallSpans[permission.toolCallId] = { startedAt: answeredAt, endedAt: null };
  }

  private applyEventToItems(event: ThreadEvent, seq: number): void {
    switch (event.kind) {
      case 'user_message': {
        if (this.currentTurn?.phase !== 'running') this.turn += 1;
        this.endTurnBeforeMessage();
        const shownAt =
          event.resendOfSeq === undefined
            ? undefined
            : this.shownSeqOfUserMessage.get(event.resendOfSeq);
        this.shownSeqOfUserMessage.set(seq, shownAt ?? seq);
        if (event.beforeReady !== true) this.shownUserMessageSeq = shownAt ?? seq;
        if (shownAt !== undefined) {
          this.settledTurns = this.settledTurns.filter((settled) => settled.openedBy !== shownAt);
          break;
        }
        const message: RenderedMessage = {
          kind: 'message',
          role: 'user',
          text: event.shownAs ?? event.content,
          messageId: `user-${this.items.length}`,
          sentAt: event.ts,
          seq,
        };
        if (event.shownAs !== undefined) message.sentText = event.content;
        if (event.attachments !== undefined && event.attachments.length > 0) {
          message.attachments = event.attachments;
        }
        this.items.push(message);
        this.messageIndex.clear();
        break;
      }
      case 'attachment_dropped':
        this.items.push({
          kind: 'notice',
          text:
            event.reason === 'image-path-only'
              ? t`This agent can't view images inline. The file path was sent.`
              : t`An attachment wasn't sent. Attach it again.`,
          tone: event.reason === 'image-path-only' ? 'info' : 'error',
          failure: null,
          attempts: 1,
        });
        break;
      case 'turn_started':
        if (this.currentTurn?.phase !== 'running') this.turn += 1;
        this.closeTurn();
        this.stopUnfinishedToolCalls();
        this.currentTurn = {
          phase: 'running',
          startedAt: event.ts,
          openedBy: this.shownUserMessageSeq,
        };
        break;
      case 'turn_ended':
        this.endRunningTurn(event.ts, event.stopReason === 'cancelled');
        this.messageIndex.clear();
        this.stopUnfinishedToolCalls();
        break;
      case 'status': {
        this.closePendingBinaryConsents();
        if (event.status === 'exited') {
          this.stopUnfinishedToolCalls();
        }
        if (this.lastConsentIndex !== null) {
          const c = this.items[this.lastConsentIndex];
          if (c?.kind === 'runtime_consent' && c.install === 'running') {
            if (
              event.status === 'spawning' ||
              event.status === 'ready' ||
              event.status === 'running'
            ) {
              this.items[this.lastConsentIndex] = { ...c, install: 'done' };
            } else if (event.status === 'error' || event.status === 'exited') {
              this.items[this.lastConsentIndex] = { ...c, install: 'failed' };
            }
          }
        }
        if (event.status === 'ready') {
          for (let index = 0; index < this.items.length; index += 1) {
            const item = this.items[index];
            if (
              item?.kind === 'notice' &&
              item.superseded !== true &&
              isSupersededByReady(item.failure)
            ) {
              this.items[index] = { ...item, superseded: true };
            }
          }
        }
        let noticeIndex: number | null = null;
        if (
          event.status === 'error' ||
          event.status === 'auth_required' ||
          (event.status === 'exited' && event.failure?.reason === 'exited')
        ) {
          if (event.failure !== undefined || (event.detail ?? '') !== '') {
            const next: RenderedNotice = {
              kind: 'notice',
              text: event.detail ?? '',
              tone: event.status === 'auth_required' ? 'info' : 'error',
              failure: event.failure ?? null,
              attempts: 1,
            };
            if (this.shownUserMessageSeq !== null)
              next.shownUserMessageSeq = this.shownUserMessageSeq;
            if (event.failure?.reason === 'prompt' && this.currentTurn?.phase === 'exited')
              next.agentExited = true;
            const last = this.items[this.items.length - 1];
            if (last?.kind === 'notice' && last.superseded !== true && isSameFailure(last, next)) {
              const merged: RenderedNotice = {
                ...last,
                failure: event.status === 'auth_required' ? next.failure : last.failure,
                attempts: last.attempts + 1,
              };
              if (next.shownUserMessageSeq !== undefined)
                merged.shownUserMessageSeq = next.shownUserMessageSeq;
              this.items[this.items.length - 1] = merged;
            } else {
              this.items.push(next);
            }
            noticeIndex = this.items.length - 1;
          }
        }
        if (event.status === 'exited') this.exitTurn(event.ts);
        if (decidesEndedTurn(event)) this.settleEndedTurn(event.failure !== undefined, noticeIndex);
        break;
      }
      case 'permission_request': {
        const toolCallId = event.toolCall.toolCallId ?? null;
        const callIndex = toolCallId === null ? undefined : this.toolCallIndex.get(toolCallId);
        const call = callIndex === undefined ? undefined : this.items[callIndex];
        const linkedKind = call?.kind === 'tool_call' ? call.toolKind : undefined;
        const toolKind = event.toolCall.kind ?? linkedKind ?? 'other';
        const permission: RenderedPermission = {
          kind: 'permission',
          requestId: event.requestId,
          title: event.toolCall.title ?? t`Permission required`,
          toolKind,
          command:
            shellCommandOf(toolKind, event.toolCall.rawInput) ??
            shellCommandOf(toolKind, call?.kind === 'tool_call' ? call.rawInput : undefined),
          options: event.options,
          resolved: null,
          toolCallId,
          mergedIntoToolCall: callIndex !== undefined,
        };
        this.permissionIndex.set(event.requestId, this.items.length);
        if (toolCallId !== null) {
          this.permissionByToolCall.set(toolCallId, this.items.length);
          this.permissionsByToolCall[toolCallId] = permission;
        }
        this.items.push(permission);
        break;
      }
      case 'permission_resolved': {
        const index = this.permissionIndex.get(event.requestId);
        if (index === undefined) break;
        const target = this.items[index];
        if (target.kind !== 'permission') break;
        const resolved: RenderedPermission = {
          ...target,
          resolved: { optionId: event.optionId, auto: event.auto },
        };
        this.items[index] = resolved;
        if (resolved.toolCallId !== null) {
          this.permissionsByToolCall[resolved.toolCallId] = resolved;
        }
        break;
      }
      case 'binary_consent_request':
        this.closePendingBinaryConsents();
        this.items.push({ ...event, kind: 'binary_consent', resolved: null });
        break;
      case 'binary_consent_resolved': {
        const index = this.items.findIndex(
          (item) => item.kind === 'binary_consent' && item.requestId === event.requestId,
        );
        const item = this.items[index];
        if (item?.kind === 'binary_consent')
          this.items[index] = { ...item, resolved: event.decision };
        break;
      }
      case 'runtime_consent_request':
        this.runtimeConsentIndex.set(event.requestId, this.items.length);
        this.lastConsentIndex = this.items.length;
        this.items.push({
          kind: 'runtime_consent',
          requestId: event.requestId,
          runtime: event.runtime,
          displayName: event.displayName,
          provides: event.provides,
          version: event.version,
          approxSizeMB: event.approxSizeMB,
          sourceHost: event.sourceHost,
          agentName: event.agentName,
          reason: event.reason ?? 'missing',
          resolved: null,
          install: null,
          progress: null,
        });
        break;
      case 'runtime_consent_resolved': {
        const index = this.runtimeConsentIndex.get(event.requestId);
        if (index === undefined) break;
        const target = this.items[index];
        if (target.kind !== 'runtime_consent') break;
        this.items[index] = {
          ...target,
          resolved: event.decision,
          install: event.decision === 'granted' ? 'running' : null,
        };
        break;
      }
      case 'pi_bridge_consent_request':
        this.piBridgeIndex.set(event.requestId, this.items.length);
        this.items.push({
          kind: 'pi_bridge',
          row: 'prompted',
          prompt: {
            requestId: event.requestId,
            agentName: event.agentName,
            cwd: event.cwd,
            otherExtensions: event.otherExtensions ?? [],
          },
          bridgePath: event.bridgePath,
          decision: null,
          outcome: null,
        });
        break;
      case 'project_trust_consent_request':
        this.projectTrustIndex.set(event.requestId, this.items.length);
        this.items.push({
          kind: 'project_trust',
          requestId: event.requestId,
          agentName: event.agentName,
          brainId: event.brainId,
          brainName: event.brainName,
          found: event.found,
          complete: event.complete,
          decision: null,
          saved: false,
        });
        break;
      case 'project_trust_consent_resolved': {
        const index = this.projectTrustIndex.get(event.requestId);
        if (index === undefined) break;
        const target = this.items[index];
        if (target.kind !== 'project_trust') break;
        this.items[index] = { ...target, decision: event.decision, saved: event.saved === true };
        break;
      }
      case 'pi_bridge_consent_resolved': {
        const index = this.piBridgeIndex.get(event.requestId);
        if (index === undefined) break;
        const target = this.items[index];
        if (target.kind !== 'pi_bridge') break;
        this.items[index] = { ...target, decision: event.decision };
        break;
      }
      case 'pi_bridge_status': {
        const outcome = { state: event.state, detail: event.detail ?? null };
        const index =
          event.requestId === undefined ? undefined : this.piBridgeIndex.get(event.requestId);
        const target = index === undefined ? undefined : this.items[index];
        if (index !== undefined && target?.kind === 'pi_bridge') {
          this.items[index] = { ...target, outcome };
          break;
        }
        this.items.push({
          kind: 'pi_bridge',
          row: 'notice',
          prompt: null,
          bridgePath: event.bridgePath,
          decision: null,
          outcome,
        });
        break;
      }
      case 'runtime_install_progress': {
        if (this.lastConsentIndex === null) break;
        const target = this.items[this.lastConsentIndex];
        if (target === undefined || target.kind !== 'runtime_consent') break;
        this.items[this.lastConsentIndex] = {
          ...target,
          progress: {
            receivedBytes: event.receivedBytes ?? 0,
            totalBytes: event.totalBytes ?? null,
          },
        };
        break;
      }
      case 'terminal_created':
        this.terminals[event.terminalId] = {
          terminalId: event.terminalId,
          command: event.command,
          args: event.args,
          output: '',
          truncated: false,
          exit: null,
        };
        break;
      case 'terminal_output': {
        const terminal = this.terminals[event.terminalId];
        if (terminal === undefined) break;
        let output = terminal.output + event.chunk;
        let truncated = terminal.truncated;
        if (output.length > TERMINAL_RENDER_CHAR_CAP) {
          output = output.slice(-TERMINAL_RENDER_CHAR_CAP);
          truncated = true;
        }
        this.terminals[event.terminalId] = { ...terminal, output, truncated };
        break;
      }
      case 'terminal_exit': {
        const terminal = this.terminals[event.terminalId];
        if (terminal === undefined) break;
        this.terminals[event.terminalId] = {
          ...terminal,
          exit: { exitCode: event.exitCode, signal: event.signal },
        };
        break;
      }
      case 'session_update': {
        const itemCount = this.items.length;
        this.applyUpdate(event.update, seq, event.ts);
        const turn = this.currentTurn;
        if (
          turn?.phase === 'settled' &&
          turn.movesWithLateOutput &&
          this.items.length > itemCount
        ) {
          this.currentTurn = { ...turn, turn: { ...turn.turn, itemsBefore: this.items.length } };
        }
        break;
      }
      default:
        break;
    }
  }

  private mergePermissionInto(toolCallId: string): void {
    const index = this.permissionByToolCall.get(toolCallId);
    if (index === undefined) return;
    const target = this.items[index];
    if (target === undefined || target.kind !== 'permission' || target.mergedIntoToolCall) return;
    const merged: RenderedPermission = { ...target, mergedIntoToolCall: true };
    this.items[index] = merged;
    this.permissionsByToolCall[toolCallId] = merged;
  }

  private fillPermissionCommand(toolCallId: string, kind: string, rawInput: unknown): void {
    const index = this.permissionByToolCall.get(toolCallId);
    if (index === undefined) return;
    const target = this.items[index];
    if (target?.kind !== 'permission' || target.command !== null) return;
    const command = shellCommandOf(target.toolKind === 'other' ? kind : target.toolKind, rawInput);
    if (command === null) return;
    const filled: RenderedPermission = { ...target, command };
    this.items[index] = filled;
    this.permissionsByToolCall[toolCallId] = filled;
  }

  private pushMessageChunk(
    role: RenderedMessage['role'],
    messageId: string,
    text: string,
    ts: number,
  ): void {
    const key = `${role}:${messageId}`;
    const index = this.messageIndex.get(key);
    if (index !== undefined && index === this.items.length - 1) {
      const existing = this.items[index] as RenderedMessage;
      this.items[index] =
        existing.role === 'user'
          ? { ...existing, text: existing.text + text }
          : { ...existing, text: existing.text + text, sentAt: ts };
      return;
    }
    this.messageIndex.set(key, this.items.length);
    this.items.push(
      role === 'user'
        ? { kind: 'message', role, text, messageId }
        : { kind: 'message', role, text, messageId, turn: this.turn, sentAt: ts },
    );
  }

  private endRunningTurn(endedAt: number, cancelled: boolean): void {
    const turn = this.currentTurn;
    if (turn?.phase !== 'running') return;
    this.currentTurn = cancelled
      ? { ...turn, phase: 'cancelled', endedAt, itemsBefore: null }
      : { ...turn, phase: 'ended', endedAt, outcome: 'completed' };
  }

  private exitTurn(exitedAt: number): void {
    const turn = this.currentTurn;
    if (turn?.phase === 'running') {
      this.currentTurn = {
        ...turn,
        phase: 'exited',
        endedAt: exitedAt,
        outcome: 'failed',
        itemsBefore: null,
      };
    } else if (turn?.phase === 'cancelled') {
      this.currentTurn = { ...turn, phase: 'exited', outcome: 'stopped' };
    }
  }

  private settleEndedTurn(failed: boolean, noticeIndex: number | null): void {
    const turn = this.currentTurn;
    if (turn === null || turn.phase === 'running' || turn.phase === 'settled') return;
    const shown = turn.phase === 'cancelled' ? 'stopped' : turn.outcome;
    const heldAt = turn.phase === 'ended' ? null : turn.itemsBefore;
    this.currentTurn = {
      phase: 'settled',
      turn: {
        startedAt: turn.startedAt,
        endedAt: turn.endedAt,
        outcome: failed && shown === 'stopped' ? 'failed' : shown,
        itemsBefore: heldAt ?? this.items.length,
        ...(noticeIndex === null ? {} : { noticeIndex }),
      },
      openedBy: turn.openedBy,
      movesWithLateOutput: heldAt === null,
    };
  }

  private endTurnBeforeMessage(): void {
    const turn = this.currentTurn;
    if (turn?.phase !== 'cancelled' && turn?.phase !== 'exited') {
      this.closeTurn();
      return;
    }
    if (turn.itemsBefore === null) this.currentTurn = { ...turn, itemsBefore: this.items.length };
  }

  private closeTurn(): void {
    this.settleEndedTurn(false, null);
    const turn = this.currentTurn;
    if (turn?.phase !== 'settled') return;
    this.settledTurns.push({ turn: turn.turn, openedBy: turn.openedBy });
    this.currentTurn = null;
  }

  private stopUnfinishedToolCalls(): void {
    for (const index of this.toolCallIndex.values()) {
      const call = this.items[index];
      if (call?.kind === 'tool_call' && isUnfinishedToolStatus(call.status)) {
        this.items[index] = { ...call, status: 'stopped' };
      }
    }
  }

  private applyUpdate(update: SessionUpdate, seq: number, ts: number): void {
    switch (update.sessionUpdate) {
      case 'agent_message_chunk': {
        const text = textFromContent(update.content);
        if (text === null) break;
        if (isCodexLegacyWarningUpdate(update, this.agent)) {
          this.items.push({
            kind: 'agent_notice',
            source: 'codex_legacy',
            severity: 'warning',
            text,
            seq,
          });
          break;
        }
        this.pushMessageChunk('agent', messageId(update), text, ts);
        break;
      }
      case 'agent_thought_chunk': {
        const text = textFromContent(update.content);
        if (text !== null) this.pushMessageChunk('thought', messageId(update), text, ts);
        break;
      }
      case 'user_message_chunk': {
        const text = textFromContent(update.content);
        if (text !== null) this.pushMessageChunk('user', messageId(update), text, ts);
        break;
      }
      case 'tool_call': {
        const call: RenderedToolCall = {
          kind: 'tool_call',
          toolCallId: update.toolCallId,
          title: update.title ?? t`Tool call`,
          toolKind: update.kind ?? 'other',
          status: update.status ?? 'pending',
          diffs: [],
          terminalIds: [],
          content: [],
          locations: normalizeLocations(update.locations),
          rawInput: update.rawInput,
          identity: acpReportedToolIdentity(this.agent?.id ?? null, update),
        };
        mergeToolContent(call, update.content);
        this.toolCallIndex.set(update.toolCallId, this.items.length);
        this.items.push(call);
        this.mergePermissionInto(update.toolCallId);
        this.fillPermissionCommand(update.toolCallId, call.toolKind, call.rawInput);
        break;
      }
      case 'tool_call_update': {
        const index = this.toolCallIndex.get(update.toolCallId);
        if (index === undefined) break;
        const existing = this.items[index];
        if (existing.kind !== 'tool_call') break;
        const call: RenderedToolCall = {
          ...existing,
          diffs: [...existing.diffs],
          terminalIds: [...existing.terminalIds],
          content: [...existing.content],
        };
        if (update.status) call.status = update.status;
        if (update.title) call.title = update.title;
        if (update.locations) call.locations = normalizeLocations(update.locations);
        const rawInput = update.rawInput;
        if (rawInput !== undefined) {
          call.rawInput = rawInput;
          this.fillPermissionCommand(update.toolCallId, call.toolKind, rawInput);
        }
        call.identity =
          acpReportedToolIdentity(this.agent?.id ?? null, {
            _meta: update._meta,
            rawInput: call.rawInput,
          }) ?? call.identity;
        mergeToolContent(call, update.content);
        this.items[index] = call;
        break;
      }
      case 'plan': {
        const entries = (update as { entries?: unknown }).entries;
        if (Array.isArray(entries)) {
          this.plan = entries
            .map((e) => e as Record<string, unknown>)
            .filter((e) => typeof e.content === 'string')
            .map((e) => ({
              content: e.content as string,
              priority: typeof e.priority === 'string' ? e.priority : undefined,
              status: typeof e.status === 'string' ? e.status : undefined,
            }));
        }
        break;
      }
      case 'usage_update': {
        const u = update as { used?: unknown; size?: unknown };
        this.tokenUsage = {
          used: typeof u.used === 'number' ? u.used : undefined,
          size: typeof u.size === 'number' ? u.size : undefined,
        };
        break;
      }
      default: {
        const usage = (update as { usage?: { used?: number; size?: number } }).usage;
        if (usage !== undefined) this.tokenUsage = { used: usage.used, size: usage.size };
        break;
      }
    }
  }
}

export function threadHasUserMessage(model: Pick<ThreadRenderModel, 'items'>): boolean {
  return model.items.some(
    (item) => item.kind === 'message' && item.role === 'user' && item.unsent !== true,
  );
}

export function buildThreadRenderModel(
  events: readonly ThreadEvent[],
  agent: CodexLegacyAgentIdentity | null,
): ThreadRenderModel {
  return new ThreadRenderModelBuilder(agent).sync(events);
}

export type PermissionOutcome =
  | { kind: 'approved'; auto: boolean; optionName: string | null }
  | { kind: 'denied'; auto: boolean; optionName: string | null }
  | { kind: 'dismissed' }
  | null;

export function resolvePermissionOutcome(
  item: Extract<RenderedItem, { kind: 'permission' }>,
): PermissionOutcome {
  const resolved = item.resolved;
  if (resolved === null) return null;
  if (resolved.optionId === null) {
    return resolved.auto
      ? { kind: 'dismissed' }
      : { kind: 'denied', auto: false, optionName: null };
  }
  const chosen = item.options.find((option) => option.optionId === resolved.optionId);
  if (chosen === undefined) {
    return { kind: 'dismissed' };
  }
  const denied = chosen.kind.startsWith('reject');
  const approved = chosen.kind.startsWith('allow');
  if (!denied && !approved) return { kind: 'dismissed' };
  return {
    kind: denied ? 'denied' : 'approved',
    auto: resolved.auto,
    optionName: chosen.name,
  };
}

function messageId(update: SessionUpdate): string {
  const id = (update as { messageId?: unknown }).messageId;
  return typeof id === 'string' ? id : 'default';
}

function normalizeLocations(locations: unknown): Array<{ path: string; line?: number }> {
  if (!Array.isArray(locations)) return [];
  return locations
    .map((l) => l as { path?: unknown; line?: unknown })
    .filter((l) => typeof l.path === 'string')
    .map((l) => ({
      path: l.path as string,
      line: typeof l.line === 'number' ? l.line : undefined,
    }));
}

function isSameFailure(a: RenderedNotice, b: RenderedNotice): boolean {
  if (a.tone !== b.tone) return false;
  if (a.text !== b.text) return false;
  if ((a.failure === null) !== (b.failure === null)) return false;
  if (a.failure !== null && b.failure !== null) {
    if (a.failure.reason !== b.failure.reason) return false;
    if (
      a.failure.reason === 'session-setup' &&
      b.failure.reason === 'session-setup' &&
      a.failure.explanation !== b.failure.explanation
    )
      return false;
    if (a.failure.installReason !== b.failure.installReason) return false;
    if ((a.failure.agentMessage ?? '') !== (b.failure.agentMessage ?? '')) return false;
    if ((a.failure.machineDetail ?? '') !== (b.failure.machineDetail ?? '')) return false;
    if (!isSameExit(a.failure.exit, b.failure.exit)) return false;
  }
  return true;
}

function isSameExit(a: ThreadFailureDetail['exit'], b: ThreadFailureDetail['exit']): boolean {
  if (a === undefined || b === undefined) return a === b;
  return a.cause === b.cause && a.exitCode === b.exitCode && a.signal === b.signal;
}

function mergeToolContent(call: RenderedToolCall, content: unknown): void {
  if (!Array.isArray(content)) return;
  for (const block of content) {
    const b = block as Record<string, unknown>;
    if (b.type === 'diff' && typeof b.path === 'string' && typeof b.newText === 'string') {
      call.diffs.push({
        path: b.path,
        oldText: typeof b.oldText === 'string' ? b.oldText : null,
        newText: b.newText,
      });
    } else if (b.type === 'terminal' && typeof b.terminalId === 'string') {
      if (!call.terminalIds.includes(b.terminalId)) call.terminalIds.push(b.terminalId);
    } else if (b.type === 'content') {
      const text = textFromContent(b.content);
      if (text !== null) call.content.push(text);
    } else {
      const text = textFromContent(b);
      if (text !== null) call.content.push(text);
    }
  }
}
