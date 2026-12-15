import { isDeepStrictEqual } from 'node:util';
import {
  type OkTerminalDockStateWriteResult,
  type OkTerminalLayoutWrite,
  parseAgentsSplit,
} from '@inkeep/openknowledge-core/desktop-bridge';
import {
  type AppState,
  getTerminalDockState,
  type PersistedTerminalDockState,
  parseTerminalLayout,
  setTerminalDockState,
  setTerminalLayout,
} from './state-store';
import type { AgentsDockOrder } from './terminal-dock-memory';
import type { TerminalShutdownSession } from './terminal-manager';

interface CommitTerminalDockStateInput {
  readonly current: AppState;
  readonly stateKey: string;
  readonly update: Partial<PersistedTerminalDockState>;
  readonly save: (state: AppState) => boolean;
}

export function commitTerminalDockState({
  current,
  stateKey,
  update,
  save,
}: CommitTerminalDockStateInput): {
  readonly state: AppState;
  readonly result: OkTerminalDockStateWriteResult;
} {
  const retained = getTerminalDockState(current, stateKey);
  const next = setTerminalDockState(current, stateKey, { ...retained, ...update });
  if (isDeepStrictEqual(getTerminalDockState(next, stateKey), retained)) {
    return { state: current, result: { ok: true } };
  }
  if (!save(next)) return { state: current, result: { ok: false, reason: 'persist-failed' } };
  return { state: next, result: { ok: true } };
}

export function rememberAgentsOrder(
  write: { readonly order: string[]; readonly activeKey: string | null; readonly split: unknown },
  deps: {
    readonly remember: (order: AgentsDockOrder) => void;
    readonly persist: (
      update: Partial<PersistedTerminalDockState>,
    ) => OkTerminalDockStateWriteResult;
  },
): OkTerminalDockStateWriteResult {
  const split = parseAgentsSplit(write.split);
  const agentsOrder: AgentsDockOrder =
    split === undefined
      ? { order: write.order, activeKey: write.activeKey }
      : { order: write.order, activeKey: write.activeKey, split };
  deps.remember(agentsOrder);
  return deps.persist({ agentsOrder });
}

export interface TerminalTabShutdownState {
  readonly cwd: string | null;
  readonly programRunning: boolean | null;
}

export function shutdownStateByStateKey(
  sessions: readonly TerminalShutdownSession[],
  wroteSnapshot: (windowId: number, stateKey: string) => boolean,
): Map<string, Map<number, TerminalTabShutdownState>> {
  const byStateKey = new Map<string, Map<number, TerminalTabShutdownState>>();
  for (const { windowId, scope, ordinal, cwd, programRunning } of sessions) {
    if (scope === null || !wroteSnapshot(windowId, scope)) continue;
    const byOrdinal = byStateKey.get(scope) ?? new Map<number, TerminalTabShutdownState>();
    byOrdinal.set(ordinal, { cwd, programRunning });
    byStateKey.set(scope, byOrdinal);
  }
  return byStateKey;
}

export function commitTerminalShutdownState({
  current,
  stateKey,
  byOrdinal,
  save,
}: {
  readonly current: AppState;
  readonly stateKey: string;
  readonly byOrdinal: ReadonlyMap<number, TerminalTabShutdownState>;
  readonly save: (state: AppState) => boolean;
}): {
  readonly state: AppState;
  readonly result: OkTerminalDockStateWriteResult;
} {
  const { terminalSnapshot } = getTerminalDockState(current, stateKey);
  return commitTerminalDockState({
    current,
    stateKey,
    update: {
      terminalSnapshot: {
        ...terminalSnapshot,
        tabs: terminalSnapshot.tabs.map((tab) => {
          const ended = byOrdinal.get(tab.ordinal);
          if (ended === undefined) return tab;
          const { launch, ...rest } = tab;
          return {
            ...rest,
            ...(ended.cwd === null ? {} : { cwd: ended.cwd }),
            ...(launch === undefined || ended.programRunning === false ? {} : { launch }),
          };
        }),
      },
    },
    save,
  });
}

function isPlainObject(raw: unknown): raw is Record<string, unknown> {
  return typeof raw === 'object' && raw !== null && !Array.isArray(raw);
}

export function parseTerminalLayoutWrite(raw: unknown): OkTerminalLayoutWrite | null {
  if (!isPlainObject(raw)) return null;
  const { intent, layout: requested } = raw;
  if ((intent !== 'choice' && intent !== 'seed') || !isPlainObject(requested)) return null;
  const layout = parseTerminalLayout(requested);
  if (requested.placement !== undefined && layout.placement === undefined) return null;
  if (requested.rightWidth !== undefined && layout.rightWidth === undefined) return null;
  return { intent, layout };
}

export function commitTerminalLayout({
  current,
  write,
  save,
}: {
  readonly current: AppState;
  readonly write: OkTerminalLayoutWrite;
  readonly save: (state: AppState) => boolean;
}): {
  readonly state: AppState;
  readonly result: OkTerminalDockStateWriteResult;
} {
  const next = setTerminalLayout(current, write);
  if (isDeepStrictEqual(next.terminalLayout, current.terminalLayout)) {
    return { state: current, result: { ok: true } };
  }
  if (!save(next)) return { state: current, result: { ok: false, reason: 'persist-failed' } };
  return { state: next, result: { ok: true } };
}

export function resolveRestoredAgentPanelVisible({
  inMemory,
  persisted,
}: {
  readonly inMemory: boolean | undefined;
  readonly persisted: PersistedTerminalDockState | null | undefined;
}): boolean {
  return inMemory ?? persisted?.agentPanelVisible ?? false;
}

export function resolveRestoredAgentsOrder({
  inMemory,
  persisted,
}: {
  readonly inMemory: AgentsDockOrder | undefined;
  readonly persisted: PersistedTerminalDockState | null | undefined;
}): AgentsDockOrder | undefined {
  return inMemory ?? persisted?.agentsOrder;
}

export interface DockVisibilityUpdateDeps {
  readonly rememberForWindow: (visible: boolean) => void;
  readonly persist: (visible: boolean) => OkTerminalDockStateWriteResult;
  readonly warnPersistFailed: (reason: string) => void;
}

export function applyDockVisibilityUpdate(deps: DockVisibilityUpdateDeps, visible: boolean): void {
  deps.rememberForWindow(visible);
  const result = deps.persist(visible);
  if (!result.ok) deps.warnPersistFailed(result.reason);
}
