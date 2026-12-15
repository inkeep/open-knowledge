import { ACP_AGENT_EDITOR_ID_MAP } from '../../agent-registry/derived-tables.ts';
import { type EditorId, editorForClientNameOrId } from '../../constants/editors.ts';
import { FOLDER_SYNC_STATUS_LINK, type OkSettingsSection } from '../../desktop-bridge.ts';
import type { SyncTone } from '../../sync-tone.ts';
import { iconFromClientName, type PresenceIcon } from '../../utils/identity.ts';
import type { AppChatState } from '../control/app-chats.ts';
import { MENU_COPY, MENU_NEED_NAMES, MENU_STATE_NAMES } from '../presentation/copy.ts';
import type { MenuAttention, MenuNeed } from './attention.ts';
import type { MenuFolderSync } from './model.ts';
import type { MenuRow, MenuTone, MenuView } from './view.ts';

export type MenuPlatform = 'darwin' | 'win32' | 'linux';

export type LaunchLimitCause = 'kept-stopping' | 'never-started';

export type HostDownMode = 'starting' | LaunchLimitCause | 'version-mismatch' | 'unverified';

type HostDownState = 'starting' | 'stopped' | 'version-mismatch' | 'unverified';

type RunningState = 'quiet' | 'offline' | 'back-online' | 'needs-you';

export type MenuState = RunningState | HostDownState;

export type MenuGlyph = SyncTone;

type LocalLayoutRow = Pick<
  MenuRow,
  'id' | 'name' | 'detail' | 'status' | 'link' | 'serving' | 'startProblem'
>;

type CloudLayoutRow = Pick<MenuRow, 'id' | 'name' | 'detail' | 'link' | 'bound'>;

type AgentLayoutRow = Pick<
  MenuView['agents'][number],
  | 'name'
  | 'clientName'
  | 'folder'
  | 'pid'
  | 'inApp'
  | 'link'
  | 'lastSeen'
  | 'chatState'
  | 'projectName'
  | 'place'
  | 'id'
>;

export interface MenuLayoutView {
  readonly attention: MenuAttention;
  readonly mcp?: Pick<NonNullable<MenuView['mcp']>, 'state' | 'port'>;
  readonly cloudMcpUrl?: MenuView['cloudMcpUrl'];
  readonly reach: MenuView['reach'];
  readonly signedOut?: MenuView['signedOut'];
  readonly local: readonly LocalLayoutRow[];
  readonly cloud: readonly CloudLayoutRow[];
  readonly agents: readonly AgentLayoutRow[];
  readonly folders: MenuView['folders'];
  readonly openProjects?: MenuView['openProjects'];
}

export type MenuHost =
  | { readonly kind: 'running'; readonly view: MenuLayoutView }
  | { readonly kind: 'down'; readonly mode: HostDownMode };

export type MenuSubmenu = 'projects' | 'agents';

export const MENU_SETTINGS_SECTIONS = [
  'background-process',
  'agent-connections',
  'about',
] as const satisfies readonly OkSettingsSection[];

export type MenuSettingsSection = (typeof MENU_SETTINGS_SECTIONS)[number];

export type MenuAction =
  | { readonly kind: 'open-link'; readonly link: string }
  | { readonly kind: 'open-app' }
  | { readonly kind: 'open-settings'; readonly section: MenuSettingsSection }
  | { readonly kind: 'try-again' }
  | { readonly kind: 'sign-in' }
  | { readonly kind: 'show-log'; readonly path: string }
  | { readonly kind: 'report-problem' }
  | { readonly kind: 'reopen-client' }
  | { readonly kind: 'copy'; readonly text: string }
  | { readonly kind: 'quit' };

export const AGENT_MARKS = [
  'claude',
  'cursor',
  'codex',
  'copilot',
  'windsurf',
  'cline',
  'opencode',
  'openclaw',
  'pi',
  'antigravity',
  'lm-studio',
  'hermes',
] as const;

export type AgentMark = (typeof AGENT_MARKS)[number];

export const MENU_ICONS = [
  'folder',
  'cloud-sync',
  'cloud',
  'warning',
  'plug',
  'app',
  'settings',
  'start',
  'log',
  'copy',
  'quit',
  'sign-in',
  'reopen',
  'chat',
  'terminal',
  'folder-pause',
  'folder-search',
  'offline',
  'disk',
  ...AGENT_MARKS.map((mark) => `agent-${mark}` as const),
] as const;

export type MenuIcon = (typeof MENU_ICONS)[number];

export type MenuItemKind = 'header' | 'status' | 'detail' | 'action';

export interface MenuSeparator {
  readonly kind: 'separator';
}

export interface MenuLine {
  readonly kind: MenuItemKind;
  readonly label: string;
  readonly icon: MenuIcon | null;
  readonly tone: MenuTone | null;
  readonly enabled: boolean;
  readonly action: MenuAction | null;
  readonly submenu: MenuSubmenu | null;
  readonly toolTip?: string;
}

export interface MenuHeading {
  readonly kind: 'heading';
  readonly label: string;
  readonly submenu?: MenuSubmenu;
}

export interface MenuBrainItem {
  readonly kind: 'project';
  readonly icon: MenuIcon;
  readonly tone: MenuTone | null;
  readonly name: string;
  readonly note: string;
  readonly status: string;
  readonly enabled: boolean;
  readonly action: MenuAction | null;
  readonly problem?: true;
  readonly toolTip?: string;
}

export interface MenuAgentItem {
  readonly kind: 'agent';
  readonly icon: MenuIcon;
  readonly tone: MenuTone | null;
  readonly name: string;
  readonly project: string | null;
  readonly place: string | null;
  readonly seen: string;
  readonly lastSeen: number;
  readonly chatState: AppChatState | null;
  readonly pid: number | null;
  readonly action: MenuAction | null;
}

export type MenuItem = MenuSeparator | MenuHeading | MenuBrainItem | MenuAgentItem | MenuLine;

export type MenuBrainsEntry = MenuSeparator | MenuHeading | MenuBrainItem;

export interface MenuSubmenus {
  readonly projects: readonly MenuBrainsEntry[];
  readonly agents: readonly MenuAgentItem[];
}

export interface MenuLayoutOptions {
  readonly product: string;
  readonly platform: MenuPlatform;
  readonly logPath: string;
  readonly now: number;
  readonly cliCommand?: string;
}

export interface MenuLayout {
  readonly state: MenuState;
  readonly glyph: MenuGlyph;
  readonly need: MenuNeed['kind'] | null;
  readonly accessibilityLabel: string;
  readonly items: readonly MenuItem[];
  readonly submenus: MenuSubmenus;
}

export interface HostDownFacts {
  readonly launchLimit: LaunchLimitCause | null;
  readonly owner: 'none' | 'version-mismatch' | 'unverified';
}

interface MenuBody {
  readonly state: MenuState;
  readonly need: MenuNeed['kind'] | null;
  readonly otherNeeds?: number;
  readonly items: readonly MenuItem[];
  readonly submenus: MenuSubmenus;
}

const MAX_CHAT_ROWS = 5;

export function menuPlatform(platform: string): MenuPlatform {
  return platform === 'darwin' || platform === 'win32' ? platform : 'linux';
}

export function hostDownMode(facts: HostDownFacts): HostDownMode {
  if (facts.owner !== 'none') return facts.owner;
  return facts.launchLimit ?? 'starting';
}

export function hostDownState(mode: HostDownMode): HostDownState {
  return mode === 'kept-stopping' || mode === 'never-started' ? 'stopped' : mode;
}

export function hostDown(facts: HostDownFacts): MenuHost {
  return { kind: 'down', mode: hostDownMode(facts) };
}

type BrainSource =
  | { readonly kind: 'local'; readonly row: LocalLayoutRow }
  | {
      readonly kind: 'synced';
      readonly id: string;
      readonly name: string;
      readonly note: string;
      readonly sync: MenuFolderSync | null;
      readonly link: string | null;
    }
  | { readonly kind: 'cloud'; readonly row: CloudLayoutRow };

function syncedSources(view: MenuLayoutView): BrainSource[] {
  return view.folders.map((row) => ({
    kind: 'synced',
    id: row.id,
    name: row.name,
    note: row.folder,
    sync: row.sync,
    link: row.link,
  }));
}

const sourceId = (source: BrainSource): string =>
  source.kind === 'synced' ? source.id : source.row.id;

const sourceLink = (source: BrainSource): string | null =>
  source.kind === 'synced' ? source.link : source.row.link;

function brainSources(view: MenuLayoutView): BrainSource[] {
  return [
    ...view.local.map((row) => ({ kind: 'local' as const, row })),
    ...syncedSources(view),
    ...view.cloud
      .filter((row) => row.bound !== true)
      .map((row) => ({ kind: 'cloud' as const, row })),
  ];
}

const isSignedOut = (view: MenuLayoutView): boolean => view.signedOut === true;

const RUNNING_STATES: Readonly<Record<MenuAttention['tone'], RunningState>> = {
  none: 'quiet',
  gray: 'offline',
  green: 'back-online',
  red: 'needs-you',
};

const STATE_GLYPHS: Readonly<Record<MenuState, MenuGlyph>> = {
  quiet: 'none',
  offline: 'gray',
  'back-online': 'green',
  'needs-you': 'red',
  starting: 'none',
  stopped: 'red',
  'version-mismatch': 'red',
  unverified: 'red',
};

export function menuGlyph(state: MenuState): MenuGlyph {
  return STATE_GLYPHS[state];
}

export function menuAccessibilityLabel(
  state: MenuState,
  product: string,
  need: MenuNeed['kind'] | null = null,
  otherNeeds = 0,
): string {
  const name = need === null ? MENU_STATE_NAMES[state] : MENU_NEED_NAMES[need];
  if (name === null) return product;
  const label = MENU_COPY.accessibilityLabel(product, name);
  return otherNeeds > 0 ? MENU_COPY.andMore(label, otherNeeds) : label;
}

const ACTION_ICONS: Record<MenuAction['kind'], MenuIcon | null> = {
  'open-link': null,
  'open-app': 'app',
  'open-settings': 'settings',
  'try-again': 'start',
  'sign-in': 'sign-in',
  'show-log': 'log',
  'report-problem': 'warning',
  'reopen-client': 'reopen',
  copy: 'copy',
  quit: 'quit',
};

function lineIcon(kind: MenuItemKind, action: MenuAction | null): MenuIcon | null {
  if (kind === 'action' && action !== null) return ACTION_ICONS[action.kind];
  return null;
}

const item = (
  kind: MenuItemKind,
  label: string,
  action: MenuAction | null = null,
  submenu: MenuSubmenu | null = null,
  icon: MenuIcon | null = lineIcon(kind, action),
  tone: MenuTone | null = null,
): MenuLine => ({
  kind,
  label,
  icon,
  tone,
  enabled: action !== null || submenu !== null,
  action,
  submenu,
});

const detail = (label: string, icon: MenuIcon | null = null): MenuLine =>
  item('detail', label, null, null, icon);

const AGENT_MARK_BY_EDITOR: Record<EditorId, AgentMark> = {
  claude: 'claude',
  'claude-desktop': 'claude',
  cursor: 'cursor',
  codex: 'codex',
  copilot: 'copilot',
  opencode: 'opencode',
  openclaw: 'openclaw',
  pi: 'pi',
  antigravity: 'antigravity',
  'lm-studio': 'lm-studio',
  hermes: 'hermes',
};

const AGENT_MARK_BY_PRESENCE_ICON: Readonly<Record<PresenceIcon, AgentMark | null>> = {
  claude: 'claude',
  cursor: 'cursor',
  windsurf: 'windsurf',
  openai: 'codex',
  github: 'copilot',
  cline: 'cline',
  bot: null,
};

function agentMark(clientName: string): AgentMark | null {
  const presence = AGENT_MARK_BY_PRESENCE_ICON[iconFromClientName(clientName)];
  if (presence !== null) return presence;
  const editor = editorForClientNameOrId(clientName) ?? ACP_AGENT_EDITOR_ID_MAP[clientName];
  return editor === undefined ? null : AGENT_MARK_BY_EDITOR[editor];
}

function agentIcon(row: Pick<AgentLayoutRow, 'clientName' | 'inApp'>): MenuIcon {
  const mark = row.clientName === null ? null : agentMark(row.clientName);
  if (mark !== null) return `agent-${mark}`;
  return row.inApp ? 'chat' : 'terminal';
}

const BRAIN_ICONS: Record<BrainSource['kind'], MenuIcon> = {
  local: 'folder',
  synced: 'cloud-sync',
  cloud: 'cloud',
};

const SEPARATOR: MenuSeparator = { kind: 'separator' };

const OPEN_APP: MenuAction = { kind: 'open-app' };

const openTarget = (link: string | null): MenuAction =>
  link === null ? OPEN_APP : { kind: 'open-link', link };

const folderSyncStatusTarget = (link: string | null): MenuAction =>
  openTarget(
    link === null
      ? null
      : `${link}&${FOLDER_SYNC_STATUS_LINK.param}=${FOLDER_SYNC_STATUS_LINK.value}`,
  );

const brainItem = (
  name: string,
  note: string,
  status: string,
  action: MenuAction | null,
): Omit<MenuBrainItem, 'icon' | 'tone'> => ({
  kind: 'project',
  name,
  note,
  status,
  enabled: action !== null,
  action,
});

function localTrouble(row: LocalLayoutRow): boolean {
  return row.serving === 'crashed' || row.startProblem !== undefined;
}

function brainTone(source: BrainSource, view: MenuLayoutView): MenuTone | null {
  const { attention } = view;
  const id = sourceId(source);
  if (attention.tone === 'red' && attention.needs.some((need) => need.folder?.id === id))
    return 'warning';
  if (source.kind === 'local') return localTrouble(source.row) ? 'warning' : null;
  if (source.kind === 'cloud' && (isSignedOut(view) || view.reach === 'offline')) return 'muted';
  return null;
}

function brainEntry(source: BrainSource, view: MenuLayoutView): MenuBrainItem {
  const { note, ...row } = brainRow(source, view);
  return {
    ...row,
    note: '',
    ...(note === '' ? {} : { toolTip: note }),
    icon: BRAIN_ICONS[source.kind],
    tone: brainTone(source, view),
  };
}

function brainRow(source: BrainSource, view: MenuLayoutView): Omit<MenuBrainItem, 'icon' | 'tone'> {
  const offline = view.reach === 'offline';
  switch (source.kind) {
    case 'local':
      return brainItem(
        source.row.name,
        source.row.detail,
        source.row.serving === 'starting' || localTrouble(source.row) ? source.row.status : '',
        openTarget(source.row.link),
      );
    case 'synced':
      return brainItem(source.name, source.note, '', openTarget(source.link));
    case 'cloud':
      return offline
        ? brainItem(source.row.name, '', '', null)
        : brainItem(source.row.name, '', '', openTarget(source.row.link));
  }
}

function openBrainsSection(sources: readonly BrainSource[], view: MenuLayoutView): MenuItem[] {
  const byId = new Map(sources.map((source) => [sourceId(source), source]));
  const rows = [...new Set(view.openProjects ?? [])].flatMap((id): MenuBrainItem[] => {
    const source = byId.get(id);
    if (source === undefined) return [];
    const action = openTarget(sourceLink(source));
    return [{ ...brainEntry(source, view), enabled: true, action }];
  });
  if (sources.length === 0) return [];
  return [
    SEPARATOR,
    { kind: 'heading', label: MENU_COPY.brainsHeading, submenu: 'projects' },
    ...rows,
  ];
}

function brainsSubmenu(
  sources: readonly BrainSource[],
  view: MenuLayoutView,
  options: MenuLayoutOptions,
): MenuBrainsEntry[] {
  const entry = (source: BrainSource) => brainEntry(source, view);
  return [
    {
      heading: MENU_COPY.onThisMachine(options.platform),
      rows: sources.filter((source) => source.kind !== 'cloud').map(entry),
    },
    {
      heading: MENU_COPY.cloudGroup,
      rows: sources.filter((source) => source.kind === 'cloud').map(entry),
    },
  ]
    .filter((group) => group.rows.length > 0)
    .flatMap((group, index): MenuBrainsEntry[] => [
      ...(index > 0 ? [SEPARATOR] : []),
      { kind: 'heading', label: group.heading },
      ...group.rows,
    ]);
}

const CHAT_TONES: Readonly<Record<AppChatState, MenuTone | null>> = {
  working: 'active',
  'needs-you': 'warning',
  ready: null,
};

function chatItems(view: MenuLayoutView): MenuAgentItem[] {
  return view.agents
    .filter((row) => row.inApp)
    .map(
      (row): MenuAgentItem => ({
        kind: 'agent',
        icon: agentIcon(row),
        tone: CHAT_TONES[row.chatState ?? 'ready'],
        name: row.name,
        project: row.projectName ?? (row.folder === '' ? null : row.folder),
        place: row.place ?? null,
        seen: '',
        lastSeen: row.lastSeen,
        chatState: row.chatState,
        pid: row.pid,
        action: row.link === null ? OPEN_APP : openTarget(row.link),
      }),
    );
}

function chatsSection(
  chats: readonly MenuAgentItem[],
  submenu: readonly MenuAgentItem[],
): MenuItem[] {
  if (chats.length === 0) return [];
  return [
    SEPARATOR,
    {
      kind: 'heading',
      label: MENU_COPY.chatsHeading,
      ...(submenu.length > 0 ? { submenu: 'agents' as const } : {}),
    },
    ...chats.slice(0, MAX_CHAT_ROWS),
  ];
}

function needAction(need: MenuNeed, view: MenuLayoutView): MenuAction {
  switch (need.kind) {
    case 'sign-in':
      return { kind: 'sign-in' };
    case 'port-in-use':
      return { kind: 'open-settings', section: 'agent-connections' };
    case 'host-too-old':
      return { kind: 'open-settings', section: 'about' };
    case 'sync-stopped':
      return { kind: 'report-problem' };
    case 'folder-missing':
    case 'sync-state-outdated':
    case 'sync-state-damaged':
    case 'git-paused':
    case 'review-changes':
    case 'disk-full':
    case 'storage-full':
    case 'cap':
    case 'locked': {
      const folder =
        need.folder === null ? undefined : view.folders.find((row) => row.id === need.folder?.id);
      return folderSyncStatusTarget(folder?.link ?? null);
    }
  }
}

function attentionItems(view: MenuLayoutView, product: string): MenuItem[] {
  const { attention } = view;
  switch (attention.tone) {
    case 'none':
    case 'green':
      return [];
    case 'gray':
      return offlineItems(view);
    case 'red': {
      const shown = attention.needs.slice(0, MAX_NEED_ROWS);
      const hidden = attention.needs.length - shown.length;
      return [
        ...(attention.offline ? offlineItems(view) : []),
        SEPARATOR,
        { kind: 'heading', label: MENU_COPY.problemsHeading },
        ...shown.map((need) => needRow(need, view, product)),
        ...(hidden > 0 ? [item('action', MENU_COPY.moreNeeds(hidden), OPEN_APP, null, 'app')] : []),
      ];
    }
  }
}

const MAX_NEED_ROWS = 3;

function offlineItems(view: MenuLayoutView): MenuItem[] {
  return [
    {
      ...item('status', MENU_COPY.offline, null, null, 'offline', 'muted'),
      ...(isSignedOut(view) ? {} : { toolTip: MENU_COPY.offlineDetail }),
    },
  ];
}

const NEED_ICONS: Readonly<Record<MenuNeed['kind'], MenuIcon>> = {
  'host-too-old': 'app',
  'sign-in': 'sign-in',
  'folder-missing': 'folder-search',
  'sync-state-outdated': 'folder-pause',
  'sync-state-damaged': 'folder-pause',
  'sync-stopped': 'warning',
  'git-paused': 'folder-pause',
  'review-changes': 'folder-pause',
  'disk-full': 'disk',
  'storage-full': 'cloud',
  cap: 'folder-pause',
  locked: 'folder-pause',
  'port-in-use': 'plug',
};

function needRow(need: MenuNeed, view: MenuLayoutView, product: string): MenuBrainItem {
  return {
    kind: 'project',
    icon: NEED_ICONS[need.kind],
    tone: 'warning',
    ...MENU_COPY.needRow(need, product),
    enabled: true,
    action: needAction(need, view),
    problem: true,
  };
}

function runningMenu(view: MenuLayoutView, options: MenuLayoutOptions): MenuBody {
  const sources = brainSources(view);
  const chats = chatItems(view);
  const allChats = chats.length > MAX_CHAT_ROWS ? chats : [];
  return {
    state: RUNNING_STATES[view.attention.tone],
    need: view.attention.tone === 'red' ? view.attention.needs[0].kind : null,
    otherNeeds: view.attention.tone === 'red' ? view.attention.needs.length - 1 : 0,
    items: [
      ...attentionItems(view, options.product),
      ...openBrainsSection(sources, view),
      ...chatsSection(chats, allChats),
    ],
    submenus: { projects: brainsSubmenu(sources, view, options), agents: allChats },
  };
}

function downItems(mode: HostDownMode, options: MenuLayoutOptions): MenuItem[] {
  switch (mode) {
    case 'starting':
      return [];
    case 'kept-stopping':
    case 'never-started':
      return [
        item('status', MENU_COPY.stopped),
        item('action', MENU_COPY.restart, { kind: 'try-again' }),
        item('action', MENU_COPY.reportProblem, { kind: 'report-problem' }),
      ];
    case 'version-mismatch': {
      const darwin = options.platform === 'darwin';
      return [
        item('status', MENU_COPY.update(options.product)),
        detail(MENU_COPY.updateDetail(darwin ? 'menu bar' : 'tray')),
        item('action', darwin ? MENU_COPY.reopenMenuBar : MENU_COPY.reopenTray, {
          kind: 'reopen-client',
        }),
      ];
    }
    case 'unverified':
      return [
        item('status', MENU_COPY.unverified),
        detail(MENU_COPY.unverifiedDetail),
        item('action', MENU_COPY.showLog, { kind: 'show-log', path: options.logPath }),
      ];
  }
}

function quitItems(host: MenuHost, options: MenuLayoutOptions): MenuItem[] {
  if (
    host.kind === 'down' &&
    (host.mode === 'version-mismatch' || host.mode === 'unverified' || host.mode === 'starting')
  )
    return [];
  return [SEPARATOR, item('action', MENU_COPY.quit(options.product), { kind: 'quit' })];
}

const NO_SUBMENUS: MenuSubmenus = { projects: [], agents: [] };

function menuBody(host: MenuHost, options: MenuLayoutOptions): MenuBody {
  return host.kind === 'down'
    ? {
        state: hostDownState(host.mode),
        need: null,
        items: downItems(host.mode, options),
        submenus: NO_SUBMENUS,
      }
    : runningMenu(host.view, options);
}

type MenuBarRow = Pick<MenuRow, 'id' | 'name' | 'tone'>;

export interface MenuBarReply {
  readonly local: readonly MenuBarRow[];
  readonly cloud: readonly MenuBarRow[];
  readonly layout: MenuLayout;
}

export function menuBarReply(
  view: Pick<MenuView, 'local' | 'cloud'>,
  layout: MenuLayout,
): MenuBarReply {
  const row = ({ id, name, tone }: MenuRow): MenuBarRow => ({ id, name, tone });
  return { local: view.local.map(row), cloud: view.cloud.map(row), layout };
}

export function menuLayout(host: MenuHost, options: MenuLayoutOptions): MenuLayout {
  const { state, need, otherNeeds = 0, items, submenus } = menuBody(host, options);
  return {
    state,
    glyph: menuGlyph(state),
    need,
    accessibilityLabel: menuAccessibilityLabel(state, options.product, need, otherNeeds),
    items: [
      item('header', options.product),
      ...items,
      SEPARATOR,
      item('action', MENU_COPY.open(options.product), OPEN_APP),
      item('action', MENU_COPY.settings, { kind: 'open-settings', section: 'background-process' }),
      ...quitItems(host, options),
    ],
    submenus,
  };
}
