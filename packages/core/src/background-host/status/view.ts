import { placeKey } from '../../names/keys.ts';
import type { AppChatState } from '../control/app-chats.ts';
import { MENU_COPY } from '../presentation/copy.ts';
import type { MenuAttention } from './attention.ts';
import { menuPlatform } from './layout.ts';
import type {
  CloudListReach,
  CloudReach,
  MenuFolderSync,
  MenuMcpState,
  MenuModel,
  MenuServingState,
} from './model.ts';
import {
  agentRecency,
  LOCAL_START_FAILED_STATUS,
  localStartProblem,
  machineName,
  reachSummary,
  servingText,
  syncText,
} from './text.ts';

export type MenuTone = 'active' | 'ok' | 'syncing' | 'warning' | 'muted';

export interface MenuRow {
  readonly id: string;
  readonly name: string;
  readonly detail: string;
  readonly status: string;
  readonly tone: MenuTone;
  readonly link: string | null;
  readonly serving?: MenuServingState;
  readonly startProblem?: string;
  readonly sync?: MenuFolderSync | null;
  readonly bound?: boolean;
}

export interface MenuFolderRow {
  readonly id: string;
  readonly name: string;
  readonly folder: string;
  readonly sync: MenuFolderSync | null;
  readonly link: string | null;
}

interface MenuAgentRow {
  readonly id?: string;
  readonly name: string;
  readonly clientName: string | null;
  readonly seen: string;
  readonly folder: string;
  readonly pid: number | null;
  readonly inApp: boolean;
  readonly link: string | null;
  readonly lastSeen: number;
  readonly chatState: AppChatState | null;
  readonly projectName: string | null;
  readonly place?: string;
}

export interface MenuView {
  readonly product: string;
  readonly attention: MenuAttention;
  readonly mcp?: {
    readonly state: MenuMcpState;
    readonly localUrl: string | null;
    readonly port: number;
    readonly agents: number;
  };
  readonly cloudMcpUrl?: string | null;
  readonly summary: string;
  readonly machine: string;
  readonly reach: CloudReach;
  readonly signedOut?: boolean;
  readonly local: readonly MenuRow[];
  readonly cloud: readonly MenuRow[];
  readonly agents: readonly MenuAgentRow[];
  readonly folders: readonly MenuFolderRow[];
  readonly openProjects?: readonly string[];
}

function tildePath(path: string, home: string): string {
  return home && (path === home || path.startsWith(`${home}/`))
    ? `~${path.slice(home.length)}`
    : path;
}

export function keepsFolderState(sync: MenuFolderSync): boolean {
  return (
    sync.phase === 'needs-attention' ||
    sync.phase === 'error' ||
    (sync.phase === 'paused' &&
      sync.connecting !== true &&
      (sync.pauseReason !== null || (sync.holds?.length ?? 0) > 0))
  );
}

function folderSync(sync: MenuFolderSync | null, offline: boolean): MenuFolderSync | null {
  return sync === null || !offline || keepsFolderState(sync) ? sync : { ...sync, phase: 'offline' };
}

export function folderStatus(sync: MenuFolderSync | null, offline: boolean, now: number): string {
  return syncText(
    folderSync(sync, offline) ?? {
      phase: offline ? 'offline' : 'starting',
      pending: 0,
      lastSyncedAt: null,
      pauseReason: null,
    },
    now,
  );
}

export function syncTone(sync: MenuFolderSync | null): MenuTone {
  if (sync === null) return 'muted';
  switch (sync.phase) {
    case 'needs-attention':
    case 'error':
      return 'warning';
    case 'paused':
      return sync.connecting === true ||
        (sync.pauseReason === null && (sync.holds?.length ?? 0) === 0)
        ? 'muted'
        : 'warning';
    case 'offline':
      return sync.pending > 0 ? 'warning' : 'muted';
    case 'syncing':
    case 'downloading':
      return 'syncing';
    case 'up-to-date':
      return 'ok';
    case 'starting':
    case 'repairing':
      return 'muted';
  }
}

function wireReach(reach: CloudListReach): CloudReach {
  return reach === 'unavailable' ? 'unknown' : reach;
}

export function menuView(
  model: MenuModel,
  options: {
    readonly home: string;
    readonly now: number;
    readonly platform: string;
    readonly scheme: string;
  },
): MenuView {
  const link = (brain: string | null) =>
    brain === null ? null : `${options.scheme}://open?brain=${encodeURIComponent(brain)}`;
  const chatLink = (agent: MenuModel['agents'][number]): string | null => {
    if (!agent.inApp || agent.threadId === null) return null;
    const thread = `&thread=${encodeURIComponent(agent.threadId)}`;
    if (agent.home !== undefined)
      return `${options.scheme}://open?home=${encodeURIComponent(placeKey(agent.home))}${thread}`;
    return agent.project === null ? null : `${link(agent.project)}${thread}`;
  };
  const machine = machineName(options.platform);
  const offline = model.cloud.reach === 'offline';
  return {
    product: model.product,
    attention: model.attention,
    ...(model.mcp === undefined
      ? {}
      : {
          mcp: {
            state: model.mcp.state,
            localUrl: model.mcp.localUrl,
            port: model.mcp.port,
            agents: model.mcp.connections,
          },
        }),
    ...(model.cloudMcpUrl === undefined ? {} : { cloudMcpUrl: model.cloudMcpUrl }),
    summary: reachSummary(model, machine),
    machine,
    reach: wireReach(model.cloud.reach),
    ...(model.cloud.signedOut === true ? { signedOut: true } : {}),
    local: model.local.map((brain): MenuRow => {
      const row: MenuRow = {
        id: brain.id,
        name: brain.name,
        detail: tildePath(brain.path, options.home),
        status: servingText(brain.serving),
        link: link(brain.path),
        serving: brain.serving,
        tone:
          brain.serving === 'running'
            ? 'active'
            : brain.serving === 'crashed'
              ? 'warning'
              : 'muted',
      };
      const startProblem =
        brain.startFailure === undefined ? null : localStartProblem(brain.startFailure);
      return startProblem === null
        ? row
        : { ...row, status: LOCAL_START_FAILED_STATUS, tone: 'warning', startProblem };
    }),
    cloud: model.cloud.projects.map((brain) => {
      const folder = brain.folder === null ? null : tildePath(brain.folder, options.home);
      if (folder === null)
        return {
          id: brain.id,
          name: brain.name,
          detail: `Not on ${machine}`,
          status: offline ? 'Unavailable until online' : 'Cloud only',
          tone: 'muted',
          link: link(brain.url),
          sync: null,
          bound: false,
        };
      const sync = folderSync(brain.sync, offline);
      return {
        id: brain.id,
        name: brain.name,
        detail: offline
          ? `Files on ${machine} in ${folder}`
          : sync?.phase === 'up-to-date'
            ? `Synced to ${folder}`
            : `Folder ${folder}`,
        status: folderStatus(brain.sync, offline, options.now),
        tone: syncTone(sync),
        link: link(brain.url),
        sync: brain.sync,
        bound: true,
      };
    }),
    agents: model.agents.map((agent) => {
      const placeName = agent.home === undefined ? agent.projectName : MENU_COPY.homeChatPlace;
      return {
        id: agent.id,
        name: agent.name,
        clientName: agent.clientName,
        seen: agentRecency(agent.lastSeen, options.now),
        folder: agent.inApp
          ? (placeName ?? '')
          : agent.cwd === null
            ? ''
            : tildePath(agent.cwd, options.home),
        pid: agent.pid,
        inApp: agent.inApp,
        link: chatLink(agent),
        lastSeen: agent.lastSeen,
        chatState: agent.chatState,
        projectName: placeName,
        ...(agent.home === undefined
          ? {}
          : {
              place: MENU_COPY.homePlace(
                agent.home,
                menuPlatform(options.platform),
                agent.homeName,
              ),
            }),
      };
    }),
    folders: model.folders.map((binding) => ({
      id: binding.id,
      name: binding.name,
      folder: tildePath(binding.folder, options.home),
      sync: binding.sync,
      link: link(binding.url),
    })),
    ...(model.openProjects === undefined ? {} : { openProjects: model.openProjects }),
  };
}
