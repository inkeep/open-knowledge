import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { DocumentCapabilityList } from '@inkeep/openknowledge-core/public-api';
import { useMatch } from '@tanstack/react-router';
import { createContext, use, useSyncExternalStore } from 'react';
import { registerBrainScopeReset } from '@/lib/brain-scope';
import type { BrainAccessClassification } from './brain-access';
import { shellBrainPath } from './shell-paths';

export interface FileAccess {
  readonly capabilities: DocumentCapabilityList;
  readonly kind: 'file';
  readonly workspaceId: string;
  readonly brainId: string;
  readonly documentId: string;
  readonly path: DocumentPath;
  readonly documentPath: string;
  readonly docExt: string;
  readonly principalId: string;
}

export const FileAccessContext = createContext<FileAccess | null>(null);

export function useFileAccess(): FileAccess | null {
  return use(FileAccessContext);
}

export type PresentedFileState = 'opening' | 'shown' | 'failed';

let presented: {
  brainPath: string;
  access: BrainAccessClassification;
  file: PresentedFileState;
} | null = null;
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
function snapshot() {
  return presented;
}
export function presentedBrainAccessAt(brainPath: string): BrainAccessClassification | null {
  return presented?.brainPath === brainPath ? presented.access : null;
}
export function usePresentedBrainAccessAt(
  brainPath: string | null,
): BrainAccessClassification | null {
  const shown = useSyncExternalStore(subscribe, snapshot, snapshot);
  return brainPath !== null && shown?.brainPath === brainPath ? shown.access : null;
}
export function presentedFileStateAt(brainPath: string): PresentedFileState | null {
  return presented?.brainPath === brainPath ? presented.file : null;
}
export function usePresentedFileStateAt(brainPath: string | null): PresentedFileState | null {
  const shown = useSyncExternalStore(subscribe, snapshot, snapshot);
  return brainPath !== null && shown?.brainPath === brainPath ? shown.file : null;
}
export function noteFileState(brainPath: string, state: PresentedFileState): void {
  if (presented?.brainPath !== brainPath || presented.file === state) return;
  presented = { ...presented, file: state };
  for (const listener of listeners) listener();
}
export function presentedWorkspaceOf(brainId: string): string | undefined {
  const access = presented?.access;
  if (access?.kind !== 'member' && access?.kind !== 'setting-up') return undefined;
  return access.brain.id === brainId ? access.brain.workspaceId : undefined;
}

export function setPresentedBrainAccess(
  brainPath: string,
  access: BrainAccessClassification,
): void {
  if (presented?.brainPath === brainPath && presented.access === access) return;
  const file = presented?.brainPath === brainPath ? presented.file : 'opening';
  presented = { brainPath, access, file };
  for (const listener of listeners) listener();
}
registerBrainScopeReset(() => {
  presented = null;
  for (const listener of listeners) listener();
});

export function useRouteFileAccess(): FileAccess | null {
  const match = useMatch({ from: '/$workspace/$brain', shouldThrow: false });
  const shown = useSyncExternalStore(subscribe, snapshot, snapshot);
  const access =
    match && shown?.brainPath === shellBrainPath(match.params.workspace, match.params.brain)
      ? shown.access
      : match?.context.access;
  return access?.kind === 'file' ? access : null;
}
