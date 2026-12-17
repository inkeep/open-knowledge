import type {
  CreateLocalBrainReply,
  CreateLocalBrainRequest,
  FolderSyncReply,
  FolderSyncRequest,
} from '@inkeep/openknowledge-core/server';
import type { LocalBrainEntry } from '@inkeep/openknowledge-local-brain';
import type { FederatedBrains, GatewayRequestScope } from '@inkeep/openknowledge-server/brain-mcp';
import {
  type AskStartingPlace,
  createFederatedLocalBrains,
  type RemoteBrains,
} from './federated-brains.ts';
import type { LocalBrains } from './local-brains.ts';

export interface GatewayBrainsOptions {
  readonly local: LocalBrains;
  readonly discover: () => LocalBrainEntry[] | Promise<LocalBrainEntry[]>;
  readonly startingPlace?: AskStartingPlace;
  readonly selectedServer?: string | null;
  readonly cloud?: RemoteBrains;
  readonly stateRoot?: string;
  readonly maxViews?: number;
  readonly deferRemoteCatalog?: boolean;
  readonly folderSyncNotices?: (projectId: string) => readonly string[];
  readonly createLocalBrain?: (request: CreateLocalBrainRequest) => Promise<CreateLocalBrainReply>;
  readonly deleteLocalBrain?: FederatedBrains['deleteLocalBrain'];
  readonly folderSync?: (
    request: FolderSyncRequest,
    signal: AbortSignal,
  ) => Promise<FolderSyncReply>;
}

export interface GatewayBrains {
  brainsFor(scope: GatewayRequestScope): FederatedBrains;
  release(connectionId: string, brainId?: string): void;
  close(): Promise<void>;
}

function scopedLocal(shared: LocalBrains, scope: GatewayRequestScope): LocalBrains {
  return {
    ...shared,
    pinned: () => shared.pinnedFor(scope.pinned, scope.pinnedId),
    startupContext: () => shared.startupContextFor(scope.cwd),
    close: async () => undefined,
  };
}

export function createGatewayBrains(options: GatewayBrainsOptions): GatewayBrains {
  const maxViews = options.maxViews ?? 128;
  const views = new Map<
    string,
    { readonly view: FederatedBrains & { close(): Promise<void> }; readonly connection: string }
  >();
  const drop = (key: string) => {
    const dropped = views.get(key);
    if (dropped === undefined) return;
    views.delete(key);
    void dropped.view.close();
  };
  return {
    release: (connectionId, brainId) => {
      if (brainId === undefined)
        for (const [key, { connection }] of views) if (connection === connectionId) drop(key);
      options.local.release(connectionId, brainId);
    },
    brainsFor(scope) {
      const key = JSON.stringify([
        scope.cwd ?? '',
        scope.pinned ?? '',
        scope.pinnedId ?? '',
        scope.connectionId ?? '',
      ]);
      const cached = views.get(key);
      if (cached) {
        views.delete(key);
        views.set(key, cached);
        return cached.view;
      }
      const view = createFederatedLocalBrains({
        ...(scope.cwd !== undefined ? { startupCwd: scope.cwd } : {}),
        ...(scope.pinned !== undefined ? { pinned: scope.pinned } : {}),
        ...(scope.pinnedId !== undefined ? { pinnedId: scope.pinnedId } : {}),
        ...(options.stateRoot !== undefined ? { stateRoot: options.stateRoot } : {}),
        ...(options.cloud !== undefined ? { cloud: options.cloud } : {}),
        ...(options.deferRemoteCatalog === true ? { deferRemoteCatalog: true } : {}),
        ...(options.selectedServer !== undefined ? { selectedServer: options.selectedServer } : {}),
        ...(options.startingPlace !== undefined ? { startingPlace: options.startingPlace } : {}),
        scopedCaller: scope.connectionId !== undefined,
        ...(options.createLocalBrain !== undefined
          ? { createLocalBrain: options.createLocalBrain }
          : {}),
        ...(options.deleteLocalBrain !== undefined
          ? { deleteLocalBrain: options.deleteLocalBrain }
          : {}),
        ...(options.folderSync !== undefined ? { folderSync: options.folderSync } : {}),
        ...(options.folderSyncNotices === undefined
          ? {}
          : { folderSyncNotices: options.folderSyncNotices }),
        discover: options.discover,
        local: scopedLocal(options.local, scope),
      });
      views.set(key, { view, connection: scope.connectionId ?? '' });
      if (views.size > maxViews) {
        const oldest = views.keys().next().value;
        if (oldest !== undefined) drop(oldest);
      }
      return view;
    },
    close: () => {
      for (const key of views.keys()) drop(key);
      return options.local.close();
    },
  };
}
