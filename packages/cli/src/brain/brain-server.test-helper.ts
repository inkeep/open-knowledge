import {
  type BrainServer,
  brainCapabilities,
  type PublicApiOutputs,
} from '@inkeep/openknowledge-core/public-api';
import { loadFederatedMcpFetch } from '@inkeep/openknowledge-server/brain-mcp';
import { publicApiErrorEnvelope } from '@inkeep/openknowledge-server/public-api-handler';

const BRAIN_SERVER = {
  serverInstanceId: 'server-1',
  runtimeVersion: '0.0.0-unknown',
  protocolVersion: 1,
  serves: {
    history: true,
    comments: true,
    search: true,
    uploads: true,
    trash: true,
    deleteUndo: true,
    linkGraph: true,
    agentThreads: false,
    skillMoves: false,
  },
  collaborationKeepAlive: null,
  uploadLimits: null,
  trashRetentionDays: null,
  editorOpenByteLimit: null,
} satisfies BrainServer;

export function answeringBrainServer(transport: typeof fetch): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    return request.method === 'GET' &&
      /\/v1\/brains\/[^/]+\/server$/.test(new URL(request.url).pathname)
      ? Response.json(BRAIN_SERVER)
      : transport(input, init);
  }) as typeof fetch;
}

export interface ListedCloudBrain {
  readonly id: string;
  readonly scope: string;
  readonly name: string;
}

export function readyCloudBrain(id: string, name: string) {
  return {
    id,
    kind: 'cloud',
    workspaceId: 'workspace',
    name,
    alias: name,
    description: '',
    audience: 'team',
    status: 'ready',
    ...brainCapabilities({ kind: 'role', role: 'owner', workspaceReadOnly: false }),
    origin: null,
    url: null,
    collabUrl: null,
    lastOpenedAt: null,
    createdAt: '2026-09-01T09:00:00.000Z',
    updatedAt: '2026-09-01T09:00:00.000Z',
    owners: [],
  } satisfies PublicApiOutputs['brains']['get'];
}

export function answeringCloudBrainRead(
  transport: typeof fetch,
  findBrain: (id: string) => ListedCloudBrain | undefined,
): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
    if (method !== 'GET') return transport(input, init);
    const url = new URL(input instanceof Request ? input.url : input);
    const id = /^\/v1\/brains\/([^/]+)$/.exec(url.pathname)?.[1];
    if (id === undefined) return transport(input, init);
    const brain = findBrain(decodeURIComponent(id));
    if (brain !== undefined) return Response.json(readyCloudBrain(brain.id, brain.name));
    const { body, status, headers } = publicApiErrorEnvelope('NOT_FOUND', 'Brain not found');
    return new Response(body, { status, headers });
  }) as typeof fetch;
}

export function listingCloudBrains(
  transport: typeof fetch,
  brains: readonly ListedCloudBrain[],
): typeof fetch {
  return answeringCloudBrainRead(
    (async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      if (request.method !== 'POST' || new URL(request.url).pathname !== '/mcp')
        return transport(input, init);
      const serve = await loadFederatedMcpFetch('0.0.0');
      return serve(request, await request.clone().json(), {
        list: async () => brains.map((brain) => ({ ...brain })),
        call: async () => {
          throw new Error('the upload command must not call a brain tool');
        },
      });
    }) as typeof fetch,
    (id) => brains.find((brain) => brain.id === id),
  );
}
