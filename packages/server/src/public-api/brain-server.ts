import { PROTOCOL_VERSION } from '@inkeep/openknowledge-core';
import type { CollabLivenessMode } from '@inkeep/openknowledge-core/collaboration-liveness';
import type { BrainServer, ServedBrainServerStatus } from '@inkeep/openknowledge-core/public-api';
import type { UploadLimits } from '@inkeep/openknowledge-core/uploads';
import { implement } from '@orpc/server';
import type { BrainRequestContext } from './brain-authorization.ts';
import { type BrainFamilyOptions, brainFamily } from './family.ts';
import { localV1Routes } from './local-v1-routes.ts';

export interface BrainServerSource {
  readonly serverInstanceId: string;
  readonly runtimeVersion: string;
  readonly comments: boolean;
  readonly search: boolean;
  readonly uploads: boolean;
  readonly uploadLimits: UploadLimits | undefined;
  readonly trashRetentionDays: number | undefined;
  readonly deleteUndo: boolean;
  readonly linkGraph: boolean;
  readonly agentThreads: boolean;
  readonly skillMoves: boolean;
  readonly collaborationKeepAlive: CollabLivenessMode | undefined;
  readonly editorOpenByteLimit: number | null;
}

export function brainServerOf(source: BrainServerSource): BrainServer {
  const limits = source.uploadLimits;
  return {
    serverInstanceId: source.serverInstanceId,
    runtimeVersion: source.runtimeVersion,
    protocolVersion: PROTOCOL_VERSION,
    serves: {
      history: true,
      comments: source.comments,
      search: source.search,
      uploads: source.uploads,
      trash: source.trashRetentionDays !== undefined,
      deleteUndo: source.deleteUndo,
      linkGraph: source.linkGraph,
      agentThreads: source.agentThreads,
      skillMoves: source.skillMoves,
    },
    collaborationKeepAlive: source.collaborationKeepAlive ?? null,
    uploadLimits:
      limits === undefined
        ? null
        : {
            maxSize: limits.maxSize,
            singlePartMaxSize: limits.singlePartMaxSize,
            basePartSize: limits.partSize,
            maxConcurrentParts: limits.maxConcurrentParts,
          },
    trashRetentionDays: source.trashRetentionDays ?? null,
    editorOpenByteLimit: source.editorOpenByteLimit,
  };
}

export interface BrainServerPublicApiOptions extends BrainFamilyOptions {
  readonly server: BrainServer;
  readonly serverStatus: () => Promise<ServedBrainServerStatus>;
}

export function createBrainServerPublicApi(options: BrainServerPublicApiOptions) {
  const family = brainFamily(options);
  const os = implement(localV1Routes.server.contract).$context<BrainRequestContext>();
  const api = os.use(family.authorized).use(family.owned);
  return family.serve(
    os.router({
      brains: {
        server: {
          get: api.brains.server.get.handler(() => options.server),
          status: { get: api.brains.server.status.get.handler(() => options.serverStatus()) },
        },
      },
    }),
  );
}
