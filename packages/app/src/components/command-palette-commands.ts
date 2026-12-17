import {
  COMMAND_IDENTITIES,
  type CommandContext,
  type CommandIdentity,
  type ContextualTargetKind as CommandTargetKind,
  DOCK_MOVE_COMMANDS,
  type DockMoveSide,
  evaluateCommandAvailability,
  evaluateCommandEnabled,
  requiredFileOp,
} from '@inkeep/openknowledge-core/commands/command-identity';
import {
  OPEN_KNOWLEDGE_DISCORD_URL,
  OPEN_KNOWLEDGE_DOCS_URL,
  OPEN_KNOWLEDGE_GITHUB_URL,
} from '@inkeep/openknowledge-core/constants/menu-labels';
import type { FileOpsCapabilities } from '@inkeep/openknowledge-core/schemas/api';
import type { MessageDescriptor } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import {
  ArrowLeftRight,
  Blocks,
  BookOpen,
  Bug,
  ChevronLeft,
  ChevronRight,
  Copy,
  Eye,
  FilePlus2,
  FileText,
  FolderOpen,
  FolderPlus,
  FoldVertical,
  Gamepad2,
  History,
  MessageSquare,
  Network,
  Package,
  PanelBottom,
  PanelLeft,
  PanelRight,
  PanelTop,
  Pencil,
  Plus,
  RefreshCw,
  Settings,
  Sparkles,
  SpellCheck,
  SquareArrowOutUpRight,
  SquareTerminal,
  Trash2,
  UnfoldVertical,
  X,
} from 'lucide-react';
import type { ComponentType } from 'react';
import { requestDocPanelTab } from '@/components/doc-panel-events';
import DiscordIcon from '@/components/icons/discord.svg?react';
import GithubIcon from '@/components/icons/github.svg?react';
import type { ResolvedNavigationTarget } from '@/components/navigation-targets';
import { PANE_ICON } from '@/components/pane-icons';
import { requestSkillsDockExpanded } from '@/components/skills-dock-expanded-store';
import { currentDocumentIndex } from '@/editor/page-list-cache';
import { brainSetupUnavailableCopy } from '@/lib/cloud-connection-copy';
import type { OkDesktopBridge, OkMenuAction } from '@/lib/desktop-bridge-types';
import { requestDockPaneMove } from '@/lib/dock-move-requests';
import {
  duplicateUnavailableHint,
  fileOpUnavailableMessage,
  fileOpWaitsForSetupMessage,
} from '@/lib/file-op-gating';
import { i18n } from '@/lib/i18n';
import type { KeyboardShortcutId } from '@/lib/keyboard-shortcuts';
import { openDocInNoteWindow } from '@/lib/open-note-window';
import { moveChatHistory, type PhysicalSide, swapEditorSidebars } from '@/lib/sidebar-side-store';
import { refuseOverStorageLimit } from '@/lib/storage-limit-capability';
import { terminalAvailable, type ViewMenuState } from '@/lib/view-menu-state-store';

export type ContextualTargetKind = Exclude<CommandTargetKind, 'project'>;

export function brainContextualTargetKind(
  target: ResolvedNavigationTarget | null,
): ContextualTargetKind {
  if (target === null) return 'none';
  switch (target.kind) {
    case 'doc':
    case 'folder-index':
      return 'doc';
    case 'folder':
      return 'folder';
    case 'asset':
      return 'asset';
    case 'skill-file':
    case 'large-file':
      return 'other-file';
    case 'missing':
    case 'skills':
    case 'skill-preview':
      return 'none';
  }
}

export interface PaletteCommandContext {
  bridge: OkDesktopBridge | null;
  singleFile: boolean;
  storeOwnsDocIdentity: boolean;
  fileOps: FileOpsCapabilities;
  fileOpsWaitForSetup: boolean;
  canEdit: boolean;
  canChangeSpellCheck: boolean;
  activeDocName: string | null;
  contextualTargetKind: ContextualTargetKind;
  viewMenuState: ViewMenuState;
  chatHistorySide: PhysicalSide;
  syncedFolderActive: boolean;
  linkGraphServed: boolean;
  localFsServed: boolean;
  agentChatsHosted: boolean;
  emitMenuAction(action: OkMenuAction): void;
  runAction(fn: () => Promise<void> | void, fallback?: string): void;
  openExternalUrl(url: string): void;
  closePalette(): void;
  openNewItemDialog(kind: 'file' | 'folder'): void;
  reportBug(): void;
  openSettings: (() => void) | null;
  openBugReportHistory(): void;
  openFeedbackDialog(): void;
  createBlankSkill(): void;
  openBlobRun(): void;
}

export type PaletteCommandGroup = 'commands' | 'project' | 'file' | 'view' | 'terminal' | 'app';

export interface PaletteCommand {
  id: string;
  menuActionId?: OkMenuAction;
  label(ctx: PaletteCommandContext): string;
  keywords: readonly string[];
  icon: ComponentType<{ className?: string }>;
  group: PaletteCommandGroup;
  visibility: 'always' | 'search-only';
  shortcutId?: KeyboardShortcutId;
  shortcutDesktopOnly?: boolean;
  checked?(ctx: PaletteCommandContext): boolean;
  available(ctx: PaletteCommandContext): boolean;
  enabled(ctx: PaletteCommandContext): boolean;
  disabledReason(ctx: PaletteCommandContext): { hint: string; ariaLabel: string } | null;
  dispatch(ctx: PaletteCommandContext): void;
}

const PALETTE_COMMAND_LABELS = {
  blobRun: msg`Blob Run`,
  back: msg`Back`,
  forward: msg`Forward`,
  newFile: msg`New file`,
  newFolder: msg`New folder`,
  openGraph: msg`Open graph`,
  openInNewWindow: msg`Open in New Window`,
  newSkill: msg`New skill`,
  newProject: msg`New brain`,
  openFolder: msg`Open folder`,
  openFile: msg`Open file`,
  openSkills: msg`Skills`,
  settings: msg`Settings`,
  reportBug: msg`Report a bug`,
  bugReportHistory: msg`Bug report history`,
  sendFeedback: msg`Send feedback`,
  rename: msg`Rename`,
  duplicate: msg`Duplicate`,
  moveToTrash: msg`Move to Trash`,
  revealInFinder: msg`Reveal in Finder`,
  copyFullPath: msg`Copy full path`,
  copyRelativePath: msg`Copy relative path`,
  closeTab: msg`Close tab`,
  sidebarShow: msg`Show sidebar`,
  sidebarHide: msg`Hide sidebar`,
  docPanelShow: msg`Show document panel`,
  docPanelHide: msg`Hide document panel`,
  swapEditorSidebars: msg`Swap file sidebar and document panel`,
  chatHistoryMoveLeft: msg`Move chat history to the left`,
  chatHistoryMoveRight: msg`Move chat history to the right`,
  terminalShow: msg`Show Terminal`,
  terminalHide: msg`Hide Terminal`,
  terminalMoveRight: msg`Move Terminal to right`,
  terminalMoveBottom: msg`Move Terminal to bottom`,
  agentPanelShow: msg`Show Agents`,
  agentPanelHide: msg`Hide Agents`,
  agentPanelAskSelection: msg`Ask AI About Selection`,
  editorMoveToLeftEdge: msg`Move Editor to the left edge of the window`,
  editorMoveToRightEdge: msg`Move Editor to the right edge of the window`,
  editorMoveToTopEdge: msg`Move Editor to the top edge of the window`,
  editorMoveToBottomEdge: msg`Move Editor to the bottom edge of the window`,
  agentsMoveToLeftEdge: msg`Move Agents to the left edge of the window`,
  agentsMoveToRightEdge: msg`Move Agents to the right edge of the window`,
  agentsMoveToTopEdge: msg`Move Agents to the top edge of the window`,
  agentsMoveToBottomEdge: msg`Move Agents to the bottom edge of the window`,
  terminalMoveToLeftEdge: msg`Move Terminal to the left edge of the window`,
  terminalMoveToRightEdge: msg`Move Terminal to the right edge of the window`,
  terminalMoveToTopEdge: msg`Move Terminal to the top edge of the window`,
  terminalMoveToBottomEdge: msg`Move Terminal to the bottom edge of the window`,
  showHiddenFiles: msg`Show hidden files`,
  expandAll: msg`Expand all`,
  collapseAll: msg`Collapse all`,
  newTerminal: msg`New Terminal`,
  killTerminal: msg`Kill Terminal`,
  checkForUpdates: msg`Check for updates`,
  setUpIntegrations: msg`Set up OpenKnowledge integrations`,
  checkSpelling: msg`Check spelling while typing`,
  openOnGithub: msg`OpenKnowledge on GitHub`,
  openDocs: msg`Documentation`,
  joinDiscord: msg`Join us on Discord`,
} as const satisfies Record<string, MessageDescriptor>;

export type PaletteLabelKey = keyof typeof PALETTE_COMMAND_LABELS;
export { PALETTE_COMMAND_LABELS };

const PLATFORM_PALETTE_COMMAND_LABELS = {
  win32: {
    revealInFinder: msg`Reveal in File Explorer`,
  },
  linux: {
    revealInFinder: msg`Open containing folder`,
  },
} as const satisfies Record<'win32' | 'linux', Partial<Record<PaletteLabelKey, MessageDescriptor>>>;

export { PLATFORM_PALETTE_COMMAND_LABELS };

function paletteLabelDescriptor(
  key: PaletteLabelKey,
  platform: string | null | undefined,
): MessageDescriptor {
  if (platform === 'win32' || platform === 'linux') {
    const override = (
      PLATFORM_PALETTE_COMMAND_LABELS[platform] as Partial<
        Record<PaletteLabelKey, MessageDescriptor>
      >
    )[key];
    if (override) return override;
  }
  return PALETTE_COMMAND_LABELS[key];
}

const DOCK_SIDE_ICON = {
  left: PanelLeft,
  right: PanelRight,
  top: PanelTop,
  bottom: PanelBottom,
} as const satisfies Record<DockMoveSide, ComponentType<{ className?: string }>>;

const COMMAND_ICONS: Record<string, ComponentType<{ className?: string }>> = {
  ...Object.fromEntries(
    DOCK_MOVE_COMMANDS.map((command) => [command.id, DOCK_SIDE_ICON[command.side]]),
  ),
  'open-blob-run': Gamepad2,
  'navigate-back': ChevronLeft,
  'navigate-forward': ChevronRight,
  'new-file': FilePlus2,
  'new-folder': FolderPlus,
  'open-graph': Network,
  'open-in-new-window': SquareArrowOutUpRight,
  'new-skill': Sparkles,
  'new-project': Plus,
  'open-folder': FolderOpen,
  'open-file': FileText,
  'open-skills': Package,
  settings: Settings,
  'report-bug': Bug,
  'bug-report-history': History,
  'send-feedback': MessageSquare,
  rename: Pencil,
  duplicate: Copy,
  'move-to-trash': Trash2,
  'reveal-in-finder': FolderOpen,
  'copy-full-path': Copy,
  'copy-relative-path': Copy,
  'close-tab': X,
  'toggle-sidebar': PanelLeft,
  'toggle-doc-panel': PanelRight,
  'swap-editor-sidebars': ArrowLeftRight,
  'move-chat-history-left': PanelLeft,
  'move-chat-history-right': PanelRight,
  'toggle-terminal': PANE_ICON.terminal,
  'move-terminal': SquareTerminal,
  'toggle-agent-panel': PANE_ICON.agents,
  'toggle-show-hidden-files': Eye,
  'expand-all-tree': UnfoldVertical,
  'collapse-all-tree': FoldVertical,
  'new-terminal': SquareTerminal,
  'kill-terminal': SquareTerminal,
  'check-for-updates': RefreshCw,
  'set-up-integrations': Blocks,
  'toggle-spell-check': SpellCheck,
  'open-github': GithubIcon,
  'open-docs': BookOpen,
  'open-discord': DiscordIcon,
};

const COMMAND_DISPATCH: Record<string, (ctx: PaletteCommandContext) => void> = {
  ...Object.fromEntries(
    DOCK_MOVE_COMMANDS.map((command) => [
      command.id,
      (ctx: PaletteCommandContext) => {
        ctx.closePalette();
        requestDockPaneMove({ pane: command.pane, side: command.side });
      },
    ]),
  ),
  'swap-editor-sidebars': (ctx) => {
    ctx.closePalette();
    swapEditorSidebars();
  },
  'move-chat-history-left': (ctx) => {
    ctx.closePalette();
    moveChatHistory('left');
  },
  'move-chat-history-right': (ctx) => {
    ctx.closePalette();
    moveChatHistory('right');
  },
  'open-blob-run': (ctx) => ctx.openBlobRun(),
  'new-file': (ctx) => {
    ctx.closePalette();
    if (!refuseOverStorageLimit(['createDocuments'])) ctx.openNewItemDialog('file');
  },
  'new-folder': (ctx) => {
    ctx.closePalette();
    ctx.openNewItemDialog('folder');
  },
  'open-graph': (ctx) => {
    ctx.closePalette();
    requestDocPanelTab('graph');
  },
  'open-in-new-window': (ctx) => {
    ctx.closePalette();
    const path = ctx.activeDocName ? currentDocumentIndex().pathOf(ctx.activeDocName) : undefined;
    if (path !== undefined) void openDocInNoteWindow(path, 'palette');
  },
  'new-skill': (ctx) => {
    ctx.closePalette();
    ctx.createBlankSkill();
  },
  'new-project': (ctx) => {
    ctx.emitMenuAction('new-project');
  },
  'open-folder': (ctx) => {
    const menu = ctx.bridge?.menu;
    if (!menu) return;
    ctx.closePalette();
    ctx.runAction(async () => {
      await menu.dispatch({ kind: 'command', command: 'open-folder-dialog' });
    });
  },
  'open-file': (ctx) => {
    const bridge = ctx.bridge;
    if (!bridge) return;
    ctx.runAction(() => bridge.project.openFile());
  },
  'open-skills': (ctx) => {
    ctx.closePalette();
    requestSkillsDockExpanded();
  },
  settings: (ctx) => {
    if (ctx.openSettings === null) return;
    ctx.closePalette();
    ctx.openSettings();
  },
  'report-bug': (ctx) => {
    ctx.reportBug();
  },
  'bug-report-history': (ctx) => {
    ctx.closePalette();
    ctx.openBugReportHistory();
  },
  'send-feedback': (ctx) => {
    ctx.closePalette();
    ctx.openFeedbackDialog();
  },
  'check-for-updates': (ctx) =>
    ctx.runAction(async () => {
      await ctx.bridge?.update.checkNow();
    }),
  'set-up-integrations': (ctx) =>
    ctx.runAction(async () => {
      await ctx.bridge?.mcpWiring.reconfigure();
    }),
  'toggle-spell-check': (ctx) =>
    ctx.runAction(async () => {
      await ctx.bridge?.spellcheck.toggle();
    }),
  'open-github': (ctx) => ctx.openExternalUrl(OPEN_KNOWLEDGE_GITHUB_URL),
  'open-docs': (ctx) => ctx.openExternalUrl(OPEN_KNOWLEDGE_DOCS_URL),
  'open-discord': (ctx) => ctx.openExternalUrl(OPEN_KNOWLEDGE_DISCORD_URL),
};

const STATE_AVAILABILITY: Readonly<
  Partial<Record<string, (ctx: PaletteCommandContext) => boolean>>
> = {
  'check-for-updates': (ctx) => ctx.bridge?.config?.updateEligibility !== 'self-managed',
  'move-chat-history-left': (ctx) => ctx.chatHistorySide === 'right',
  'move-chat-history-right': (ctx) => ctx.chatHistorySide === 'left',
  settings: (ctx) => ctx.openSettings !== null,
};

function paletteCoreContext(ctx: PaletteCommandContext): CommandContext {
  return {
    hiddenFilesOffered: ctx.viewMenuState.hiddenFilesOffered === true,
    host: ctx.bridge !== null ? 'desktop' : 'web',
    activeTargetKind: ctx.contextualTargetKind,
    singleFile: ctx.singleFile,
    terminalCapable: terminalAvailable(ctx.bridge, ctx.viewMenuState),
    terminalLive: ctx.viewMenuState.terminalLive === true,
    canExpandAll: ctx.viewMenuState.canExpandAll !== false,
    canCollapseAll: ctx.viewMenuState.canCollapseAll !== false,
    hasActiveDoc: ctx.activeDocName !== null,
    localFs: ctx.localFsServed,
    syncedFolder: ctx.syncedFolderActive,
    linkGraph: ctx.linkGraphServed,
    canEdit: ctx.canEdit,
    agentChats: ctx.agentChatsHosted,
  };
}

function resolvePaletteLabel(cmd: CommandIdentity, ctx: PaletteCommandContext): string {
  const platform = ctx.bridge?.platform;
  if (cmd.stateToggle) {
    const { overrideKey, overrideField } = cmd.stateToggle;
    if (
      overrideKey !== undefined &&
      overrideField !== undefined &&
      ctx.viewMenuState[overrideField] === true
    ) {
      return i18n._(PALETTE_COMMAND_LABELS[overrideKey as PaletteLabelKey]);
    }
    const visible =
      (ctx.viewMenuState[cmd.stateToggle.stateField] ?? cmd.stateToggle.defaultVisible) === true;
    const key = visible ? cmd.stateToggle.hideKey : cmd.stateToggle.showKey;
    return i18n._(paletteLabelDescriptor(key as PaletteLabelKey, platform));
  }
  if (cmd.placementToggle) {
    const key =
      ctx.viewMenuState.terminalPlacement === 'right'
        ? cmd.placementToggle.rightKey
        : cmd.placementToggle.bottomKey;
    return i18n._(paletteLabelDescriptor(key as PaletteLabelKey, platform));
  }
  return i18n._(paletteLabelDescriptor(cmd.labelKey as PaletteLabelKey, platform));
}

function busDispatch(cmd: CommandIdentity): (ctx: PaletteCommandContext) => void {
  const action = cmd.menuActionId as OkMenuAction;
  return (ctx) => ctx.emitMenuAction(action);
}

function toPaletteCommand(cmd: CommandIdentity): PaletteCommand {
  const presence = cmd.palette;
  if (!presence) throw new Error(`command ${cmd.id} has no palette presence`);
  const icon = COMMAND_ICONS[cmd.id];
  if (!icon) throw new Error(`command ${cmd.id} has no palette icon`);
  const checkField = cmd.checkField;
  return {
    id: cmd.id,
    menuActionId: cmd.menuActionId as OkMenuAction | undefined,
    label: (ctx) => resolvePaletteLabel(cmd, ctx),
    keywords: cmd.keywords,
    icon,
    group: presence.group,
    visibility: presence.visibility,
    shortcutId: cmd.shortcutId as KeyboardShortcutId | undefined,
    shortcutDesktopOnly: cmd.shortcutDesktopOnly,
    checked: checkField ? (ctx) => ctx.viewMenuState[checkField] === true : undefined,
    available: (ctx) =>
      evaluateCommandAvailability(cmd.availability, paletteCoreContext(ctx)) &&
      (STATE_AVAILABILITY[cmd.id]?.(ctx) ?? true),
    enabled: (ctx) =>
      (cmd.id !== 'toggle-spell-check' || ctx.canChangeSpellCheck) &&
      evaluateCommandEnabled(cmd.availability, {
        canChangeShowHiddenFiles: ctx.viewMenuState.canChangeShowHiddenFiles === true,
        activeTargetKind: ctx.contextualTargetKind,
        storeOwnsDocIdentity: ctx.storeOwnsDocIdentity,
        fileOps: ctx.fileOps,
      }),
    disabledReason: (ctx) => {
      const verb = requiredFileOp(cmd.availability, ctx.contextualTargetKind);
      if (!verb || ctx.fileOps[verb]) return null;
      if (ctx.fileOpsWaitForSetup)
        return { hint: brainSetupUnavailableCopy(), ariaLabel: fileOpWaitsForSetupMessage(verb) };
      return { hint: duplicateUnavailableHint(), ariaLabel: fileOpUnavailableMessage(verb) };
    },
    dispatch: COMMAND_DISPATCH[cmd.id] ?? busDispatch(cmd),
  };
}

export const PALETTE_COMMANDS: readonly PaletteCommand[] = COMMAND_IDENTITIES.flatMap((cmd) =>
  cmd.palette ? [toPaletteCommand(cmd)] : [],
);
