import { cloudBrainBaseUrl } from '../../cloud-brain-url.ts';
import { cloudFolderGitPause, isCloudFolderLockUnreadable } from '../../cloud-folder-sync.ts';
import {
  CLOUD_FOLDER_REACHABLE_PHASES,
  type CloudFolderPauseReason,
  type CloudFolderPhase,
  type CloudFolderSafetyHold,
  type CloudFolderState,
  type CloudFolderStuckReason,
  cloudFolderRestartAction,
  cloudFolderStartRetrying,
  cloudFolderStuckNeedsAttention,
  cloudFolderStuckStopped,
  folderSyncNeedsEditAccess,
  isCloudFolderStuckReason,
  isFolderSyncConnectingHold,
  isFolderSyncRegistrationPendingHold,
} from '../../desktop-bridge.ts';
import type { PlaceRef } from '../../names/references.ts';
import type { FolderSyncPauseKind } from '../../schemas/folder-sync.ts';
import type { AppChatState } from '../control/app-chats.ts';
import type { BrainServerStartFailureKind } from '../control/brain-server.ts';
import { type MenuAttention, menuSignal } from './attention.ts';

export type CloudReach = 'online' | 'offline' | 'signed-out' | 'unknown';

export type CloudListReach = CloudReach | 'unavailable';

export type MenuServingState = 'idle' | 'starting' | 'running' | 'stopped' | 'crashed';

export interface MenuAgent {
  readonly id: string;
  readonly name: string;
  readonly clientName: string | null;
  readonly lastSeen: number;
  readonly chatState: AppChatState | null;
  readonly cwd: string | null;
  readonly pid: number | null;
  readonly inApp: boolean;
  readonly threadId: string | null;
  readonly projectSelector: string | null;
  readonly projectId: string | null;
  readonly home?: PlaceRef;
  readonly homeName?: string;
}

interface MenuModelAgent extends MenuAgent {
  readonly project: string | null;
  readonly projectName: string | null;
}

export interface LocalStartFailure {
  readonly kind: BrainServerStartFailureKind;
  readonly message: string;
}

export interface MenuLocalBrain {
  readonly id: string;
  readonly name: string;
  readonly path: string;
  readonly serving: MenuServingState;
  readonly startFailure?: LocalStartFailure;
  readonly lastTouched: number | null;
}

export interface MenuStuckFile {
  readonly relPath: string;
  readonly reason: CloudFolderStuckReason | null;
  readonly limitBytes: number | null;
  readonly clashesWith?: string;
  readonly canKeepAsFile?: boolean;
  readonly stopped?: 'exhausted' | 'identity-uncertain';
}

export interface MenuGitPause {
  readonly kind: FolderSyncPauseKind;
  readonly lockedBranch: string | null;
  readonly checkedOutBranch: string | null;
}

export interface MenuFolderSync {
  readonly phase: CloudFolderPhase;
  readonly pending: number;
  readonly lastSyncedAt: number | null;
  readonly pauseReason: CloudFolderPauseReason | null;
  readonly holds?: readonly string[];
  readonly registrationPending?: boolean;
  readonly connecting?: boolean;
  readonly requiresEditAccess?: true;
  readonly stuck?: readonly MenuStuckFile[];
  readonly retrying?: boolean;
  readonly gitPause?: MenuGitPause;
  readonly stopped?: true;
}

function gitPauseOf(holds: readonly CloudFolderSafetyHold[]): MenuGitPause | undefined {
  const pauses = holds.flatMap((hold): readonly MenuGitPause[] =>
    isCloudFolderLockUnreadable(hold)
      ? [{ kind: 'lock_unreadable', lockedBranch: null, checkedOutBranch: null }]
      : (cloudFolderGitPause(hold)?.pauses ?? []),
  );
  const pause = pauses.find(({ kind }) => kind !== 'busy') ?? pauses[0];
  return pause === undefined
    ? undefined
    : {
        kind: pause.kind,
        lockedBranch: pause.lockedBranch,
        checkedOutBranch: pause.checkedOutBranch,
      };
}

export function menuFolderSync(
  state: Pick<
    CloudFolderState,
    | 'phase'
    | 'pending'
    | 'lastSyncedAt'
    | 'pauseReason'
    | 'safety'
    | 'stuck'
    | 'startRetry'
    | 'restartable'
  >,
): MenuFolderSync {
  const holds = state.safety?.holds ?? [];
  const gitPause = gitPauseOf(holds);
  const retrying = cloudFolderStartRetrying(state);
  const outcomeChecking = holds.filter((hold) => hold.kind === 'outcome-checking');
  return {
    phase: state.phase,
    pending: state.pending,
    lastSyncedAt: state.lastSyncedAt,
    pauseReason: state.pauseReason,
    holds: holds.map((hold) => hold.kind),
    ...(holds.some(folderSyncNeedsEditAccess) ? { requiresEditAccess: true } : {}),
    registrationPending:
      outcomeChecking.length > 0 && outcomeChecking.every(isFolderSyncRegistrationPendingHold),
    connecting:
      state.phase === 'paused' &&
      state.pauseReason === null &&
      holds.length > 0 &&
      holds.every(isFolderSyncConnectingHold),
    stuck: state.stuck
      .filter((doc) => cloudFolderStuckNeedsAttention(doc))
      .map((doc) => ({
        relPath: doc.relPath,
        reason: isCloudFolderStuckReason(doc.reason) ? doc.reason : null,
        limitBytes: doc.limitBytes ?? null,
        ...(doc.clashesWith === undefined ? {} : { clashesWith: doc.clashesWith }),
        ...(doc.canKeepAsFile === undefined ? {} : { canKeepAsFile: doc.canKeepAsFile }),
        ...(cloudFolderStuckStopped(doc)
          ? {
              stopped:
                doc.recovery?.identityUncertain === true
                  ? ('identity-uncertain' as const)
                  : ('exhausted' as const),
            }
          : {}),
      })),
    ...(retrying ? { retrying: true } : {}),
    ...(gitPause === undefined ? {} : { gitPause }),
    ...((state.pauseReason === null || state.pauseReason === 'crashed') &&
    cloudFolderRestartAction(state) === 'restart'
      ? { stopped: true as const }
      : {}),
  };
}

export interface MenuCloudBrain {
  readonly id: string;
  readonly name: string;
  readonly url: string | null;
  readonly folder: string | null;
  readonly sync: MenuFolderSync | null;
  readonly lastTouched: number | null;
}

export interface MenuFolderBinding {
  readonly id: string;
  readonly name: string;
  readonly folder: string;
  readonly url: string | null;
  readonly sync: MenuFolderSync | null;
  readonly lastTouched: number | null;
}

export type MenuMcpState = 'ready' | 'port-in-use';

export interface MenuMcp {
  readonly state: MenuMcpState;
  readonly localUrl: string | null;
  readonly port: number;
  readonly connections: number;
}

export interface MenuModelFacts {
  readonly product: string;
  readonly mcp?: MenuMcp;
  readonly cloudMcpUrl?: string | null;
  readonly agents: readonly MenuModelAgent[];
  readonly local: readonly MenuLocalBrain[];
  readonly cloud: {
    readonly reach: CloudListReach;
    readonly signedOut?: boolean;
    readonly outdated?: boolean;
    readonly projects: readonly MenuCloudBrain[];
  };
  readonly folders: readonly MenuFolderBinding[];
  readonly openProjects?: readonly string[];
}

export interface MenuModel extends MenuModelFacts {
  readonly attention: MenuAttention;
}

export interface MenuActivity {
  agents(): MenuAgent[];
  lastTouched(brainId: string): number | null;
}

const byRecency = <T extends { readonly name: string; readonly lastTouched: number | null }>(
  a: T,
  b: T,
) => (b.lastTouched ?? 0) - (a.lastTouched ?? 0) || a.name.localeCompare(b.name);

function syncReachOffline(folders: Iterable<{ readonly sync: MenuFolderSync | null }>): boolean {
  const phases = [...folders].flatMap((bound) => (bound.sync === null ? [] : [bound.sync.phase]));
  return (
    phases.includes('offline') && !phases.some((phase) => CLOUD_FOLDER_REACHABLE_PHASES.has(phase))
  );
}

export const lastPathSegment = (path: string): string =>
  path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;

export function buildMenuModel(input: {
  readonly product: string;
  readonly mcp?: MenuMcp;
  readonly cloudMcpUrl?: string | null;
  readonly activity: MenuActivity;
  readonly local: readonly (Omit<MenuLocalBrain, 'lastTouched'> & {
    readonly selector: string | null;
  })[];
  readonly cloud: {
    readonly reach: CloudListReach;
    readonly accountSignedOut?: boolean;
    readonly outdated?: boolean;
    readonly origin: string | null;
    readonly projects: readonly {
      readonly id: string;
      readonly name: string;
      readonly backendId: string;
      readonly selector: string;
    }[];
  };
  readonly folders: ReadonlyMap<
    string,
    { readonly folder: string; readonly sync: MenuFolderSync | null }
  >;
  readonly openProjects?: readonly string[];
}): MenuModel {
  const cloudUrl = (backendId: string) =>
    input.cloud.origin === null ? null : cloudBrainBaseUrl(input.cloud.origin, backendId);
  const brainOf = (agent: MenuAgent): { target: string | null; name: string } | null => {
    const local = input.local.find(
      (brain) =>
        (agent.projectId !== null && brain.id === agent.projectId) ||
        (agent.projectSelector !== null && brain.selector === agent.projectSelector),
    );
    if (local) return { target: local.path, name: local.name };
    const cloud = input.cloud.projects.find(
      (brain) =>
        (agent.projectId !== null && brain.backendId === agent.projectId) ||
        (agent.projectSelector !== null && brain.selector === agent.projectSelector),
    );
    return cloud ? { target: cloudUrl(cloud.backendId), name: cloud.name } : null;
  };
  const facts: MenuModelFacts = {
    product: input.product,
    ...(input.mcp === undefined ? {} : { mcp: input.mcp }),
    ...(input.cloudMcpUrl === undefined ? {} : { cloudMcpUrl: input.cloudMcpUrl }),
    agents: input.activity.agents().map((agent) => {
      const brain = brainOf(agent);
      return { ...agent, project: brain?.target ?? null, projectName: brain?.name ?? null };
    }),
    local: input.local
      .map(({ selector: _selector, ...brain }) => ({
        ...brain,
        lastTouched: input.activity.lastTouched(brain.id),
      }))
      .sort(byRecency),
    cloud: {
      reach: syncReachOffline(input.folders.values()) ? 'offline' : input.cloud.reach,
      ...(input.cloud.accountSignedOut === true || input.cloud.reach === 'signed-out'
        ? { signedOut: true }
        : {}),
      ...(input.cloud.outdated === true ? { outdated: true } : {}),
      projects: input.cloud.projects
        .map((brain) => {
          const bound = input.folders.get(brain.backendId);
          return {
            id: brain.id,
            name: brain.name,
            url: cloudUrl(brain.backendId),
            folder: bound?.folder ?? null,
            sync: bound?.sync ?? null,
            lastTouched: input.activity.lastTouched(brain.id),
          };
        })
        .sort(byRecency),
    },
    folders: [...input.folders]
      .map(([backendId, bound]) => {
        const listed = input.cloud.projects.find((brain) => brain.backendId === backendId);
        const id = listed?.id ?? backendId;
        return {
          id,
          name: listed?.name ?? lastPathSegment(bound.folder),
          folder: bound.folder,
          url: cloudUrl(backendId),
          sync: bound.sync,
          lastTouched: input.activity.lastTouched(id),
        };
      })
      .sort(byRecency),
    ...(input.openProjects === undefined ? {} : { openProjects: input.openProjects }),
  };
  return { ...facts, attention: menuSignal(facts) };
}
