import type { FolderBindingManager } from '@inkeep/openknowledge-daemon/bindings';
import type { SyncedItemResolver } from './synced-item-resolver.ts';
import type { CloudWindowLookup } from './types.ts';

interface SyncedFolderConditionDeps {
  readonly windows: CloudWindowLookup;
  readonly folderBindings: Pick<FolderBindingManager, 'getState' | 'onState'>;
  readonly agent: Pick<SyncedItemResolver, 'agentAnswers' | 'onAgentAnswersChange'>;
}

export interface SyncedFolderCondition {
  holdsFor(webContentsId: number): boolean;
  onChange(listener: () => void): () => void;
  dispose(): void;
}

export function createSyncedFolderCondition(
  deps: SyncedFolderConditionDeps,
): SyncedFolderCondition {
  const listeners = new Set<() => void>();
  const bound = new Map<string, boolean>();
  const boundNow = (brainUrl: string) => {
    const synced = deps.folderBindings.getState(brainUrl) !== null;
    bound.set(brainUrl, synced);
    return synced;
  };
  let answering = deps.agent.agentAnswers();
  const announce = () => {
    for (const listener of listeners) listener();
  };
  const followAgent = () => {
    const next = deps.agent.agentAnswers();
    if (next === answering) return;
    answering = next;
    announce();
  };
  const followFolder = ({ projectUrl: brainUrl }: { readonly projectUrl: string }) => {
    const known = bound.get(brainUrl);
    if (boundNow(brainUrl) !== known) announce();
  };
  const stops = [
    deps.folderBindings.onState(followFolder),
    deps.agent.onAgentAnswersChange(followAgent),
  ];
  return {
    holdsFor(webContentsId) {
      const brainUrl = deps.windows.cloudWindowSpec(webContentsId)?.projectUrl;
      if (brainUrl === undefined) return false;
      const synced = boundNow(brainUrl);
      return deps.agent.agentAnswers() && synced;
    },
    onChange(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    dispose() {
      for (const stop of stops.splice(0)) stop();
      listeners.clear();
    },
  };
}
