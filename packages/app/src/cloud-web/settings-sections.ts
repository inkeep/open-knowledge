import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import {
  ActivityIcon,
  Building2Icon,
  CreditCardIcon,
  FileSymlinkIcon,
  FolderSyncIcon,
  GlobeIcon,
  HardDriveIcon,
  InfoIcon,
  KeyboardIcon,
  type LucideIcon,
  PuzzleIcon,
  Settings2Icon,
  SettingsIcon,
  SpellCheckIcon,
  Trash2Icon,
  UserRoundIcon,
  UsersIcon,
} from 'lucide-react';
import { PANE_ICON } from '@/components/pane-icons';
import { AGENT_CONNECTIONS_SECTION_LABEL } from '@/components/settings/settings-section-labels';
import type { brainCapabilities } from '@/lib/brain-capabilities';
import {
  ACCOUNT_ABOUT_PATH,
  ACCOUNT_AGENT_CONNECTIONS_PATH,
  ACCOUNT_BACKGROUND_PROCESS_PATH,
  ACCOUNT_DIAGNOSTICS_PATH,
  ACCOUNT_HOTKEYS_PATH,
  ACCOUNT_LOCAL_DIAGNOSTICS_PATH,
  ACCOUNT_PAGE_PATH,
  ACCOUNT_PLUGINS_PATH,
  ACCOUNT_PROFILE_PATH,
  ACCOUNT_SPELLING_PATH,
  ACCOUNT_WORKSPACES_PATH,
  type AccountPagePath,
} from './account-return';
import type { ShellWorkspace } from './shell-lists';

export type SettingsLayer =
  | 'account'
  | 'device'
  | 'workspace'
  | 'you-in-workspace'
  | 'project'
  | 'you-in-project';

export type SettingsView = 'account' | 'workspace' | 'project';

type SettingsReader =
  | 'workspace-viewers'
  | 'workspace-updaters'
  | 'known-kind-workspace-readers'
  | 'brain-people-readers'
  | 'billing-readers';

export interface SettingsReaderAccess {
  readonly member: boolean;
  readonly kind?: 'personal' | 'team';
  readonly canUpdate: boolean;
  readonly pendingGeneral?: ShellWorkspace['pendingGeneral'];
  readonly billingConfigured?: boolean;
  readonly brainShares?: boolean;
}

export interface DeviceBrainSettings {
  readonly host: 'device';
  readonly keepsTrash: boolean;
  readonly syncsWithGit: boolean;
}

export type SettingsSectionReader = SettingsReaderAccess | DeviceBrainSettings;

type SettingsHome =
  | { readonly kind: 'screen' }
  | {
      readonly kind: 'account';
      readonly path: AccountPagePath;
    };

type HostCapabilities = ReturnType<typeof brainCapabilities>;
type SettingsCapability = {
  [Key in keyof HostCapabilities]: HostCapabilities[Key] extends boolean ? Key : never;
}[keyof HostCapabilities];

type SectionLayer =
  | {
      readonly layer: 'device';
      readonly availableSignedOut: true;
      readonly capability: 'desktopWindow';
      readonly home: Extract<SettingsHome, { kind: 'account' }>;
    }
  | {
      readonly availableSignedOut?: true;
      readonly layer: Exclude<SettingsLayer, 'device'>;
      readonly capability?: SettingsCapability;
      readonly home: SettingsHome;
    };

export type SettingsSection = SectionLayer & {
  readonly id: string;
  readonly label: MessageDescriptor;
  readonly icon: LucideIcon;
  readonly browserOnly?: true;
  readonly unlistedInDesktopWindow?: true;
  readonly readableBy?: SettingsReader;
  readonly deviceBrain?: 'always' | 'kept-trash' | 'git-repository';
  readonly deviceBrainCapability?: SettingsCapability;
};

export const SETTINGS_GENERAL_SECTION = 'general';
export const SETTINGS_MEMBERS_SECTION = 'members';
export const SETTINGS_STORAGE_SECTION = 'storage';
export const SETTINGS_PEOPLE_SECTION = 'people';
export const SETTINGS_FOLDER_SYNC_SECTION = 'folder-sync';
export const LOCAL_BRAIN_SETTINGS_LANDING = 'preferences' satisfies DeviceBrainSectionId;

export const WORKSPACE_BILLING_SECTION = {
  id: 'billing',
  layer: 'workspace',
  label: msg`Billing`,
  icon: CreditCardIcon,
  home: { kind: 'screen' },
  readableBy: 'billing-readers',
} as const satisfies SettingsSection;

export const BRAIN_PEOPLE_SECTION = {
  id: SETTINGS_PEOPLE_SECTION,
  layer: 'project',
  label: msg`People and access`,
  icon: UsersIcon,
  home: { kind: 'screen' },
  readableBy: 'brain-people-readers',
} as const satisfies SettingsSection;

export const ACCOUNT_PROFILE_SECTION = {
  id: 'profile',
  layer: 'account',
  label: msg`Profile`,
  icon: UserRoundIcon,
  home: { kind: 'account', path: ACCOUNT_PROFILE_PATH },
} as const satisfies SettingsSection;

export const ACCOUNT_PREFERENCES_SECTION = {
  availableSignedOut: true,
  id: 'preferences',
  layer: 'account',
  label: msg`Appearance and editing`,
  icon: Settings2Icon,
  home: {
    kind: 'account',
    path: ACCOUNT_PAGE_PATH,
  },
} as const satisfies SettingsSection;

export const ACCOUNT_HOTKEYS_SECTION = {
  availableSignedOut: true,
  id: 'hotkeys',
  layer: 'account',
  label: msg`Hotkeys`,
  icon: KeyboardIcon,
  capability: 'desktopWindow',
  home: {
    kind: 'account',
    path: ACCOUNT_HOTKEYS_PATH,
  },
} as const satisfies SettingsSection;

export const DEVICE_BACKGROUND_PROCESS_SECTION = {
  id: 'background-process',
  layer: 'device',
  label: msg`Startup and background`,
  icon: ActivityIcon,
  capability: 'desktopWindow',
  availableSignedOut: true,
  home: {
    kind: 'account',
    path: ACCOUNT_BACKGROUND_PROCESS_PATH,
  },
} as const satisfies SettingsSection;

export const DEVICE_DIAGNOSTICS_SECTION = {
  id: 'local-diagnostics',
  layer: 'device',
  label: msg`Diagnostics`,
  icon: ActivityIcon,
  capability: 'desktopWindow',
  availableSignedOut: true,
  home: {
    kind: 'account',
    path: ACCOUNT_LOCAL_DIAGNOSTICS_PATH,
  },
} as const satisfies SettingsSection;

export const DEVICE_SPELLING_SECTION = {
  id: 'spelling',
  layer: 'device',
  label: msg`Spelling`,
  icon: SpellCheckIcon,
  capability: 'desktopWindow',
  availableSignedOut: true,
  home: {
    kind: 'account',
    path: ACCOUNT_SPELLING_PATH,
  },
} as const satisfies SettingsSection;

export const DEVICE_ABOUT_SECTION = {
  id: 'about',
  layer: 'device',
  label: msg`About & updates`,
  icon: InfoIcon,
  capability: 'desktopWindow',
  availableSignedOut: true,
  home: {
    kind: 'account',
    path: ACCOUNT_ABOUT_PATH,
  },
} as const satisfies SettingsSection;

export const DEVICE_PLUGINS_SECTION = {
  id: 'plugins',
  layer: 'device',
  label: msg`Plugins`,
  icon: PuzzleIcon,
  capability: 'desktopWindow',
  availableSignedOut: true,
  home: { kind: 'account', path: ACCOUNT_PLUGINS_PATH },
} as const satisfies SettingsSection;

export const DEVICE_AGENT_CONNECTIONS_SECTION = {
  id: 'device-agent-connections',
  layer: 'device',
  label: AGENT_CONNECTIONS_SECTION_LABEL,
  icon: PANE_ICON.agents,
  capability: 'desktopWindow',
  availableSignedOut: true,
  home: {
    kind: 'account',
    path: ACCOUNT_AGENT_CONNECTIONS_PATH,
  },
} as const satisfies SettingsSection;

export const ACCOUNT_AGENT_CONNECTIONS_SECTION = {
  id: 'agent-connections',
  layer: 'account',
  unlistedInDesktopWindow: true,
  label: AGENT_CONNECTIONS_SECTION_LABEL,
  icon: PANE_ICON.agents,
  home: {
    kind: 'account',
    path: ACCOUNT_AGENT_CONNECTIONS_PATH,
  },
} as const satisfies SettingsSection;

export const ACCOUNT_WORKSPACES_SECTION = {
  id: 'workspaces',
  layer: 'account',
  label: msg`Workspaces`,
  icon: Building2Icon,
  home: {
    kind: 'account',
    path: ACCOUNT_WORKSPACES_PATH,
  },
} as const satisfies SettingsSection;

export const ACCOUNT_DIAGNOSTICS_SECTION = {
  id: 'diagnostics',
  layer: 'account',
  browserOnly: true,
  label: msg`Diagnostics`,
  icon: ActivityIcon,
  home: { kind: 'account', path: ACCOUNT_DIAGNOSTICS_PATH },
} as const satisfies SettingsSection;

export const WORKSPACE_GENERAL_SECTION = {
  id: SETTINGS_GENERAL_SECTION,
  layer: 'workspace',
  label: msg`General`,
  icon: SettingsIcon,
  home: { kind: 'screen' },
  readableBy: 'workspace-updaters',
} as const satisfies SettingsSection;

export const WORKSPACE_MEMBERS_SECTION = {
  id: SETTINGS_MEMBERS_SECTION,
  layer: 'workspace',
  label: msg`Members`,
  icon: UsersIcon,
  home: { kind: 'screen' },
  readableBy: 'known-kind-workspace-readers',
} as const satisfies SettingsSection;

export const WORKSPACE_STORAGE_SECTION = {
  id: SETTINGS_STORAGE_SECTION,
  layer: 'workspace',
  label: msg`Storage`,
  icon: HardDriveIcon,
  home: { kind: 'screen' },
} as const satisfies SettingsSection;

export const BRAIN_GENERAL_SECTION = {
  id: SETTINGS_GENERAL_SECTION,
  layer: 'project',
  deviceBrain: 'always',
  label: msg`General`,
  icon: SettingsIcon,
  home: { kind: 'screen' },
} as const satisfies SettingsSection;

export const BRAIN_PUBLISHED_SECTION = {
  id: 'published',
  layer: 'project',
  label: msg`Published pages`,
  icon: GlobeIcon,
  home: { kind: 'screen' },
} as const satisfies SettingsSection;

export const BRAIN_PREFERENCES_SECTION = {
  id: 'preferences',
  layer: 'project',
  label: msg`Files and links`,
  icon: FileSymlinkIcon,
  deviceBrain: 'always',
  home: { kind: 'screen' },
} as const satisfies SettingsSection;

export const BRAIN_STORAGE_SECTION = {
  id: SETTINGS_STORAGE_SECTION,
  layer: 'project',
  label: msg`Storage`,
  icon: HardDriveIcon,
  home: { kind: 'screen' },
} as const satisfies SettingsSection;

export const BRAIN_TRASH_SECTION = {
  id: 'trash',
  layer: 'project',
  label: msg`Trash`,
  icon: Trash2Icon,
  deviceBrain: 'kept-trash',
  home: { kind: 'screen' },
} as const satisfies SettingsSection;

export const BRAIN_FOLDER_SYNC_SECTION = {
  id: SETTINGS_FOLDER_SYNC_SECTION,
  layer: 'project',
  label: msg`Folder sync`,
  icon: FolderSyncIcon,
  capability: 'cloudFolderMirror',
  deviceBrain: 'git-repository',
  deviceBrainCapability: 'desktopWindow',
  home: { kind: 'screen' },
} as const satisfies SettingsSection;

export type AccountSettingsSection = SettingsSection & {
  readonly home: Extract<SettingsHome, { kind: 'account' }>;
};

const SETTINGS_SECTIONS = [
  ACCOUNT_PROFILE_SECTION,
  ACCOUNT_PREFERENCES_SECTION,
  ACCOUNT_HOTKEYS_SECTION,
  ACCOUNT_AGENT_CONNECTIONS_SECTION,
  ACCOUNT_WORKSPACES_SECTION,
  ACCOUNT_DIAGNOSTICS_SECTION,
  DEVICE_AGENT_CONNECTIONS_SECTION,
  DEVICE_BACKGROUND_PROCESS_SECTION,
  DEVICE_PLUGINS_SECTION,
  DEVICE_DIAGNOSTICS_SECTION,
  DEVICE_SPELLING_SECTION,
  DEVICE_ABOUT_SECTION,
  WORKSPACE_GENERAL_SECTION,
  WORKSPACE_MEMBERS_SECTION,
  WORKSPACE_STORAGE_SECTION,
  WORKSPACE_BILLING_SECTION,
  BRAIN_GENERAL_SECTION,
  BRAIN_PEOPLE_SECTION,
  BRAIN_PUBLISHED_SECTION,
  BRAIN_PREFERENCES_SECTION,
  BRAIN_STORAGE_SECTION,
  BRAIN_TRASH_SECTION,
  BRAIN_FOLDER_SYNC_SECTION,
] as const satisfies readonly SettingsSection[];

export type DeviceBrainSectionId = Extract<
  (typeof SETTINGS_SECTIONS)[number],
  { readonly deviceBrain: 'always' | 'kept-trash' | 'git-repository' }
>['id'];

export const ACCOUNT_SETTINGS_PAGES = SETTINGS_SECTIONS.flatMap((section: SettingsSection) =>
  section.home.kind === 'account' ? [{ ...section, path: section.home.path }] : [],
);

export interface AccountPageHost {
  readonly capabilities: HostCapabilities;
  readonly signedIn: boolean;
}

export function accountPageAvailability(
  section: SettingsSection,
  { capabilities, signedIn }: AccountPageHost,
): 'offered' | 'unlisted' | 'requires-account' | 'unavailable' {
  if (!hostOffersSettingsSection(section, capabilities)) return 'unavailable';
  if (!capabilities.desktopWindow) return 'offered';
  if (!signedIn && !section.availableSignedOut) return 'requires-account';
  if (section.browserOnly) return 'unavailable';
  return section.unlistedInDesktopWindow ? 'unlisted' : 'offered';
}

export function accountSettingsPages(
  host: AccountPageHost,
): readonly (typeof ACCOUNT_SETTINGS_PAGES)[number][] {
  return ACCOUNT_SETTINGS_PAGES.filter((page) => accountPageAvailability(page, host) === 'offered');
}

export function firstDeviceSettingsPage(pages: ReturnType<typeof accountSettingsPages>) {
  return pages.find((page) => page.layer === 'device');
}

const VIEW_LAYERS = {
  account: ['account', 'device'],
  workspace: ['account', 'device', 'workspace', 'you-in-workspace'],
  project: ['project', 'you-in-project'],
} as const satisfies Record<SettingsView, readonly SettingsLayer[]>;

export interface SettingsLayerGroup {
  readonly layer: SettingsLayer;
  readonly sections: readonly SettingsSection[];
}

export type SettingsSectionAccess = 'readable' | 'denied' | 'pending' | 'not-applicable';

export function memberSettingsAccess(
  workspace: Pick<SettingsReaderAccess, 'kind' | 'canUpdate' | 'pendingGeneral'>,
  billingConfigured?: boolean,
): SettingsReaderAccess {
  return {
    member: true,
    ...(workspace.kind === undefined ? {} : { kind: workspace.kind }),
    canUpdate: workspace.canUpdate,
    pendingGeneral: workspace.pendingGeneral,
    ...(billingConfigured === undefined ? {} : { billingConfigured }),
  };
}

export function hostOffersSettingsSection(
  section: SettingsSection,
  hostCapabilities: HostCapabilities,
): boolean {
  return section.capability === undefined || hostCapabilities[section.capability];
}

export function settingsSectionAccess(
  section: SettingsSection,
  access: SettingsSectionReader,
  hostCapabilities: HostCapabilities,
): SettingsSectionAccess {
  const offeredByGit =
    'host' in access && section.deviceBrain === 'git-repository' && access.syncsWithGit;
  const capability =
    'host' in access ? (section.deviceBrainCapability ?? section.capability) : section.capability;
  if (!offeredByGit && capability !== undefined && !hostCapabilities[capability])
    return 'not-applicable';
  if (section.home.kind === 'account') return 'readable';
  if ('host' in access) {
    switch (section.deviceBrain) {
      case undefined:
        return 'not-applicable';
      case 'always':
      case 'git-repository':
        return 'readable';
      case 'kept-trash':
        return access.keepsTrash ? 'readable' : 'not-applicable';
    }
  }
  if (!access.member) return 'denied';
  const reader: SettingsReader = section.readableBy ?? 'workspace-viewers';
  switch (reader) {
    case 'workspace-viewers':
      return 'readable';
    case 'workspace-updaters':
      if (access.canUpdate) return 'readable';
      return access.pendingGeneral == null ? 'denied' : 'pending';
    case 'known-kind-workspace-readers':
      return access.kind === undefined ? 'not-applicable' : 'readable';
    case 'brain-people-readers':
      if (access.kind === 'team') return 'readable';
      return access.kind === 'personal' && access.brainShares === true
        ? 'readable'
        : 'not-applicable';
    case 'billing-readers':
      if (access.billingConfigured === false) return 'not-applicable';
      return access.canUpdate ? 'readable' : 'denied';
  }
}

export function canReadSettingsSection(
  section: SettingsSection,
  access: SettingsSectionReader,
  capabilities: HostCapabilities,
): boolean {
  return settingsSectionAccess(section, access, capabilities) === 'readable';
}

export function workspaceSettingsLanding(
  access: SettingsReaderAccess,
  capabilities: HostCapabilities,
): string {
  const readable: readonly string[] = SETTINGS_SECTIONS.filter(
    (section: SettingsSection) =>
      section.layer === 'workspace' && canReadSettingsSection(section, access, capabilities),
  ).map((section) => section.id);
  return (
    [
      SETTINGS_GENERAL_SECTION,
      SETTINGS_MEMBERS_SECTION,
      SETTINGS_STORAGE_SECTION,
      ...readable,
    ].find((id) => readable.includes(id)) ?? SETTINGS_GENERAL_SECTION
  );
}

export function settingsGroups(
  view: SettingsView,
  access: SettingsSectionReader,
  capabilities: HostCapabilities,
  openedSectionId: string | null = null,
): readonly SettingsLayerGroup[] {
  const opened = findSettingsSection(view, openedSectionId ?? undefined);
  const shown = (section: SettingsSection) => {
    const sectionAccess = settingsSectionAccess(section, access, capabilities);
    if (sectionAccess === 'pending')
      return (
        section === opened ||
        ('pendingGeneral' in access && access.pendingGeneral === 'admin-reader')
      );
    return sectionAccess === 'readable' || (section === opened && sectionAccess === 'denied');
  };
  return VIEW_LAYERS[view]
    .map((layer) => ({
      layer,
      sections: SETTINGS_SECTIONS.filter(
        (section: SettingsSection) => section.layer === layer && shown(section),
      ),
    }))
    .filter((group) => group.sections.length > 0);
}

type BrainScreenSection = Extract<
  (typeof SETTINGS_SECTIONS)[number],
  { layer: (typeof VIEW_LAYERS.project)[number]; home: { kind: 'screen' } }
>;
export type BrainScreenSectionId = BrainScreenSection['id'];

export function findSettingsSection(
  view: 'project',
  id: string | undefined,
): BrainScreenSection | null;
export function findSettingsSection(
  view: SettingsView,
  id: string | undefined,
): SettingsSection | null;
export function findSettingsSection(
  view: SettingsView,
  id: string | undefined,
): SettingsSection | null {
  const layers: readonly SettingsLayer[] = VIEW_LAYERS[view];
  return (
    SETTINGS_SECTIONS.find(
      (section: SettingsSection) =>
        section.id === id &&
        layers.includes(section.layer) &&
        (section.home.kind !== 'account' || view === 'account'),
    ) ?? null
  );
}

export function brainSettingsSectionOrLanding(id: string | undefined): BrainScreenSectionId {
  return findSettingsSection('project', id)?.id ?? SETTINGS_GENERAL_SECTION;
}

function isDeviceBrainSectionId(id: string | undefined): id is DeviceBrainSectionId {
  return SETTINGS_SECTIONS.some(
    (section: SettingsSection) =>
      section.id === id && section.layer === 'project' && section.deviceBrain !== undefined,
  );
}

export function localBrainSettingsSectionOrLanding(id: string | undefined): DeviceBrainSectionId {
  return isDeviceBrainSectionId(id) ? id : LOCAL_BRAIN_SETTINGS_LANDING;
}
