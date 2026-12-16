import type {
  ApplyIntent,
  ApplyReport,
  HostSnapshot,
} from '@inkeep/openknowledge-core/agent-registry';
import type { OkDesktopBridge } from '@inkeep/openknowledge-core/desktop-bridge';
import {
  classifyPublicApiError,
  publicApiResponseIssueFields,
} from '@inkeep/openknowledge-core/public-api';
import type { AgentIntegrationsApplySuccess } from '@inkeep/openknowledge-core/schemas/api';
import { connectLocalApi } from './local-api-client';

export interface ApplyAgentConnectionsResult {
  readonly ok: boolean;
  readonly report: ApplyReport;
  readonly snapshot: HostSnapshot | null;
  readonly error?: string;
  readonly unavailable?: boolean;
  readonly devBuild?: boolean;
}

const EMPTY_REPORT: ApplyReport = { actions: [], conflicts: [], withheld: [] };

export function applyFailure(error?: unknown): ApplyAgentConnectionsResult {
  if (error === undefined) return { ok: false, report: EMPTY_REPORT, snapshot: null };
  return {
    ok: false,
    report: EMPTY_REPORT,
    snapshot: null,
    error: error instanceof Error ? error.message : String(error),
  };
}

function applyFailureMessage(err: unknown): string {
  const issues = publicApiResponseIssueFields(err);
  if (issues.length > 0) {
    console.warn('[agent-connections] response schema drift', { issues });
    return `Unexpected response shape at ${issues.join(', ')}`;
  }
  const { source, status } = classifyPublicApiError(err);
  const message = err instanceof Error ? err.message : String(err);
  return source === 'api' && status !== undefined ? `HTTP ${status} ${message}`.trimEnd() : message;
}

function reportSucceeded(report: ApplyReport): boolean {
  return (
    report.conflicts.length === 0 && report.actions.every((action) => action.errorId === undefined)
  );
}

async function applyThroughDesktop(
  bridge: OkDesktopBridge,
  intents: readonly ApplyIntent[],
): Promise<ApplyAgentConnectionsResult> {
  try {
    const result = await bridge.agentIntegrations.apply({ intents });
    if (result.ok) return { ok: true, report: result.report, snapshot: result.snapshot };
    return {
      ok: false,
      report: result.report,
      snapshot: result.snapshot,
      error: result.error,
      ...(result.unavailable === true ? { unavailable: true } : {}),
      ...(result.devBuild === true ? { devBuild: true } : {}),
    };
  } catch (err) {
    return applyFailure(err);
  }
}

async function requestAgentConnectionIntents(
  intents: readonly ApplyIntent[],
  options?: { readonly webSignal?: AbortSignal },
): Promise<ApplyAgentConnectionsResult> {
  const bridge = globalThis.window?.okDesktop;
  if (bridge !== undefined) return applyThroughDesktop(bridge, intents);

  let applied: AgentIntegrationsApplySuccess;
  try {
    const api = await connectLocalApi({ validation: 'full' });
    if (api === undefined) return applyFailure('apply agent connections: no local server');
    applied = await api.agents.applyIntegrations(
      { intents: intents.map(({ satisfierId, desired }) => ({ satisfierId, desired })) },
      { signal: options?.webSignal },
    );
  } catch (err) {
    return applyFailure(applyFailureMessage(err));
  }

  const report = {
    actions: applied.actions.map(({ method, errorId, ...step }) => ({
      ...step,
      kind: method,
      ...(errorId === null ? {} : { errorId }),
    })),
    conflicts: applied.conflicts.map(({ code, satisfiers, agents, ...conflict }) => ({
      ...conflict,
      kind: code,
      satisfierIds: satisfiers.map(({ satisfierId }) => satisfierId),
      agentIds: agents.map(({ agentId }) => agentId),
    })),
    withheld: applied.withheld,
  } as unknown as ApplyReport;
  return {
    ok: reportSucceeded(report),
    report,
    snapshot: applied.snapshot as unknown as HostSnapshot,
  };
}

const connectionChangeListeners = new Set<(result: ApplyAgentConnectionsResult) => void>();

export function subscribeAgentConnectionChanges(
  listener: (result: ApplyAgentConnectionsResult) => void,
): () => void {
  connectionChangeListeners.add(listener);
  return () => {
    connectionChangeListeners.delete(listener);
  };
}

export async function applyAgentConnectionIntents(
  intents: readonly ApplyIntent[],
  options?: { readonly webSignal?: AbortSignal },
): Promise<ApplyAgentConnectionsResult> {
  const result = await requestAgentConnectionIntents(intents, options);
  if (intents.length > 0) {
    const listeners = [...connectionChangeListeners];
    for (const listener of listeners) {
      try {
        listener(result);
      } catch (err) {
        console.warn('[agent-connections] change listener failed:', err);
      }
    }
  }
  return result;
}
