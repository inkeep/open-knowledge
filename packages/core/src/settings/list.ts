import * as z from 'zod';
import {
  agentNewChatSettingsSchema,
  newChatSettingsDocumentSchema,
} from '../acp/new-chat-settings/index.ts';
import { HANDOFF_TARGET_IDS, HandoffTargetIdSchema } from '../agent-registry/ids.ts';
import {
  type AttachmentFolderPathVariableIssue,
  attachmentFolderPathVariableIssue,
  describeAttachmentFolderPathVariableIssue,
  isValidAttachmentFolderPath,
} from '../asset-naming/attachment-folder-path-rules.ts';
import {
  isReservedBrainStatePath,
  OPENKNOWLEDGE_DIR,
  RETIRED_CONFIG_DIR,
} from '../constants/openknowledge-dir.ts';
import { SUPPORTED_LOCALES } from '../i18n/locales.ts';
import { DIRECTORY_LEXICOGRAPHIC_ORDERS, DIRECTORY_SORT_ORDERS } from '../namespace/order.ts';
import { type OpenEnum, responseEnum } from '../public-api/response-enum.ts';
import { THEME_ID_PATTERN } from '../theme/theme-id.ts';
import { parseSavedThemeId } from '../theme/theme-plugins.ts';
import {
  defineSetting,
  type SettingKeptPer,
  type SettingName,
  type SettingsList,
  type SettingValue,
} from './entry.ts';
import type { settingsAnswerSchema } from './wire.ts';

const BROKEN_LINK_MARKS = ['off', 'on'] as const;

const brokenLinkMarks = z.enum(BROKEN_LINK_MARKS);

type BrokenLinkMarks = z.output<typeof brokenLinkMarks>;

function retiredLinkLevelAsOn(value: unknown): unknown {
  return value === 'warning' || value === 'error' ? 'on' : value;
}

const brokenLinkMarksReadingRetiredLevels: z.ZodType<BrokenLinkMarks, BrokenLinkMarks> =
  z.preprocess<unknown, typeof brokenLinkMarks, BrokenLinkMarks>(
    retiredLinkLevelAsOn,
    brokenLinkMarks,
  );

const brokenInternalLinks = defineSetting({
  name: 'validation.links',
  per: ['brain'],
  schema: brokenLinkMarksReadingRetiredLevels,
  answer: (meta): z.ZodType<OpenEnum<BrokenLinkMarks>, BrokenLinkMarks> =>
    z
      .preprocess<
        unknown,
        ReturnType<typeof responseEnum<typeof BROKEN_LINK_MARKS>>,
        BrokenLinkMarks
      >(retiredLinkLevelAsOn, responseEnum(BROKEN_LINK_MARKS))
      .meta(meta),
  default: 'on',
  description:
    'Whether editors highlight broken internal links. Write responses include `brokenLinks` regardless of this setting.',
});

export type AttachmentFolderPathValueIssue =
  | { kind: 'empty' }
  | { kind: 'outside-project' }
  | { kind: 'reserved-folder' }
  | AttachmentFolderPathVariableIssue;

export function attachmentFolderPathValueIssues(value: string): AttachmentFolderPathValueIssue[] {
  const issues: AttachmentFolderPathValueIssue[] = [];
  if (value.trim() === '') issues.push({ kind: 'empty' });
  if (!isValidAttachmentFolderPath(value)) issues.push({ kind: 'outside-project' });
  if (isReservedBrainStatePath(value)) issues.push({ kind: 'reserved-folder' });
  const variableIssue = attachmentFolderPathVariableIssue(value);
  if (variableIssue !== null) issues.push(variableIssue);
  return issues;
}

function describeAttachmentFolderPathValueIssue(issue: AttachmentFolderPathValueIssue): string {
  switch (issue.kind) {
    case 'empty':
      return 'An attachment folder cannot be empty or only spaces.';
    case 'outside-project':
      return "An attachment folder cannot contain '..' segments, NUL bytes, backslashes or a drive letter.";
    case 'reserved-folder':
      return `An attachment folder cannot be inside ${OPENKNOWLEDGE_DIR}, .git or the retired ${RETIRED_CONFIG_DIR} folder.`;
    case 'unknown-variable':
    case 'unclosed-braces':
    case 'repeated-variable':
      return describeAttachmentFolderPathVariableIssue(issue);
  }
}

const attachmentFolder = defineSetting({
  name: 'content.attachmentFolderPath',
  per: ['brain'],
  schema: z.string().superRefine((value, context) => {
    for (const issue of attachmentFolderPathValueIssues(value))
      context.addIssue({ code: 'custom', message: describeAttachmentFolderPathValueIssue(issue) });
  }),
  default: './{{filename}}.assets',
  description:
    'Where to save files added to a document: `./` its folder, `./folder` a subfolder, `/` the content root, `/folder` or `folder` a folder under the root. `{{filename}}`, at most once per folder name, inserts the document name without extension.',
});

const APPEARANCE_THEMES = ['light', 'dark', 'system'] as const;

const theme = defineSetting({
  name: 'appearance.theme',
  per: ['account'],
  schema: z.enum(APPEARANCE_THEMES).meta({
    description:
      'Interface mode: light, dark, or system to follow the operating system; without an override it defaults to system.',
  }),
  answer: (meta) => responseEnum(APPEARANCE_THEMES, meta),
  default: 'system',
  description:
    'Interface theme. Choose `light` or `dark`. The default, `system`, follows the operating system.',
});

const APPEARANCE_LANGUAGES = ['system', ...SUPPORTED_LOCALES] as const;

const language = defineSetting({
  name: 'appearance.language',
  per: ['account'],
  schema: z.enum(APPEARANCE_LANGUAGES).meta({
    description:
      'Interface language; system follows browser language preferences, and without an override it defaults to system without changing document content.',
  }),
  answer: (meta) => responseEnum(APPEARANCE_LANGUAGES, meta),
  default: 'system',
  description:
    'Interface language code. The default, `system`, follows browser or operating system preferences. Changing this setting leaves documents unchanged.',
});

const colorThemeSchema = z.string().regex(THEME_ID_PATTERN, {
  error:
    "Color theme id must be lowercase letters, digits, and hyphens, 1-32 characters (for example 'default' or 'dracula').",
});

const colorThemeLight = defineSetting({
  name: 'appearance.colorThemeLight',
  per: ['account'],
  schema: colorThemeSchema.meta({
    description:
      'Palette ID for light mode: default, a built-in palette, or a saved theme, using 1-32 lowercase letters, digits, or hyphens; without an override or a matching ID it renders as default.',
  }),
  default: 'default',
  description:
    'Light mode palette ID. Use `default` or the ID of a built-in palette or saved theme. IDs accept 1 to 32 lowercase letters, digits or hyphens. Unknown IDs display the default palette.',
});

const colorThemeDark = defineSetting({
  name: 'appearance.colorThemeDark',
  per: ['account'],
  schema: colorThemeSchema.meta({
    description:
      'Palette ID for dark mode: default, a built-in palette, or a saved theme, using 1-32 lowercase letters, digits, or hyphens; without an override or a matching ID it renders as default.',
  }),
  default: 'default',
  description:
    'Dark mode palette ID. Use `default` or the ID of a built-in palette or saved theme. IDs accept 1 to 32 lowercase letters, digits or hyphens. Unknown IDs display the default palette.',
});

const wordWrap = defineSetting({
  name: 'editor.wordWrap',
  per: ['account'],
  schema: z.boolean().meta({
    description:
      'Whether the source editor soft-wraps long lines; without an override it defaults to true.',
  }),
  default: true,
  description: 'Whether the source editor soft-wraps long lines.',
});

const previewTabs = defineSetting({
  name: 'editor.previewTabs',
  per: ['account'],
  schema: z.boolean().meta({
    description:
      'Whether single clicks in the Files and Skills sidebars reuse one preview tab instead of opening a tab each; without an override it defaults to true.',
  }),
  default: true,
  description: 'Whether single clicks in the Files and Skills sidebars reuse a preview tab.',
});

const checkWhileTyping = defineSetting({
  name: 'spelling.checkWhileTyping',
  per: ['device'],
  schema: z.boolean(),
  default: true,
  description: 'Whether spelling is checked while typing on this device.',
});

const spellingLanguages = defineSetting({
  name: 'spelling.languages',
  per: ['device'],
  schema: z.array(z.string().min(1)),
  default: [],
  description:
    'Languages used to check spelling on Windows and Linux. An empty list uses the system language. On macOS the system chooses the languages.',
});

export const diagnosticsRecord = defineSetting({
  name: 'diagnostics.record',
  per: ['device'],
  schema: z.boolean(),
  default: true,
  description: 'Whether OpenKnowledge records local diagnostics on this device.',
});

export const DEFAULT_DIAGNOSTICS_RECORD = diagnosticsRecord.default;

const UPDATE_MODES = ['automatic', 'manual'] as const;

const updateMode = defineSetting({
  name: 'updates.mode',
  per: ['device'],
  schema: z.enum(UPDATE_MODES),
  answer: (meta) => responseEnum(UPDATE_MODES, meta),
  default: 'automatic',
  description:
    '`automatic` checks for updates, downloads them and installs them. `manual` only checks on request and never downloads updates.',
});

const slidesEnabled = defineSetting({
  name: 'slides.enabled',
  per: ['device'],
  schema: z.boolean(),
  default: false,
  description:
    'Enables slide previews and presentations. Enabling this plugin downloads Slidev to the device.',
});

export const WINDOWS_TERMINAL_SHELLS = ['pwsh', 'windows_powershell', 'cmd', 'git_bash'] as const;

export type WindowsTerminalShell = (typeof WINDOWS_TERMINAL_SHELLS)[number];

const WINDOWS_TERMINAL_SHELL_SET: ReadonlySet<unknown> = new Set(WINDOWS_TERMINAL_SHELLS);

export function isWindowsTerminalShell(value: unknown): value is WindowsTerminalShell {
  return WINDOWS_TERMINAL_SHELL_SET.has(value);
}

const RENAMED_WINDOWS_TERMINAL_SHELLS = [
  'windows_powershell',
  'git_bash',
] as const satisfies readonly WindowsTerminalShell[];

const WINDOWS_TERMINAL_SHELLS_RENAMED_FROM: Readonly<Record<string, WindowsTerminalShell>> =
  Object.fromEntries(
    RENAMED_WINDOWS_TERMINAL_SHELLS.map((shell) => [shell.replaceAll('_', '-'), shell]),
  );

export const WINDOWS_TERMINAL_SHELL_CHOICES = ['automatic', ...WINDOWS_TERMINAL_SHELLS] as const;

export type WindowsTerminalShellChoice = (typeof WINDOWS_TERMINAL_SHELL_CHOICES)[number];

const terminalWindowsShell = defineSetting({
  name: 'terminal.windowsShell',
  per: ['device'],
  schema: z.enum(WINDOWS_TERMINAL_SHELL_CHOICES),
  answer: (meta) => responseEnum(WINDOWS_TERMINAL_SHELL_CHOICES, meta),
  default: 'automatic',
  renamedFrom: WINDOWS_TERMINAL_SHELLS_RENAMED_FROM,
  description:
    'Default shell for new Windows terminal tabs. `automatic` tries PowerShell 7 (`pwsh`), Windows PowerShell (`windows_powershell`) and Command Prompt (`cmd`) in order. Choose `git_bash` for Git Bash. If the selected shell is unavailable, OpenKnowledge uses `automatic`. macOS and Linux use `SHELL`.',
});

const backgroundShowIcon = defineSetting({
  name: 'background.showIcon',
  per: ['device'],
  schema: z.boolean(),
  default: false,
  description:
    'Whether to show the menu bar or system tray icon. With the icon visible, OpenKnowledge keeps running after you close all windows.',
});

const linksTrustedComputers = defineSetting({
  name: 'links.trustedComputers',
  per: ['device'],
  schema: z.array(z.string().min(1)),
  default: [],
  description:
    'Other computers whose files and folders open from links without asking first, on Windows. Ticking **Always open files and folders from** a computer when asked adds it. Remove a name to be asked again.',
});

const newChatSettingsAnswer = z.record(
  z.string(),
  z.object({
    configOptions: agentNewChatSettingsSchema.shape.configOptions.default({}),
    mode: agentNewChatSettingsSchema.shape.mode.default(null),
    contextWindow: agentNewChatSettingsSchema.shape.contextWindow.default(null),
  }),
);

const agentsNewChats = defineSetting({
  name: 'agents.newChats',
  per: ['account'],
  schema: newChatSettingsDocumentSchema,
  answer: (meta) => newChatSettingsAnswer.meta(meta),
  default: {},
  description:
    'Defaults for new chats with each agent: ACP `configOptions` and `mode`, and `contextWindow: largest` for the model’s largest context. Omit a setting or use `null` for the agent’s default. Saving never changes the agent’s own settings files.',
});

const agentsInMenus = defineSetting({
  name: 'agents.inMenus',
  per: ['device'],
  schema: z.record(z.string().min(1), z.boolean()),
  default: {},
  description:
    'Which agents appear in the chat composer and **Open with AI**, keyed `in-app:<source>:<id>` for chat agents, `terminal:<cli>` for CLIs and `desktop:<target>` for apps: `true` shows, `false` hides. Installed agents appear by default.',
});

export const BRAIN_TRUST_ANSWERS = ['trusted', 'declined'] as const;

export type BrainTrustAnswer = (typeof BRAIN_TRUST_ANSWERS)[number];

const agentsTrustedBrains = defineSetting({
  name: 'agents.trustedBrains',
  per: ['device'],
  schema: z.record(z.string().min(1), z.enum(BRAIN_TRUST_ANSWERS)),
  answer: (meta) => z.record(z.string(), responseEnum(BRAIN_TRUST_ANSWERS)).meta(meta),
  default: {},
  description:
    'Keyed by Cloud brain ID: whether Claude Code chats in the synced folder of that brain on this device run the hooks, MCP servers and settings it holds. A brain without an answer asks the first time it holds any.',
});

const agentsSkipSetupPrompt = defineSetting({
  name: 'agents.skipSetupPrompt',
  per: ['device'],
  schema: z.array(HandoffTargetIdSchema),
  answer: (meta) => z.array(responseEnum(HANDOFF_TARGET_IDS)).meta(meta),
  default: [],
  description:
    'External apps that skip the connection setup prompt when opened from OpenKnowledge on this device.',
});

const emailsSubscribedToMarketing = defineSetting({
  name: 'emails.subscribedToMarketing',
  per: ['account'],
  schema: z.boolean(),
  default: false,
  description:
    'Whether you signed up for marketing emails in OpenKnowledge. Unsubscribing by email leaves this value unchanged. Editing it does not change your mailing list subscription.',
});

const graphUrlNodesDocked = defineSetting({
  name: 'graph.urlNodesDocked',
  per: ['device'],
  schema: z.boolean(),
  default: false,
  description:
    'Whether the docked Graph shows a node for each external URL linked from a document.',
});

const graphUrlNodesFullscreen = defineSetting({
  name: 'graph.urlNodesFullscreen',
  per: ['device'],
  schema: z.boolean(),
  default: false,
  description:
    'Whether the full-screen Graph shows a node for each external URL linked from a document.',
});

const graphSkillNodesFullscreen = defineSetting({
  name: 'graph.skillNodesFullscreen',
  per: ['device'],
  schema: z.boolean(),
  default: true,
  description: 'Whether the full-screen Graph shows skill nodes on this device.',
});

const skillsDockExpanded = defineSetting({
  name: 'skills.dockExpanded',
  per: ['device'],
  schema: z.boolean(),
  default: false,
  description: 'Whether the Skills Studio panel under the Files sidebar is open on this device.',
});

const skillsDockHeight = defineSetting({
  name: 'skills.dockHeight',
  per: ['device'],
  schema: z.number().int().positive().nullable(),
  default: null,
  description: 'Height of the open Skills Studio panel in pixels. Use `null` to fit its contents.',
});

const showHidden = defineSetting({
  name: 'files.showHidden',
  per: ['device', 'brain'],
  schema: z.boolean(),
  default: false,
  description:
    'Whether the Files tree shows names starting with a dot. For a synced cloud brain, the desktop app also shows hidden files and folders stored only on this device. This setting does not affect syncing.',
});

const sortOrder = defineSetting({
  name: 'files.sortOrder',
  per: ['device', 'brain'],
  schema: z.enum(DIRECTORY_SORT_ORDERS),
  answer: (meta) => responseEnum(DIRECTORY_SORT_ORDERS, meta),
  renamedFrom: { filesFirst: 'files_first', foldersNestsFiles: 'folders_nests_files' },
  default: 'default',
  description: 'Sort order for files and folders in the Files tree.',
});

const nameOrder = defineSetting({
  name: 'files.nameOrder',
  per: ['device', 'brain'],
  schema: z.enum(DIRECTORY_LEXICOGRAPHIC_ORDERS),
  answer: (meta) => responseEnum(DIRECTORY_LEXICOGRAPHIC_ORDERS, meta),
  default: 'default',
  description: 'How the Files tree compares names when sorting each folder.',
});

const sortReverse = defineSetting({
  name: 'files.sortReverse',
  per: ['device', 'brain'],
  schema: z.boolean(),
  default: false,
  description: 'Whether to reverse the sort order in each folder.',
});

export const SETTINGS = [
  brokenInternalLinks,
  attachmentFolder,
  theme,
  language,
  colorThemeLight,
  colorThemeDark,
  wordWrap,
  previewTabs,
  checkWhileTyping,
  spellingLanguages,
  diagnosticsRecord,
  updateMode,
  slidesEnabled,
  terminalWindowsShell,
  backgroundShowIcon,
  linksTrustedComputers,
  agentsNewChats,
  agentsInMenus,
  agentsSkipSetupPrompt,
  agentsTrustedBrains,
  emailsSubscribedToMarketing,
  graphUrlNodesDocked,
  graphUrlNodesFullscreen,
  graphSkillNodesFullscreen,
  skillsDockExpanded,
  skillsDockHeight,
  showHidden,
  sortOrder,
  nameOrder,
  sortReverse,
] as const;

export const DEFAULT_ATTACHMENT_FOLDER_PATH = attachmentFolder.default;

function sameCombination(left: SettingKeptPer, right: SettingKeptPer): boolean {
  return left.length === right.length && left.every((place, index) => place === right[index]);
}

export function settingsKeptPer<L extends SettingsList, P extends SettingKeptPer>(
  list: L,
  per: P,
): readonly Extract<L[number], { readonly per: P }>[] {
  return list.filter((entry): entry is Extract<L[number], { readonly per: P }> =>
    sameCombination(entry.per, per),
  );
}

export const BRAIN_SETTINGS = settingsKeptPer(SETTINGS, ['brain'] as const);

export type BrainSettingsList = typeof BRAIN_SETTINGS;

export type BrainSettingName = SettingName<BrainSettingsList>;

export type BrainSettingValue<N extends BrainSettingName> = SettingValue<BrainSettingsList, N>;

export const ACCOUNT_SETTINGS = settingsKeptPer(SETTINGS, ['account'] as const);

export type AccountSettingsList = typeof ACCOUNT_SETTINGS;

export const COLOUR_THEME_SETTINGS = [
  'appearance.colorThemeLight',
  'appearance.colorThemeDark',
] as const;

export function savedThemeIdsInUse(
  settings: Pick<
    z.output<ReturnType<typeof settingsAnswerSchema<AccountSettingsList>>>['settings'],
    (typeof COLOUR_THEME_SETTINGS)[number]
  >,
): string[] {
  const ids = new Set<string>();
  for (const name of COLOUR_THEME_SETTINGS) {
    const value = settings[name]?.value;
    if (typeof value === 'string' && parseSavedThemeId(value).ok) ids.add(value);
  }
  return [...ids];
}

export type AccountSettingName = SettingName<AccountSettingsList>;

export type AccountSettingValue<N extends AccountSettingName> = SettingValue<
  AccountSettingsList,
  N
>;

export const DEVICE_SETTINGS = settingsKeptPer(SETTINGS, ['device'] as const);

export type DeviceSettingsList = typeof DEVICE_SETTINGS;

export type DeviceSettingName = SettingName<DeviceSettingsList>;

export type DeviceSettingValue<N extends DeviceSettingName> = SettingValue<DeviceSettingsList, N>;

export const DEVICE_BRAIN_SETTINGS = settingsKeptPer(SETTINGS, ['device', 'brain'] as const);

export type DeviceBrainSettingsList = typeof DEVICE_BRAIN_SETTINGS;

export type DeviceBrainSettingName = SettingName<DeviceBrainSettingsList>;

export type DeviceBrainSettingValue<N extends DeviceBrainSettingName> = SettingValue<
  DeviceBrainSettingsList,
  N
>;

export function settingNestedForm(name: SettingName<typeof SETTINGS>): string {
  return name
    .split('.')
    .reduceRight(
      (value, segment, depth) =>
        depth === 0 ? `${segment}: ${value}` : `{ ${segment}: ${value} }`,
      '<value>',
    );
}
