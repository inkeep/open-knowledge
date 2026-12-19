import type {
  OkMenuAction,
  OkMenuActionBufferPolicy,
  OkMenuActionDispatch,
} from '@inkeep/openknowledge-core/desktop-bridge';

export const MAX_BUFFERED_MENU_ACTIONS = 32;

export const MENU_ACTION_BUFFER_POLICY: Readonly<Record<OkMenuAction, OkMenuActionBufferPolicy>> = {
  delete: 'never-buffer',
  'move-to-trash': 'never-buffer',
  'close-active-tab-or-window': 'never-buffer',
  'kill-terminal': 'never-buffer',
  undo: 'never-buffer',
  redo: 'never-buffer',

  'toggle-sidebar': 'parity',
  'toggle-source': 'parity',
  'toggle-doc-panel': 'parity',
  'toggle-terminal': 'parity',
  'toggle-agent-panel': 'parity',
  'toggle-show-hidden-files': 'parity',
  'move-terminal': 'parity',

  'new-doc': 'additive',
  'new-folder': 'additive',
  'new-project': 'additive',
  'open-folder': 'additive',
  rename: 'additive',
  'version-history': 'additive',
  'focus-search': 'additive',
  'focus-command-palette': 'additive',
  'navigate-back': 'additive',
  'navigate-forward': 'additive',
  duplicate: 'additive',
  'reveal-in-finder': 'additive',
  'send-to-ai': 'additive',
  'copy-full-path': 'additive',
  'copy-relative-path': 'additive',
  'expand-all-tree': 'additive',
  'collapse-all-tree': 'additive',
  'new-terminal': 'additive',
  'report-bug': 'additive',
  'send-feedback': 'additive',
  'sign-in': 'additive',
};

export function bufferUndeliveredMenuAction(
  buffer: OkMenuActionDispatch[],
  dispatch: OkMenuActionDispatch,
): boolean {
  const policy = MENU_ACTION_BUFFER_POLICY[dispatch.action];
  if (policy === 'never-buffer') return false;
  if (policy === 'parity' && buffer.at(-1)?.action === dispatch.action) return true;
  if (buffer.length >= MAX_BUFFERED_MENU_ACTIONS) buffer.shift();
  buffer.push(dispatch);
  return true;
}
