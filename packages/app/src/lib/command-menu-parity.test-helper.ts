import { PALETTE_COMMANDS } from '@/components/command-palette-commands';

export const PALETTE_COMMAND_IDS = new Set<string>([
  ...PALETTE_COMMANDS.flatMap((cmd) => (cmd.menuActionId ? [cmd.menuActionId] : [])),
  'send-to-ai',
]);

export const APP_RESERVED_IDS = new Map<string, string>([
  ['delete', 'sidebar Trash id, distinct from the menu move-to-trash; not separately surfaced'],
  [
    'toggle-source',
    'view-in-source jump dispatched by the Desktop editor context menu; reachable there, not a Cmd+K palette row',
  ],
  ['version-history', 'deferred Project menu — not yet a shipped command anywhere'],
  ['focus-search', 'focus-routing id, not a user-facing command'],
  ['focus-command-palette', 'focus-routing id; self-referential inside the palette'],
  ['sign-in', 'sent by the menu bar or tray Sign In… row; the window starts its own Cloud sign-in'],
  ['undo', 'Edit menu history; a text field or the file tree takes it, not a palette row'],
  ['redo', 'Edit menu history; a text field or the file tree takes it, not a palette row'],
]);

export const MAIN_ROUTED_PALETTE_IDS = new Map<string, string>([
  [
    'open-folder',
    "sent to main as the in-window menubar sends it, so main's one rule asks the main window that asked or opens one",
  ],
]);

export const PRE_EXISTING_PALETTE_IDS = new Set<string>([
  'new-doc',
  'new-folder',
  'new-project',
  'send-to-ai',
  'report-bug',
  'send-feedback',
]);

export const HIDDEN_FILES_PALETTE_ROW = {
  id: 'toggle-show-hidden-files',
  query: 'hidden files',
  testid: 'command-palette-toggle-show-hidden-files',
} as const;

export const ID_BACKED: Array<{ testid: string; query: string; id: string }> = [
  { testid: 'command-palette-navigate-back', query: 'back', id: 'navigate-back' },
  { testid: 'command-palette-navigate-forward', query: 'forward', id: 'navigate-forward' },
  { testid: 'command-palette-toggle-sidebar', query: 'sidebar', id: 'toggle-sidebar' },
  { testid: 'command-palette-toggle-doc-panel', query: 'document panel', id: 'toggle-doc-panel' },
  { testid: 'command-palette-toggle-terminal', query: 'hide terminal', id: 'toggle-terminal' },
  { testid: 'command-palette-move-terminal', query: 'move terminal', id: 'move-terminal' },
  {
    testid: 'command-palette-toggle-agent-panel',
    query: 'agents',
    id: 'toggle-agent-panel',
  },
  { testid: 'command-palette-expand-all-tree', query: 'expand all', id: 'expand-all-tree' },
  { testid: 'command-palette-collapse-all-tree', query: 'collapse all', id: 'collapse-all-tree' },
  { testid: 'command-palette-new-terminal', query: 'new terminal', id: 'new-terminal' },
  { testid: 'command-palette-kill-terminal', query: 'kill terminal', id: 'kill-terminal' },
  { testid: 'command-palette-close-tab', query: 'close tab', id: 'close-active-tab-or-window' },
  { testid: 'command-palette-rename', query: 'rename', id: 'rename' },
  { testid: 'command-palette-duplicate', query: 'duplicate', id: 'duplicate' },
  { testid: 'command-palette-move-to-trash', query: 'move to trash', id: 'move-to-trash' },
  {
    testid: 'command-palette-reveal-in-finder',
    query: 'reveal in finder',
    id: 'reveal-in-finder',
  },
  { testid: 'command-palette-copy-full-path', query: 'copy full path', id: 'copy-full-path' },
  {
    testid: 'command-palette-copy-relative-path',
    query: 'copy relative path',
    id: 'copy-relative-path',
  },
];
