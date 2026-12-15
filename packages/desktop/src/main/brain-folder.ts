import { cloudBrainBaseUrl } from '@inkeep/openknowledge-core/cloud-brain-url';
import {
  type BrainIdentity,
  type BrainRef,
  type DeviceBrainId,
  identityOf,
} from '@inkeep/openknowledge-core/names';
import type { ShellWindowId } from './window-states/window-states.ts';

export interface BrainFolderTarget {
  readonly cloudProjectUrl?: string;
  readonly projectPath?: string;
}

interface CloudFolderStates {
  getState(brainUrl: string): { readonly folder: string } | null;
}

interface BrainFolderDeps {
  readonly cloudFolders: () => CloudFolderStates | null;
}

interface BrainFolders {
  folderFor(brain: BrainFolderTarget): string | null;
}

export function createBrainFolders(deps: BrainFolderDeps): BrainFolders {
  const folderFor = (brain: BrainFolderTarget): string | null => {
    if (brain.cloudProjectUrl !== undefined) {
      return deps.cloudFolders()?.getState(brain.cloudProjectUrl)?.folder ?? null;
    }
    return brain.projectPath ? brain.projectPath : null;
  };
  return { folderFor };
}

export interface ShownBrainFolder {
  readonly brain: BrainRef;
  readonly folder: string | null;
}

export type TerminalRoot =
  | { readonly kind: 'brain-folder'; readonly folder: string }
  | { readonly kind: 'home'; readonly folder: string };

interface ShownBrainFolderDeps {
  readonly shownBrain: (window: ShellWindowId) => BrainRef | null;
  readonly showsHome: (window: ShellWindowId) => boolean;
  readonly localFolder: (brain: DeviceBrainId) => string | null;
  readonly cloudFolders: () => CloudFolderStates | null;
  readonly terminalAvailable: () => boolean;
  readonly home: () => string;
}

export interface ShownBrainFolders {
  brainFolder(brain: BrainIdentity): string | null;
  brainTerminalRoot(brain: BrainIdentity): TerminalRoot | null;
  homeTerminalRoot(): TerminalRoot | null;
  shownBrainFolder(window: ShellWindowId): ShownBrainFolder | null;
  terminalRoot(window: ShellWindowId): TerminalRoot | null;
}

export function createShownBrainFolders(deps: ShownBrainFolderDeps): ShownBrainFolders {
  const brainFolder = (brain: BrainIdentity): string | null =>
    brain.host === 'device'
      ? deps.localFolder(brain.brainId)
      : (deps.cloudFolders()?.getState(cloudBrainBaseUrl(brain.server, brain.brainId))?.folder ??
        null);
  const shownBrainFolder = (window: ShellWindowId): ShownBrainFolder | null => {
    const brain = deps.shownBrain(window);
    return brain === null ? null : { brain, folder: brainFolder(identityOf(brain)) };
  };
  const homeTerminalRoot = (): TerminalRoot | null =>
    deps.terminalAvailable() ? { kind: 'home', folder: deps.home() } : null;
  const brainTerminalRoot = (brain: BrainIdentity): TerminalRoot | null => {
    if (!deps.terminalAvailable()) return null;
    const folder = brainFolder(brain);
    if (folder !== null) return { kind: 'brain-folder', folder };
    return brain.host === 'cloud' ? homeTerminalRoot() : null;
  };
  const terminalRoot = (window: ShellWindowId): TerminalRoot | null => {
    const brain = deps.shownBrain(window);
    if (brain !== null) return brainTerminalRoot(identityOf(brain));
    return deps.showsHome(window) ? homeTerminalRoot() : null;
  };
  return { brainFolder, brainTerminalRoot, homeTerminalRoot, shownBrainFolder, terminalRoot };
}
