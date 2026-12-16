import {
  BrainBootstrapSchema,
  type BrainBootstrapSource,
  type BrainServer,
  type BrainServerStatus,
} from '@inkeep/openknowledge-core/public-api';
import { vi } from 'vitest';
import { setBrowserBrainId } from '@/lib/brain-capabilities';

export const BRAIN_SERVER_FACTS: BrainServer = {
  serverInstanceId: 'srv-1',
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
  uploadLimits: null,
  trashRetentionDays: null,
  collaborationKeepAlive: null,
  editorOpenByteLimit: null,
};

export const BRAIN_SERVER_STATUS: BrainServerStatus = {
  localFiles: false,
  currentBranch: null,
  folderSync: null,
  skillsRevision: null,
  collaborationConnections: null,
  savedStateVectors: {},
  legacyConflictRecords: false,
  rebuildBackup: null,
  setAsideBrainDatabase: null,
  earlierBrainDatabases: [],
};

export function brainServerReadAnswer(
  url: RequestInfo | URL,
  {
    server,
    status,
  }: { readonly server?: Partial<BrainServer>; readonly status?: Partial<BrainServerStatus> } = {},
): Response | undefined {
  const { pathname } = new URL(url instanceof Request ? url.url : String(url), 'http://localhost');
  if (/\/v1\/brains\/[^/]+\/server$/.test(pathname))
    return Response.json({ ...BRAIN_SERVER_FACTS, ...server });
  if (/\/v1\/brains\/[^/]+\/server\/status$/.test(pathname))
    return Response.json({ ...BRAIN_SERVER_STATUS, ...status });
  return undefined;
}

export function showBrowserBrain(): void {
  vi.stubGlobal('window', {
    location: { origin: 'http://localhost', pathname: '/', protocol: 'http:' },
  });
  vi.stubGlobal('localStorage', { getItem: () => null });
  setBrowserBrainId('12345678-1234-4234-8234-123456789012');
}

export function leaveBrowserBrain(): void {
  setBrowserBrainId(null);
  vi.unstubAllGlobals();
}

export function serveBrainServerReads(
  answers: Parameters<typeof brainServerReadAnswer>[1] = {},
): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: RequestInfo | URL) => {
      const answer = brainServerReadAnswer(url, answers);
      if (answer === undefined) throw new Error(`unexpected request ${String(url)}`);
      return answer;
    }),
  );
}

export function serveBrainServerStatus(
  respond: () => Promise<Response>,
  server: Partial<BrainServer> = {},
): void {
  vi.stubGlobal('fetch', (url: RequestInfo | URL) =>
    new URL(String(url)).pathname.endsWith('/server/status')
      ? respond()
      : Promise.resolve(Response.json({ ...BRAIN_SERVER_FACTS, ...server })),
  );
}

export function refusedStatus(status: number, code: string): Response {
  return Response.json({ code, message: 'Refused' }, { status });
}

export function serveLocalBrainBootstrap(source: Partial<BrainBootstrapSource> = {}): void {
  const beneath = globalThis.fetch;
  const answer = BrainBootstrapSchema.parse({
    collabUrl: null,
    previewUrl: null,
    port: 443,
    singleFile: false,
    runtimeProfile: 'store-backed',
    localIdentity: {
      id: 'fixture-editor',
      displayName: 'Editor',
      displayEmail: 'editor@example.com',
      source: 'authenticated',
    },
    ...source,
  });
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    const pathname = new URL(
      input instanceof Request ? input.url : String(input),
      'http://localhost',
    ).pathname;
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
    return method === 'GET' && pathname === '/v1/brains/local/bootstrap'
      ? Promise.resolve(Response.json(answer))
      : beneath(input, init);
  });
}
