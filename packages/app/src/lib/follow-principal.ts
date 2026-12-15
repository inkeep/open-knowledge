import {
  getBrowserBrainPrincipal,
  isDesktopPage,
  subscribeBrowserBrain,
} from './brain-capabilities';
import {
  getShownBrain,
  registerBrainScopeReset,
  type ShownBrain,
  subscribeShownBrain,
} from './brain-scope';

interface FolderBrainPrincipal {
  readonly server: string;
  readonly brainId: string;
  readonly principalId: string;
}

let folderBrainPrincipal: FolderBrainPrincipal | null = null;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

function setFolderBrainPrincipal(next: FolderBrainPrincipal | null): void {
  if (
    folderBrainPrincipal === next ||
    (folderBrainPrincipal !== null &&
      next !== null &&
      folderBrainPrincipal.server === next.server &&
      folderBrainPrincipal.brainId === next.brainId &&
      folderBrainPrincipal.principalId === next.principalId)
  )
    return;
  folderBrainPrincipal = next;
  notify();
}

export function noteFolderBrainPrincipal(readFor: ShownBrain | null, principalId: string): void {
  if (readFor?.kind !== 'local' || !isDesktopPage()) return;
  setFolderBrainPrincipal({ server: readFor.server, brainId: readFor.brain.brainId, principalId });
}

function shownFolderBrainPrincipalId(): string | null {
  const noted = folderBrainPrincipal;
  const shown = getShownBrain();
  if (noted === null || shown?.kind !== 'local') return null;
  return noted.server === shown.server && noted.brainId === shown.brain.brainId
    ? noted.principalId
    : null;
}

export function getFollowPrincipalId(): string | null {
  return getBrowserBrainPrincipal()?.id ?? shownFolderBrainPrincipalId();
}

export function subscribeFollowPrincipal(listener: () => void): () => void {
  listeners.add(listener);
  const stopBrain = subscribeBrowserBrain(listener);
  const stopShown = subscribeShownBrain(listener);
  return () => {
    listeners.delete(listener);
    stopBrain();
    stopShown();
  };
}

registerBrainScopeReset(() => {
  setFolderBrainPrincipal(null);
});
