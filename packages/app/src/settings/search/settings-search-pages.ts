import {
  ACCOUNT_AGENT_CONNECTIONS_SECTION,
  ACCOUNT_DIAGNOSTICS_SECTION,
  ACCOUNT_HOTKEYS_SECTION,
  ACCOUNT_PREFERENCES_SECTION,
  ACCOUNT_PROFILE_SECTION,
  ACCOUNT_WORKSPACES_SECTION,
  BRAIN_FOLDER_SYNC_SECTION,
  BRAIN_GENERAL_SECTION,
  BRAIN_PEOPLE_SECTION,
  BRAIN_PREFERENCES_SECTION,
  BRAIN_PUBLISHED_SECTION,
  BRAIN_STORAGE_SECTION,
  BRAIN_TRASH_SECTION,
  DEVICE_ABOUT_SECTION,
  DEVICE_AGENT_CONNECTIONS_SECTION,
  DEVICE_BACKGROUND_PROCESS_SECTION,
  DEVICE_DIAGNOSTICS_SECTION,
  DEVICE_PLUGINS_SECTION,
  DEVICE_SPELLING_SECTION,
  type SettingsSection,
  WORKSPACE_BILLING_SECTION,
  WORKSPACE_GENERAL_SECTION,
  WORKSPACE_MEMBERS_SECTION,
  WORKSPACE_STORAGE_SECTION,
} from '@/cloud-web/settings-sections';
import { SETTINGS_SEARCH_ENTRIES, type SettingsSearchEntryId } from './settings-search-entries';

type AreaOf<Id extends string> = Id extends `${infer Area}.${string}` ? Area : Id;

type SettingsSearchArea = AreaOf<SettingsSearchEntryId>;

const AREA_PAGES = {
  profile: ACCOUNT_PROFILE_SECTION,
  appearance: ACCOUNT_PREFERENCES_SECTION,
  hotkeys: ACCOUNT_HOTKEYS_SECTION,
  accountAgents: ACCOUNT_AGENT_CONNECTIONS_SECTION,
  workspaces: ACCOUNT_WORKSPACES_SECTION,
  accountDiagnostics: ACCOUNT_DIAGNOSTICS_SECTION,
  deviceAgents: DEVICE_AGENT_CONNECTIONS_SECTION,
  background: DEVICE_BACKGROUND_PROCESS_SECTION,
  plugins: DEVICE_PLUGINS_SECTION,
  localDiagnostics: DEVICE_DIAGNOSTICS_SECTION,
  spelling: DEVICE_SPELLING_SECTION,
  about: DEVICE_ABOUT_SECTION,
  workspaceGeneral: WORKSPACE_GENERAL_SECTION,
  members: WORKSPACE_MEMBERS_SECTION,
  storage: WORKSPACE_STORAGE_SECTION,
  billing: WORKSPACE_BILLING_SECTION,
  brainGeneral: BRAIN_GENERAL_SECTION,
  brainPeople: BRAIN_PEOPLE_SECTION,
  published: BRAIN_PUBLISHED_SECTION,
  filesAndLinks: BRAIN_PREFERENCES_SECTION,
  brainStorage: BRAIN_STORAGE_SECTION,
  trash: BRAIN_TRASH_SECTION,
  folderSync: BRAIN_FOLDER_SYNC_SECTION,
} as const satisfies Record<SettingsSearchArea, SettingsSection>;

function isArea(value: string): value is SettingsSearchArea {
  return Object.hasOwn(AREA_PAGES, value);
}

function areaOf(entry: SettingsSearchEntryId): SettingsSearchArea {
  const area = entry.slice(0, entry.indexOf('.'));
  if (!isArea(area)) throw new Error(`Settings search entry ${entry} names no settings page.`);
  return area;
}

function isEntryId(value: string): value is SettingsSearchEntryId {
  return Object.hasOwn(SETTINGS_SEARCH_ENTRIES, value);
}

export const SETTINGS_SEARCH_ENTRY_IDS: readonly SettingsSearchEntryId[] =
  Object.keys(SETTINGS_SEARCH_ENTRIES).filter(isEntryId);

export function settingsSearchEntryPage(entry: SettingsSearchEntryId): SettingsSection {
  return AREA_PAGES[areaOf(entry)];
}

export const SETTINGS_SEARCH_SECTION_ROWS = {
  'profile.details': ['profile.picture', 'profile.name', 'profile.email'],
  'profile.dangerZone': ['profile.deleteAccount'],
  'appearance.themes': ['appearance.theme', 'appearance.colorThemes'],
  'appearance.languageSection': ['appearance.language'],
  'appearance.editor': ['appearance.wordWrap', 'appearance.previewTabs', 'appearance.followAgent'],
  'accountAgents.connect': ['accountAgents.mcpAddress'],
  'accountDiagnostics.section': ['accountDiagnostics.record', 'accountDiagnostics.clear'],
  'deviceAgents.terminalShellSection': ['deviceAgents.terminalShell'],
  'deviceAgents.connect': ['deviceAgents.mode', 'deviceAgents.cloud', 'deviceAgents.local'],
  'background.section': [
    'background.startAtLogin',
    'background.showIconMenuBar',
    'background.showIconTray',
    'background.keepRunning',
  ],
  'plugins.section': ['plugins.slidev', 'plugins.slidevStatus'],
  'localDiagnostics.section': ['localDiagnostics.record'],
  'spelling.section': ['spelling.checkWhileTyping', 'spelling.languages'],
  'about.section': ['about.version', 'about.updates', 'about.autoUpdate'],
  'workspaceGeneral.details': [
    'workspaceGeneral.name',
    'workspaceGeneral.description',
    'workspaceGeneral.url',
  ],
  'workspaceGeneral.dangerZone': ['workspaceGeneral.delete'],
  'billing.planLimits': ['billing.brainsLimit', 'billing.storage'],
  'billing.subscription': ['billing.cancelPlan'],
  'brainGeneral.details': [
    'brainGeneral.name',
    'brainGeneral.description',
    'brainGeneral.url',
    'brainGeneral.mcpAddress',
  ],
  'brainGeneral.dangerZone': ['brainGeneral.transfer', 'brainGeneral.delete'],
  'brainPeople.generalAccessSection': ['brainPeople.generalAccess'],
  'filesAndLinks.contentRules': ['filesAndLinks.brokenLinks'],
  'filesAndLinks.attachments': [
    'filesAndLinks.attachmentLocation',
    'filesAndLinks.attachmentFolder',
  ],
} as const satisfies Partial<Record<SettingsSearchEntryId, readonly SettingsSearchEntryId[]>>;

export type SettingsSearchSectionHeading = keyof typeof SETTINGS_SEARCH_SECTION_ROWS;

export type SettingsSearchResultEntryId = Exclude<
  SettingsSearchEntryId,
  SettingsSearchSectionHeading
>;

function isSectionHeading(entry: SettingsSearchEntryId): entry is SettingsSearchSectionHeading {
  return Object.hasOwn(SETTINGS_SEARCH_SECTION_ROWS, entry);
}

export const SETTINGS_SEARCH_RESULT_ENTRY_IDS: readonly SettingsSearchResultEntryId[] =
  SETTINGS_SEARCH_ENTRY_IDS.filter(
    (entry): entry is SettingsSearchResultEntryId => !isSectionHeading(entry),
  );

const HEADING_OF = new Map<SettingsSearchEntryId, SettingsSearchSectionHeading>(
  Object.entries(SETTINGS_SEARCH_SECTION_ROWS).flatMap(([heading, rows]) =>
    isEntryId(heading) && isSectionHeading(heading)
      ? rows.map((row): [SettingsSearchEntryId, SettingsSearchSectionHeading] => [row, heading])
      : [],
  ),
);

export function settingsSearchSectionHeading(
  entry: SettingsSearchEntryId,
): SettingsSearchSectionHeading | undefined {
  return HEADING_OF.get(entry);
}
