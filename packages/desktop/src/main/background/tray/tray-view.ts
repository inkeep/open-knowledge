import { isCloudFolderStuckReason } from '@inkeep/openknowledge-core/desktop-bridge';
import {
  APP_CHAT_STATES,
  type AppChatState,
  hostDown,
  type LaunchLimitCause,
  MENU_NEED_KINDS,
  type MenuAttention,
  type MenuFolderSync,
  type MenuGitPause,
  type MenuHost,
  type MenuLayoutView,
  type MenuNeed,
  type MenuNeedKind,
  type MenuServingState,
  type MenuSettingsSection,
  type MenuStuckFile,
  type MenuView,
} from '@inkeep/openknowledge-core/server';
import { z } from 'zod';
import { parseHomeChatUrl, parseOpenKnowledgeUrl, parseScreenUrl } from '../../url-scheme.ts';

export type MenuLog = (fields: Record<string, unknown>, message: string) => void;

type MenuMcpState = NonNullable<MenuView['mcp']>['state'];
type FolderPhase = MenuFolderSync['phase'];
type PauseReason = NonNullable<MenuFolderSync['pauseReason']>;
type StuckStop = NonNullable<MenuStuckFile['stopped']>;

const REACHES: Record<MenuView['reach'], true> = {
  online: true,
  offline: true,
  'signed-out': true,
  unknown: true,
};
const SERVING: Record<MenuServingState, true> = {
  idle: true,
  starting: true,
  running: true,
  stopped: true,
  crashed: true,
};
const PHASES: Record<FolderPhase, true> = {
  starting: true,
  downloading: true,
  'up-to-date': true,
  syncing: true,
  offline: true,
  repairing: true,
  paused: true,
  'needs-attention': true,
  error: true,
};
const PAUSE_REASONS: Record<PauseReason, true> = {
  'signed-out': true,
  auth: true,
  locked: true,
  'folder-missing': true,
  cap: true,
  'disk-full': true,
  crashed: true,
  'host-too-old': true,
  'sync-state-outdated': true,
  'sync-state-damaged': true,
};
const MCP_STATES: Record<MenuMcpState, true> = { ready: true, 'port-in-use': true };
const GIT_PAUSES: Record<MenuGitPause['kind'], true> = {
  lock_unreadable: true,
  mismatch: true,
  detached: true,
  ref_missing: true,
  repository_changed: true,
  git_removed: true,
  busy: true,
  unreadable: true,
  submodule: true,
};
const NEED_KINDS: ReadonlySet<string> = new Set(MENU_NEED_KINDS);
const isNeedKind = (value: string): value is MenuNeedKind => NEED_KINDS.has(value);
const CHAT_STATES: ReadonlySet<string> = new Set(APP_CHAT_STATES);
const isChatState = (value: string): value is AppChatState => CHAT_STATES.has(value);
const STUCK_STOPS: Record<StuckStop, true> = { exhausted: true, 'identity-uncertain': true };

const stuckFileSchema = z.object({
  relPath: z.string(),
  reason: z.string().nullable(),
  limitBytes: z.number().nullable(),
  clashesWith: z.string().optional(),
  canKeepAsFile: z.boolean().optional(),
  stopped: z.string().optional(),
});

const gitPauseSchema = z.object({
  kind: z.string(),
  lockedBranch: z.string().nullable(),
  checkedOutBranch: z.string().nullable(),
});

const syncSchema = z.object({
  phase: z.string(),
  pending: z.number(),
  lastSyncedAt: z.number().nullable(),
  pauseReason: z.string().nullable(),
  holds: z.array(z.string()).optional(),
  registrationPending: z.boolean().optional(),
  connecting: z.boolean().optional(),
  requiresEditAccess: z.literal(true).optional(),
  stuck: z.array(stuckFileSchema).optional(),
  retrying: z.boolean().optional(),
  gitPause: gitPauseSchema.optional(),
  stopped: z.literal(true).optional(),
});

const localRowSchema = z.object({
  id: z.string(),
  name: z.string(),
  detail: z.string(),
  status: z.string(),
  link: z.string().nullable(),
  serving: z.string().optional(),
  startProblem: z.string().optional(),
});

const cloudRowSchema = z.object({
  id: z.string(),
  name: z.string(),
  detail: z.string(),
  link: z.string().nullable(),
  bound: z.boolean().optional(),
});

const needSchema = z.object({
  kind: z.string(),
  folder: z.object({ id: z.string(), name: z.string() }).nullable(),
  pause: gitPauseSchema.optional(),
});

const attentionSchema = z.object({
  tone: z.string(),
  needs: z.array(needSchema).optional(),
  offline: z.boolean().optional(),
});

const menuViewSchema = z.object({
  attention: attentionSchema.optional(),
  mcp: z.object({ state: z.string(), port: z.number() }).optional(),
  cloudMcpUrl: z.string().nullable().optional(),
  reach: z.string(),
  signedOut: z.boolean().optional(),
  local: z.array(localRowSchema),
  cloud: z.array(cloudRowSchema),
  agents: z.array(
    z.object({
      name: z.string(),
      clientName: z.string().nullable(),
      folder: z.string(),
      pid: z.number().nullable(),
      inApp: z.boolean(),
      link: z.string().nullable(),
      lastSeen: z.number(),
      chatState: z.string().nullable().optional(),
      id: z.string().optional(),
      projectName: z.string().nullable(),
      place: z.string().optional(),
    }),
  ),
  folders: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      folder: z.string(),
      sync: syncSchema.nullable(),
      link: z.string().nullable(),
    }),
  ),
  openProjects: z.array(z.string()).optional(),
});

export function parseMenuView(value: unknown, log: MenuLog): MenuLayoutView {
  const unknownValue = (field: string, raw: string, fallback: unknown) =>
    log(
      { field, value: raw, fallback },
      'tray menu view carries an unknown value; showing the fallback',
    );
  const isKnown = <T extends string>(values: Record<T, true>, raw: string): raw is T =>
    Object.hasOwn(values, raw);
  const known = <T extends string>(
    field: string,
    values: Record<T, true>,
    raw: string,
    fallback: T,
  ): T => {
    if (isKnown(values, raw)) return raw;
    unknownValue(field, raw, fallback);
    return fallback;
  };
  const servingOf = (raw: string | undefined): MenuServingState | undefined => {
    if (raw === undefined || isKnown(SERVING, raw)) return raw;
    unknownValue('serving', raw, undefined);
    return undefined;
  };
  const stuckFile = ({ stopped, ...file }: z.infer<typeof stuckFileSchema>): MenuStuckFile => {
    let stop: StuckStop | undefined;
    if (stopped !== undefined) {
      if (isKnown(STUCK_STOPS, stopped)) stop = stopped;
      else unknownValue('sync.stuck.stopped', stopped, undefined);
    }
    const carried = stop === undefined ? file : { ...file, stopped: stop };
    if (file.reason === null || isCloudFolderStuckReason(file.reason))
      return { ...carried, reason: file.reason };
    unknownValue('sync.stuck.reason', file.reason, null);
    return { ...carried, reason: null };
  };
  const needPause = (
    pause: z.infer<typeof gitPauseSchema> | undefined,
  ): { pause?: MenuGitPause } => {
    const known = gitPauseOf(pause).gitPause;
    return known === undefined ? {} : { pause: known };
  };
  const gitPauseOf = (
    pause: z.infer<typeof syncSchema>['gitPause'],
  ): { gitPause?: MenuGitPause } => {
    if (pause === undefined) return {};
    if (isKnown(GIT_PAUSES, pause.kind)) return { gitPause: { ...pause, kind: pause.kind } };
    unknownValue('sync.gitPause.kind', pause.kind, undefined);
    return {};
  };
  const sync = (entry: z.infer<typeof syncSchema> | null): MenuFolderSync | null => {
    if (entry === null) return null;
    if (!isKnown(PHASES, entry.phase)) {
      unknownValue('sync.phase', entry.phase, null);
      return null;
    }
    const { stuck, gitPause: rawPause, ...rest } = entry;
    const files = {
      ...(stuck === undefined ? {} : { stuck: stuck.map(stuckFile) }),
      ...gitPauseOf(rawPause),
    };
    const reason = entry.pauseReason;
    if (reason !== null && !isKnown(PAUSE_REASONS, reason)) {
      unknownValue('sync.pauseReason', reason, null);
      return { ...rest, ...files, phase: entry.phase, pauseReason: null };
    }
    return { ...rest, ...files, phase: entry.phase, pauseReason: reason };
  };
  const parsed = menuViewSchema.parse(value);
  const localRow = ({ serving, ...entry }: z.infer<typeof localRowSchema>) => {
    const knownServing = servingOf(serving);
    return knownServing === undefined ? entry : { ...entry, serving: knownServing };
  };
  const attention = (entry: z.infer<typeof attentionSchema> | undefined): MenuAttention => {
    if (entry === undefined) return { tone: 'none' };
    if (entry.tone === 'none' || entry.tone === 'gray' || entry.tone === 'green')
      return { tone: entry.tone };
    const [first, ...rest] = (entry.needs ?? []).flatMap((raw): MenuNeed[] => {
      if (!isNeedKind(raw.kind)) {
        unknownValue('attention.need.kind', raw.kind, undefined);
        return [];
      }
      return [
        {
          kind: raw.kind,
          folder: raw.folder,
          ...needPause(raw.pause),
        },
      ];
    });
    if (entry.tone === 'red' && first !== undefined)
      return { tone: 'red', needs: [first, ...rest], offline: entry.offline ?? false };
    unknownValue('attention', JSON.stringify(entry), 'none');
    return { tone: 'none' };
  };
  const chatStateOf = (raw: string | null | undefined): AppChatState | null => {
    if (raw === null || raw === undefined) return null;
    if (isChatState(raw)) return raw;
    unknownValue('agents.chatState', raw, null);
    return null;
  };
  const { mcp, folders, agents, ...rest } = parsed;
  return {
    ...rest,
    agents: agents.map(({ chatState, ...agent }) => ({
      ...agent,
      chatState: chatStateOf(chatState),
    })),
    attention: attention(parsed.attention),
    ...(mcp === undefined
      ? {}
      : { mcp: { ...mcp, state: known('mcp.state', MCP_STATES, mcp.state, 'ready') } }),
    reach: known('reach', REACHES, parsed.reach, 'unknown'),
    local: parsed.local.map(localRow),
    folders: folders.map((folder) => ({ ...folder, sync: sync(folder.sync) })),
  };
}

export function traySettingsLink(protocolScheme: string, section: MenuSettingsSection): string {
  return `${protocolScheme}://screen?name=settings&section=${section}`;
}

export function trayReportBugLink(protocolScheme: string): string {
  return `${protocolScheme}://screen?name=report-bug`;
}

export function traySignInLink(protocolScheme: string): string {
  return `${protocolScheme}://screen?name=sign-in`;
}

export function trayLinkArgs(link: string, protocolScheme: string): string[] | null {
  if (parseScreenUrl(link, protocolScheme) !== null) return [link];
  const home = parseHomeChatUrl(link, protocolScheme);
  if (home !== undefined) return home === null ? null : [link];
  return parseOpenKnowledgeUrl(link, protocolScheme, { cloudProjects: true }) === null
    ? null
    : [link];
}

export interface TrayHostFacts {
  readonly view: MenuLayoutView | null;
  readonly newerHost: boolean;
  readonly unverified: boolean;
  readonly launchLimit: LaunchLimitCause | null;
}

export function trayMenuHost(facts: TrayHostFacts): MenuHost {
  if (facts.view !== null) return { kind: 'running', view: facts.view };
  return hostDown({
    launchLimit: facts.launchLimit,
    owner: facts.newerHost ? 'version-mismatch' : facts.unverified ? 'unverified' : 'none',
  });
}
