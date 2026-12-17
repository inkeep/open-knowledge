import type {
  ThreadClickLead,
  ThreadEarlyStart,
  ThreadStatus,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import type { SessionOpenMethod } from './agent-session.ts';
import type { ResolvedLaunch } from './launch.ts';
import type { EarlyStartMiss, UnclaimedStopReason } from './unclaimed-agent.ts';

export type OpenStep =
  | 'savedLog'
  | 'registry'
  | 'readiness'
  | 'workspace'
  | 'launchCheck'
  | 'consent'
  | 'packageProbe'
  | 'packageInstall'
  | 'npmCache'
  | 'loginShellPath'
  | 'projectSkill'
  | 'cloudMcp'
  | 'cloudMcpWait'
  | 'sandboxEnv'
  | 'modelCatalog'
  | 'harnessMcpProbe'
  | 'sessionMeta'
  | 'agentStart'
  | 'mcpServers'
  | 'projectConfig'
  | 'session'
  | 'replayQuiescence'
  | 'sessionSettings';

export type OpenKind = 'new' | 'resume' | 'retry';

export type AgentStartRoute = 'installed-command' | 'npx';

export type EarlyStartOutcome = ThreadEarlyStart | 'unclaimed';

export interface EarlyStartClaim {
  readonly receivedAt: number;
  readonly clickLead: ThreadClickLead | undefined;
  readonly claimedWhile: ThreadStatus;
  readonly heldForMs: number;
}

export interface OpenSpan {
  readonly step: OpenStep;
  readonly startMs: number;
  readonly ms: number;
}

export type OpenTimelineReading = {
  readonly msTotal: number;
  readonly msFromClick?: number;
  readonly clickLead?: ThreadClickLead;
  readonly sessionMethod?: SessionOpenMethod;
  readonly agentStartRoute?: AgentStartRoute;
  readonly installedCommandFellBack?: true;
  readonly earlyStart?: EarlyStartOutcome;
  readonly earlyStartMiss?: UnclaimedStopReason;
  readonly earlyStartMissAgeMs?: number;
  readonly claimedWhile?: ThreadStatus;
  readonly heldForMs?: number;
  readonly msFromCreate?: number;
  readonly steps: Readonly<Partial<Record<OpenStep, number>>>;
  readonly spans: readonly OpenSpan[];
};

export type SettledOpen = OpenTimelineReading & {
  readonly threadId: string;
  readonly agentId: string;
  readonly openKind: OpenKind;
  readonly launchKind: ResolvedLaunch['kind'] | undefined;
  readonly status: ThreadStatus;
};

interface TimedSpan {
  readonly step: OpenStep;
  readonly startedAt: number;
  readonly endedAt: number;
}

export class OpenTimeline {
  private readonly now: () => number;
  private readonly startedAt: number;
  private readonly clickLead: ThreadClickLead | undefined;
  private readonly timed: TimedSpan[] = [];
  private sessionMethod: SessionOpenMethod | undefined;
  private agentStartRoute: AgentStartRoute | undefined;
  private installedCommandFellBack = false;
  private claim: EarlyStartClaim | undefined;
  private earlyStartMiss: EarlyStartMiss | undefined;

  constructor(now: () => number, clickLead?: ThreadClickLead) {
    this.now = now;
    this.startedAt = now();
    this.clickLead = clickLead;
  }

  begin(step: OpenStep): () => void {
    const startedAt = this.now();
    return () => {
      this.timed.push({ step, startedAt, endedAt: this.now() });
    };
  }

  ended(step: OpenStep, ms: number): void {
    const endedAt = this.now();
    this.timed.push({ step, startedAt: endedAt - ms, endedAt });
  }

  async time<T>(step: OpenStep, work: () => Promise<T>): Promise<T> {
    const end = this.begin(step);
    try {
      return await work();
    } finally {
      end();
    }
  }

  noteSessionMethod(method: SessionOpenMethod): void {
    this.sessionMethod = method;
  }

  noteAgentStartRoute(route: AgentStartRoute): void {
    this.agentStartRoute = route;
  }

  noteInstalledCommandFallBack(): void {
    this.installedCommandFellBack = true;
  }

  noteClaim(claim: EarlyStartClaim): void {
    this.claim = claim;
  }

  noteEarlyStartMiss(miss: EarlyStartMiss): void {
    this.earlyStartMiss = miss;
  }

  read(): OpenTimelineReading {
    const readAt = this.now();
    const msTotal = Math.round(readAt - this.startedAt);
    const spans = this.timed
      .toSorted((a, b) => a.startedAt - b.startedAt)
      .map(({ step, startedAt, endedAt }): OpenSpan => {
        const startMs = Math.round(startedAt - this.startedAt);
        return { step, startMs, ms: Math.round(endedAt - this.startedAt) - startMs };
      });
    const steps: Partial<Record<OpenStep, number>> = {};
    for (const span of spans) steps[span.step] = (steps[span.step] ?? 0) + span.ms;
    return {
      msTotal,
      ...this.clickReading(readAt, msTotal),
      ...(this.sessionMethod === undefined ? {} : { sessionMethod: this.sessionMethod }),
      ...(this.agentStartRoute === undefined ? {} : { agentStartRoute: this.agentStartRoute }),
      ...(this.installedCommandFellBack ? { installedCommandFellBack: true as const } : {}),
      steps,
      spans,
    };
  }

  private clickReading(readAt: number, msTotal: number): Partial<OpenTimelineReading> {
    const { claim } = this;
    if (claim === undefined) {
      return {
        ...(this.clickLead === undefined
          ? {}
          : { msFromClick: this.clickLead.msToCreateFrame + msTotal, clickLead: this.clickLead }),
        ...(this.earlyStartMiss === undefined
          ? {}
          : {
              earlyStart: 'missed',
              earlyStartMiss: this.earlyStartMiss.reason,
              earlyStartMissAgeMs: this.earlyStartMiss.ageMs,
            }),
      };
    }
    const msFromCreate = Math.round(readAt - claim.receivedAt);
    return {
      ...(claim.clickLead === undefined
        ? {}
        : {
            msFromClick: claim.clickLead.msToCreateFrame + msFromCreate,
            clickLead: claim.clickLead,
          }),
      earlyStart: 'claimed',
      claimedWhile: claim.claimedWhile,
      heldForMs: claim.heldForMs,
      msFromCreate,
    };
  }
}
