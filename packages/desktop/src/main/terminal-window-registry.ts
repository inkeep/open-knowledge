import type { AgentWindowBrain } from './agents/agent-brain.ts';
import type { TerminalRoot } from './brain-folder.ts';
import type { TerminalCreateFolders } from './terminal-manager.ts';

export interface TerminalWindowContext {
  readonly root: TerminalRoot;
  readonly projectName: string;
  readonly brain?: AgentWindowBrain;
}

const terminalWindows = new Map<number, TerminalWindowContext>();

export function registerTerminalWindow(windowId: number, context: TerminalWindowContext): void {
  terminalWindows.set(windowId, context);
}

export function getTerminalWindowContext(windowId: number): TerminalWindowContext | undefined {
  return terminalWindows.get(windowId);
}

export function unregisterTerminalWindow(windowId: number): void {
  terminalWindows.delete(windowId);
}

export function terminalWindowBrainFolder(windowId: number): string | null {
  const root = terminalWindows.get(windowId)?.root;
  return root?.kind === 'brain-folder' ? root.folder : null;
}

export function terminalCreateFolders(
  root: TerminalRoot,
  cwd: string | undefined,
): TerminalCreateFolders {
  if (root.kind === 'home') return { projectRoot: null, cwd: cwd ?? root.folder };
  return cwd === undefined ? { projectRoot: root.folder } : { projectRoot: root.folder, cwd };
}
