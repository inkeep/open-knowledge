import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import {
  KEYBOARD_SHORTCUTS,
  SHORTCUT_CATEGORY_LABELS,
  type ShortcutCategory,
} from '@/lib/keyboard-shortcuts';
import type { SearchableText } from './settings-search-match';

export type SettingsSearchEntry = SearchableText;

function hotkeyCategory(category: ShortcutCategory): SettingsSearchEntry {
  return {
    label: SHORTCUT_CATEGORY_LABELS[category],
    keywords: [
      msg`keyboard shortcuts`,
      ...KEYBOARD_SHORTCUTS.filter((shortcut) => shortcut.category === category).map(
        (shortcut) => shortcut.title,
      ),
    ],
  };
}

const DANGER_ZONE: MessageDescriptor = msg`Danger zone`;

export const SETTINGS_SEARCH_ENTRIES = {
  'profile.details': { label: msg`Profile details` },
  'profile.picture': {
    label: msg`Profile picture`,
    keywords: [msg`avatar`],
  },
  'profile.name': {
    label: msg({ message: 'Name', context: 'person' }),
  },
  'profile.email': { label: msg`Email` },
  'profile.sessions': {
    label: msg`Sessions`,
    keywords: [msg`Sign out`],
  },
  'profile.dangerZone': { label: DANGER_ZONE },
  'profile.deleteAccount': { label: msg`Delete account` },

  'appearance.themes': { label: msg`Appearance and editing` },
  'appearance.theme': {
    label: msg`Theme`,
    keywords: [msg`Light`, msg`Dark`, msg`dark mode`],
  },
  'appearance.colorThemes': {
    label: msg`Change color themes`,
  },
  'appearance.languageSection': { label: msg`Language` },
  'appearance.language': { label: msg`Language` },
  'appearance.editor': { label: msg`Editor` },
  'appearance.wordWrap': { label: msg`Word wrap` },
  'appearance.previewTabs': {
    label: msg`Preview tabs`,
    description: msg`Reuse one tab when clicking through the sidebars`,
  },
  'appearance.followAgent': {
    label: msg`Follow the agent's edits`,
  },

  'hotkeys.general': hotkeyCategory('general'),
  'hotkeys.workspace': hotkeyCategory('workspace'),
  'hotkeys.search': hotkeyCategory('search'),
  'hotkeys.wysiwyg': hotkeyCategory('wysiwyg'),
  'hotkeys.source': hotkeyCategory('source'),
  'hotkeys.navigation': hotkeyCategory('navigation'),

  'accountAgents.connect': {
    label: msg`Connect an AI tool`,
  },
  'accountAgents.mcpAddress': {
    label: msg`MCP address`,
  },

  'workspaces.list': {
    label: msg`Your workspaces`,
    keywords: [msg`Workspaces`, msg`Leave workspace`, msg`Description`, msg`purpose`],
  },

  'accountDiagnostics.section': {
    label: msg`Detailed diagnostics in this browser`,
  },
  'accountDiagnostics.record': {
    label: msg`Record detailed diagnostics`,
    description: msg`Off stops recording and deletes what was recorded`,
  },
  'accountDiagnostics.clear': {
    label: msg`Recording so far`,
    description: msg`Deletes what this browser has recorded`,
  },

  'deviceAgents.tools': {
    label: msg`MCP and Skill`,
    description: msg`Add the OpenKnowledge MCP and skill to any agent on your computer.`,
  },
  'deviceAgents.terminal': {
    label: msg`Terminal command`,
    keywords: [msg`Terminal`],
  },
  'deviceAgents.terminalShellSection': { label: msg`Terminal shell` },
  'deviceAgents.terminalShell': {
    label: msg`Terminal shell`,
    keywords: [msg`shell`, msg`PowerShell`, msg`Git Bash`, msg`Command Prompt`],
  },
  'deviceAgents.connect': {
    label: msg`Connect an AI tool`,
  },
  'deviceAgents.mode': {
    label: msg`Connection mode`,
    description: msg`Agents can access brains on this computer`,
    keywords: [msg`Local brains only`],
  },
  'deviceAgents.cloud': {
    label: msg`Cloud connection`,
    description: msg`Cloud brains`,
  },
  'deviceAgents.local': {
    label: msg`On this computer`,
    description: msg`Local and Cloud brains`,
  },
  'deviceAgents.menus': {
    label: msg`Preferred agents`,
    description: msg`The agents you want to work with within the OpenKnowledge app.`,
  },

  'background.section': {
    label: msg`Startup and background`,
  },
  'background.startAtLogin': { label: msg`Start at login` },
  'background.showIconMenuBar': {
    label: msg`Show icon in the menu bar`,
    description: msg`Keeps folders syncing after you close the app`,
  },
  'background.showIconTray': {
    label: msg`Show icon in the system tray`,
    description: msg`Keeps folders syncing after you close the app`,
  },
  'background.keepRunning': {
    label: msg`Keep running in the background`,
    description: msg`Keeps folders syncing after you close the app`,
  },

  'plugins.section': { label: msg`Plugins` },
  'plugins.slidev': {
    label: msg`Slidev`,
    description: msg`Preview and present slide decks.`,
  },
  'plugins.slidevStatus': { label: msg`Slidev status` },

  'localDiagnostics.section': { label: msg`Diagnostics` },
  'localDiagnostics.record': {
    label: msg`Record diagnostics on this computer`,
    description: msg`Local brains record server logs, timing traces and a lost-edit guard log that contains no page text. The app also keeps a recording for each brain you open, which a bug report includes only when you tick Detailed diagnostics. Turning this off stops new recordings and deletes that recording, but a report you choose to send can still include earlier files.`,
  },

  'spelling.section': { label: msg`Spelling` },
  'spelling.checkWhileTyping': {
    label: msg`Check spelling while typing`,
    description: msg`Underlines misspelled words in the editor.`,
    keywords: [msg`spellcheck`],
  },
  'spelling.languages': {
    label: msg`Spelling languages`,
    keywords: [msg`spellcheck`],
  },

  'about.section': { label: msg`About & updates` },
  'about.version': {
    label: msg`Version`,
    keywords: [msg`Release notes`],
  },
  'about.updates': {
    label: msg`Updates`,
    keywords: [msg`Check for updates`],
  },
  'about.autoUpdate': {
    label: msg`Download and install updates automatically`,
  },

  'workspaceGeneral.details': { label: msg`Workspace details` },
  'workspaceGeneral.name': { label: msg`Name` },
  'workspaceGeneral.description': {
    label: msg`Description`,
    keywords: [msg`purpose`],
  },
  'workspaceGeneral.url': { label: msg`URL` },
  'workspaceGeneral.plan': {
    label: msg`Plan`,
    keywords: [msg`Billing`],
  },
  'workspaceGeneral.dangerZone': { label: DANGER_ZONE },
  'workspaceGeneral.delete': { label: msg`Delete workspace` },

  'members.companyAccess': {
    label: msg`Company access`,
    description: msg`People with a Google Workspace account at an approved domain can join this workspace as members, without an invitation. Members at an approved domain can also invite others from the same domain.`,
    keywords: [msg`domain`],
  },
  'members.people': {
    label: msg`People in this workspace`,
    keywords: [msg`Members`, msg`Invite`, msg`Find a member`],
  },
  'members.personal': {
    label: msg`Add people in a Team workspace`,
    keywords: [msg`Members`, msg`Invite`],
  },

  'storage.planLimits': {
    label: msg`Plan limits`,
    keywords: [msg`Storage`, msg`Documents`, msg`Assets`],
  },
  'storage.byBrain': {
    label: msg`By brain`,
    keywords: [msg`Storage by brain`],
  },

  'billing.plan': {
    label: msg`Plan`,
    keywords: [msg`Price`, msg`Next bill`, msg`Seats in use`, msg`Upgrade`],
  },
  'billing.planLimits': { label: msg`Plan limits` },
  'billing.brainsLimit': { label: msg`Brains` },
  'billing.storage': { label: msg`Storage` },
  'billing.plans': { label: msg`Plans` },
  'billing.subscription': { label: msg`Subscription` },
  'billing.cancelPlan': { label: msg`Cancel plan` },

  'brainGeneral.details': { label: msg`Brain details` },
  'brainGeneral.name': { label: msg`Name` },
  'brainGeneral.description': {
    label: msg`Description`,
    keywords: [msg`purpose`],
  },
  'brainGeneral.url': { label: msg`URL` },
  'brainGeneral.mcpAddress': { label: msg`MCP address` },
  'brainGeneral.dangerZone': { label: DANGER_ZONE },
  'brainGeneral.transfer': {
    label: msg`Transfer to another workspace`,
  },
  'brainGeneral.delete': { label: msg`Delete brain` },

  'brainPeople.generalAccessSection': {
    label: msg`Workspace access`,
  },
  'brainPeople.generalAccess': {
    label: msg`Workspace access`,
    keywords: [msg`General access`],
  },
  'brainPeople.people': {
    label: msg`People with access`,
    keywords: [msg`People with direct access`, msg`Invite`],
  },
  'brainPeople.invited': {
    label: msg`Invited`,
    keywords: [msg`Invitations`],
  },
  'brainPeople.sharedFiles': { label: msg`Shared files` },

  'published.pages': {
    label: msg`Pages published from this brain`,
    keywords: [msg`Published pages`, msg`Unpublish`],
  },

  'filesAndLinks.contentRules': { label: msg`Content rules` },
  'filesAndLinks.brokenLinks': {
    label: msg`Broken internal links`,
  },
  'filesAndLinks.attachments': { label: msg`Attachments` },
  'filesAndLinks.attachmentLocation': {
    label: msg`Location`,
  },
  'filesAndLinks.attachmentFolder': { label: msg`Folder` },

  'brainStorage.brainCapacity': { label: msg`Brain capacity` },
  'brainStorage.workspaceCapacity': {
    label: msg`Workspace capacity`,
  },
  'brainStorage.largest': { label: msg`Largest items` },

  'trash.deleted': {
    label: msg`Deleted items`,
    keywords: [msg`Trash`, msg`Empty trash`],
  },

  'folderSync.folder': {
    label: msg`Folder sync`,
    keywords: [
      msg`Folder`,
      msg`Choose folder`,
      msg`Change folder`,
      msg`Stop syncing`,
      msg`Repair folder sync`,
      msg`Git branches`,
    ],
  },
  'folderSync.backgroundSync': {
    label: msg`Background sync`,
    keywords: [msg`Enable background sync`],
  },
  'folderSync.stuckFiles': {
    label: msg`Files that are not syncing`,
  },
  'folderSync.notices': { label: msg`Folder sync notices` },
  'folderSync.dangerZone': {
    label: DANGER_ZONE,
    keywords: [msg`Remove from this device`],
  },
} as const satisfies Record<string, SettingsSearchEntry>;

export type SettingsSearchEntryId = keyof typeof SETTINGS_SEARCH_ENTRIES;

export const HOTKEY_CATEGORY_ENTRIES = {
  general: 'hotkeys.general',
  workspace: 'hotkeys.workspace',
  search: 'hotkeys.search',
  wysiwyg: 'hotkeys.wysiwyg',
  source: 'hotkeys.source',
  navigation: 'hotkeys.navigation',
} as const satisfies Record<ShortcutCategory, SettingsSearchEntryId>;
