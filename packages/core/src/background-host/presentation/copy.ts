import type { PlaceRef } from '../../names/references.ts';
import { escapeNameForDisplay } from '../../unsafe-name-characters.ts';
import type { MenuNeed, MenuNeedKind } from '../status/attention.ts';
import type { MenuPlatform, MenuState } from '../status/layout.ts';
import type { MenuGitPause } from '../status/model.ts';

export const BACKGROUND_COPY = {
  notRunningNote: 'The background process is not running.',
  agentsHeading: 'Chats in the app',
  noAgents: 'No chats in the app',
  quitTryAgain: 'Try again.',
  quitPostponed:
    'Folder sync has an edit it can’t save yet. Quit again once it’s saved. If it stays unsaved, check disk space and folder permissions.',
  activeNow: 'active now',
} as const;

export type BackgroundCopyParam = 'string' | 'int';

export const BACKGROUND_COPY_TEMPLATES = {
  quitFailedTitle: { text: 'Couldn’t quit {product}', params: { product: 'string' } },
  minutesAgo: { text: '{minutes} min ago', params: { minutes: 'int' } },
  hoursAgo: { text: '{hours} h ago', params: { hours: 'int' } },
  daysAgo: { text: '{days} d ago', params: { days: 'int' } },
  runsIn: { text: 'in {app}', params: { app: 'string' } },
  rowLine: { text: '{label} · {detail}', params: { label: 'string', detail: 'string' } },
} as const satisfies Record<
  string,
  { readonly text: string; readonly params: Record<string, BackgroundCopyParam> }
>;

type Templates = typeof BACKGROUND_COPY_TEMPLATES;
type TemplateValues<K extends keyof Templates> = {
  readonly [P in keyof Templates[K]['params']]: Templates[K]['params'][P] extends 'int'
    ? number
    : string;
};

export function backgroundCopy<K extends keyof Templates>(
  key: K,
  values: TemplateValues<K>,
): string {
  const params = values as Readonly<Record<string, string | number>>;
  return BACKGROUND_COPY_TEMPLATES[key].text.replace(/\{(\w+)\}/g, (_, name: string) =>
    String(params[name]),
  );
}

export const counted = (count: number, one: string, many: string): string =>
  `${count} ${count === 1 ? one : many}`;

export interface NeedRowCopy {
  readonly name: string;
  readonly note: string;
  readonly status: string;
}

const thisMachine = (platform: MenuPlatform) =>
  platform === 'darwin' ? 'This Mac' : 'This Computer';

export const MENU_COPY = {
  offline: 'Offline',
  offlineDetail: 'Edits are saved and will sync later.',
  stopped: 'Sync and AI tools are stopped',
  restart: 'Restart',
  reportProblem: 'Report a Problem…',
  showLog: 'Show Log',
  unverified: 'Can’t Verify the Running Background Process',
  unverifiedDetail:
    'Keep it running and check the background process log before trying again. Forcing it to quit can lose unsaved edits.',
  settings: 'Settings…',
  reopenMenuBar: 'Reopen Menu Bar',
  reopenTray: 'Reopen Tray',
  cloudOnly: 'Cloud only',
  unavailableOffline: 'Unavailable offline',
  chatsHeading: 'Chats',
  homeChatPlace: 'Home',
  homePlace: (place: PlaceRef, platform: MenuPlatform, name: string | undefined) =>
    place.host === 'cloud'
      ? name === undefined
        ? 'Cloud'
        : escapeNameForDisplay(name)
      : thisMachine(platform),
  problemsHeading: 'Problems',
  brainsHeading: 'Brains',
  cloudGroup: 'Cloud',
  onThisMachine: (platform: MenuPlatform) => `On ${thisMachine(platform)}`,
  need: (need: MenuNeed): string => {
    const name = need.folder?.name ?? 'a brain';
    switch (need.kind) {
      case 'sign-in':
        return 'Signed out of Cloud';
      case 'folder-missing':
        return `Sync paused: ${name}’s folder is missing`;
      case 'sync-state-outdated':
        return `Sync paused: ${name}’s folder needs a fresh copy from the cloud`;
      case 'sync-state-damaged':
        return `Sync paused: ${name}’s sync records are damaged`;
      case 'disk-full':
        return 'Sync paused: your disk is full';
      case 'storage-full':
        return 'Sync paused: your Cloud storage is full';
      case 'cap':
        return `Sync paused: ${name} has too many documents for a folder`;
      case 'locked':
        return `Sync paused: another OpenKnowledge is using ${name}’s folder`;
      case 'host-too-old':
        return 'Update OpenKnowledge to keep syncing';
      case 'port-in-use':
        return 'Shared MCP address unavailable';
      case 'sync-stopped':
        return `Folder sync stopped for ${name}`;
      case 'git-paused':
        return need.pause === undefined
          ? `Sync paused for ${name}`
          : gitPauseLine(name, need.pause);
      case 'review-changes':
        return `Changes to ${name} are waiting for review`;
    }
  },
  moreNeeds: (count: number) => `${count} more…`,
  needRow: (need: MenuNeed, product: string): NeedRowCopy => {
    const name = need.folder?.name ?? 'A brain';
    switch (need.kind) {
      case 'sign-in':
        return { name: 'Sign In…', note: 'Signed out of Cloud', status: '' };
      case 'port-in-use':
        return { name: 'MCP Port in Use', note: 'Another app is using it', status: '' };
      case 'host-too-old':
        return { name: `Update ${product}`, note: 'Needed to keep syncing', status: '' };
      case 'folder-missing':
        return { name, note: 'Folder missing', status: '' };
      case 'sync-state-outdated':
        return { name, note: 'Needs a fresh copy', status: '' };
      case 'sync-state-damaged':
        return { name, note: 'Sync records damaged', status: '' };
      case 'disk-full':
        return { name: 'Disk Full', note: 'Sync paused', status: '' };
      case 'storage-full':
        return { name, note: 'Cloud storage full', status: '' };
      case 'cap':
        return { name, note: 'Too many documents', status: '' };
      case 'locked':
        return { name, note: 'Folder in use elsewhere', status: '' };
      case 'sync-stopped':
        return { name, note: 'Folder sync stopped', status: '' };
      case 'git-paused':
        return {
          name,
          note: need.pause === undefined ? 'Sync paused' : gitPauseNote(need.pause),
          status: '',
        };
      case 'review-changes':
        return { name, note: 'Changes to review', status: '' };
    }
  },
  andMore: (label: string, count: number) => `${label}, and ${count} more`,
  update: (product: string) => `Update ${product}`,
  updateDetail: (client: 'menu bar' | 'tray') => `Already updated? Reopen the ${client} to finish.`,
  open: (product: string) => `Open ${product}`,
  quit: (product: string) => `Quit ${product}`,
  accessibilityLabel: (product: string, state: string) => `${product}, ${state}`,
} as const;

export const MENU_STATE_NAMES = {
  quiet: null,
  offline: 'offline',
  'back-online': 'back online',
  'needs-you': 'needs you',
  starting: null,
  stopped: 'needs you: sync and AI tools are stopped',
  'version-mismatch': 'needs you: update',
  unverified: 'needs you: can’t verify the background process',
} as const satisfies Record<MenuState, string | null>;

export const MENU_NEED_NAMES = {
  'sign-in': 'needs you: sign in',
  'folder-missing': 'needs you: locate a folder',
  'sync-state-outdated': 'needs you: folder needs a fresh copy',
  'sync-state-damaged': 'needs you: sync records damaged',
  'disk-full': 'needs you: disk full',
  'storage-full': 'needs you: Cloud storage full',
  cap: 'needs you: too many documents',
  locked: 'needs you: folder in use',
  'host-too-old': 'needs you: update',
  'port-in-use': 'needs you: shared MCP address unavailable',
  'sync-stopped': 'needs you: folder sync stopped',
  'git-paused': 'needs you: folder sync paused',
  'review-changes': 'needs you: changes to review',
} as const satisfies Record<MenuNeedKind, string>;

function gitPauseNote(pause: MenuGitPause): string {
  const branch = (value: string | null) => (value === null ? null : escapeNameForDisplay(value));
  switch (pause.kind) {
    case 'mismatch':
      return `On ${branch(pause.checkedOutBranch) ?? 'another branch'}`;
    case 'ref_missing':
      return `${branch(pause.lockedBranch) ?? 'Synced branch'} deleted`;
    case 'detached':
      return 'Not on a branch';
    case 'submodule':
      return 'Has a submodule';
    case 'git_removed':
      return 'Git removed';
    case 'repository_changed':
      return 'Different repository';
    case 'unreadable':
      return 'Git unreadable';
    case 'lock_unreadable':
      return 'Synced branch unknown';
    case 'busy':
      return 'Git busy';
  }
}

function gitPauseLine(name: string, pause: MenuGitPause): string {
  const locked = pause.lockedBranch === null ? null : escapeNameForDisplay(pause.lockedBranch);
  const checkedOut =
    pause.checkedOutBranch === null ? null : escapeNameForDisplay(pause.checkedOutBranch);
  switch (pause.kind) {
    case 'mismatch':
      return `Sync paused: ${name} is on ${checkedOut ?? 'another branch'}`;
    case 'ref_missing':
      return `Sync paused: ${locked ?? 'the synced branch'} no longer exists`;
    case 'detached':
      return `Sync paused: ${name} isn’t on a branch`;
    case 'submodule':
      return `Sync paused: ${name} contains a submodule`;
    case 'git_removed':
      return `Sync paused: ${name} is no longer a repository`;
    case 'repository_changed':
      return `Sync paused: ${name} is a different repository`;
    case 'unreadable':
      return `Sync paused: ${name}’s repository can’t be read`;
    case 'lock_unreadable':
      return `Sync paused: ${name}’s synced branch can’t be read`;
    case 'busy':
      return `Sync paused: a Git operation is running in ${name}`;
  }
}
