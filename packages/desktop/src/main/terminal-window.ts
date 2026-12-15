import { basename } from 'node:path';
import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import type { WindowView } from '@inkeep/openknowledge-core/shell-bridge';
import type { AgentWindowBrain } from './agents/agent-brain.ts';
import { type ShownBrain, terminalAgentWindowBrain } from './agents/window-agent-brain.ts';
import type { ShownBrainFolders, TerminalRoot } from './brain-folder.ts';
import type { SignedInAccount } from './endpoint-client/account-read.ts';
import { type TerminalReaper, wireWindowTerminalReap } from './terminal-lifecycle.ts';
import {
  registerTerminalWindow,
  type TerminalWindowContext,
  unregisterTerminalWindow,
} from './terminal-window-registry.ts';

export interface TerminalWindowHandle {
  readonly id: number;
  on(event: 'closed', listener: () => void): void;
}

export function terminalWindowTitle(brain: TerminalWindowContext): string {
  const title = 'OpenKnowledge Terminal';
  return brain.projectName === '' ? title : `${title} — ${brain.projectName}`;
}

export function trackTerminalWindow(
  window: TerminalWindowHandle,
  deps: { readonly terminalReaper: TerminalReaper; readonly project: TerminalWindowContext },
): void {
  registerTerminalWindow(window.id, deps.project);
  wireWindowTerminalReap(window, deps.terminalReaper);
  window.on('closed', () => {
    unregisterTerminalWindow(window.id);
  });
}

interface EditorTerminalContext {
  readonly projectName: string;
  readonly terminalRoot: TerminalRoot | null;
  readonly brain?: AgentWindowBrain;
}

export function brainWindowTerminalContext(
  shown: ShownBrain | null,
  view: WindowView | undefined,
  account: SignedInAccount,
  terminalRoot: TerminalRoot | null,
): EditorTerminalContext {
  const brain = terminalAgentWindowBrain(shown, view, account);
  return {
    projectName:
      shown === null
        ? (brain?.name ?? '')
        : (shown.name ?? (shown.folder === null ? '' : basename(shown.folder))),
    terminalRoot,
    ...(brain === null ? {} : { brain }),
  };
}

export function terminalRootOfBrain(
  brain: AgentWindowBrain,
  roots: Pick<ShownBrainFolders, 'brainTerminalRoot' | 'homeTerminalRoot'>,
): TerminalRoot | null {
  switch (brain.identity.kind) {
    case 'home':
      return roots.homeTerminalRoot();
    case 'folder':
      return null;
    case 'cloud': {
      const server =
        brain.cloudOrigin === undefined ? undefined : parseCloudServer(brain.cloudOrigin);
      const brainId = parseCloudBrainId(brain.identity.projectId);
      return server === undefined || brainId === undefined
        ? null
        : roots.brainTerminalRoot({ host: 'cloud', server, brainId });
    }
  }
}

interface TerminalWindowBrainDeps<TWindow> {
  readonly isTerminalAvailable: () => boolean;
  readonly getEditorContext: (win: TWindow) => EditorTerminalContext | undefined;
  readonly getTerminalContext: (win: TWindow) => TerminalWindowContext | undefined;
}

export function resolveTerminalWindowBrain<TWindow>(
  focused: TWindow | null,
  deps: TerminalWindowBrainDeps<TWindow>,
): TerminalWindowContext | undefined {
  if (focused === null || !deps.isTerminalAvailable()) return undefined;
  const editor = deps.getEditorContext(focused);
  if (editor !== undefined) {
    if (editor.terminalRoot === null) return undefined;
    const context = { root: editor.terminalRoot, projectName: editor.projectName };
    return editor.brain === undefined ? context : { ...context, brain: editor.brain };
  }
  return deps.getTerminalContext(focused);
}
