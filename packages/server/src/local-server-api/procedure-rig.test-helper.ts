import { createServer, IncomingMessage } from 'node:http';
import { Socket } from 'node:net';
import type { Document } from '@hocuspocus/server';
import { createPublicApiNodeHandler } from '../http/public-api-node.ts';
import { createLocalServerApi, type LocalServerApiOptions } from '../local-server-api.ts';
import { loggerFactory, type PinoLogger } from '../logger.ts';
import { listenOnLoopback } from '../loopback-rig-test-helpers.ts';
import { createMutationGate } from '../mutation-gate.ts';
import type { LocalAgentsApiDeps } from './agents.ts';
import type { LocalBrainOpenApiDeps } from './brain-open.ts';

import type { LocalCommentsApiDeps } from './comments.ts';
import type { LocalDocumentsApiDeps } from './documents.ts';
import type { LocalFolderSyncApiDeps } from './folder-sync.ts';
import type { LocalSkillsApiDeps } from './skills.ts';

export const LOOPBACK_PEER = '127.0.0.1';
export const EXTERNAL_PEER = '203.0.113.7';

export interface ProcedureRigOptions {
  readonly contentDir: string;
  readonly skillsHome: string;
  readonly log?: PinoLogger;
  readonly agents?: Partial<LocalAgentsApiDeps>;
  readonly documents?: Partial<LocalDocumentsApiDeps>;
  readonly comments?: LocalCommentsApiDeps;
  readonly folderSync?: LocalFolderSyncApiDeps;
  readonly projectOpen?: LocalBrainOpenApiDeps;
  readonly skills?: Partial<LocalSkillsApiDeps>;
  readonly storeBackedOperations?: ReadonlySet<string>;
  readonly semantics?: Partial<LocalServerApiOptions['semantics']>;
}

export type ProcedureRig = ReturnType<typeof createLocalServerApi>;

export const LOCAL_BRAIN_ID = '00000000-0000-4000-8000-000000000001';

export function inertAgentsDeps(
  contentDir: string,
  log: PinoLogger,
  homeDir: string,
): LocalAgentsApiDeps {
  return {
    log,
    contentDir,
    projectDir: undefined,
    homeDirOverride: homeDir,
    getPrincipal: undefined,
    acpRegistry: undefined,
    acpHarnessAvailability: async () => ({}),
    installedAgentsCache: {
      probeAll: async () => ({ claude: false, codex: false, cursor: false }),
      probeWithCache: async () => false,
    },
    agentIntegrations: undefined,
  };
}

export function inertDocumentsDeps(): LocalDocumentsApiDeps {
  return {
    docNotices: null,
    refreshDocumentsFromDisk: async () => ({ checked: 0, found: 0 }),
  };
}

function unexpectedSkillCall(): never {
  throw new Error('No test here calls a skill operation.');
}

export function inertSkillsDeps(): LocalSkillsApiDeps {
  return {
    editExternal: unexpectedSkillCall,
    moveScope: unexpectedSkillCall,
    detected: unexpectedSkillCall,
  };
}

export function buildProcedureRig(options: ProcedureRigOptions): ProcedureRig {
  const { contentDir, skillsHome } = options;
  const log = options.log ?? loggerFactory.getLogger('local-procedure-rig');
  const hocuspocus = { documents: new Map<string, Document>() };
  return createLocalServerApi({
    projectId: LOCAL_BRAIN_ID,
    log,
    hocuspocus,
    agentPresenceBroadcaster: undefined,
    documents: { ...inertDocumentsDeps(), ...options.documents },
    agents: { ...inertAgentsDeps(contentDir, log, skillsHome), ...options.agents },
    skills: { ...inertSkillsDeps(), ...options.skills },
    ...(options.comments === undefined ? {} : { comments: options.comments }),
    ...(options.folderSync === undefined ? {} : { folderSync: options.folderSync }),
    ...(options.projectOpen === undefined ? {} : { projectOpen: options.projectOpen }),
    ...(options.storeBackedOperations === undefined
      ? {}
      : { storeBackedOperations: options.storeBackedOperations }),
    semantics: {
      mutations: createMutationGate({ runWithinWriteWaitBudget: (fn) => fn() }),
      principalScope: undefined,
      ...options.semantics,
    },
  });
}

export function peer(
  remoteAddress: string,
  headers: Readonly<Record<string, string>> = {},
): IncomingMessage {
  const socket = new Socket();
  Object.defineProperty(socket, 'remoteAddress', { value: remoteAddress });
  const incoming = new IncomingMessage(socket);
  incoming.headers = { ...headers };
  return incoming;
}

export interface ProcedureCall {
  readonly method?: string;
  readonly body?: unknown;
  readonly rawBody?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly incoming?: IncomingMessage | null;
}

export interface ProcedureResponse {
  readonly status: number;
  readonly headers: Headers;
  readonly body: Record<string, unknown> | undefined;
}

export async function callProcedure(
  rig: ProcedureRig,
  path: string,
  init: ProcedureCall = {},
): Promise<ProcedureResponse> {
  const rawBody = init.rawBody ?? (init.body === undefined ? undefined : JSON.stringify(init.body));
  const request = new Request(`http://127.0.0.1${path}`, {
    method: init.method ?? (rawBody === undefined ? 'GET' : 'POST'),
    headers: {
      ...(rawBody === undefined ? {} : { 'content-type': 'application/json' }),
      ...init.headers,
    },
    ...(rawBody === undefined ? {} : { body: rawBody }),
  });
  const incoming = init.incoming === undefined ? peer(LOOPBACK_PEER) : init.incoming;
  const response = await rig.app.fetch(request, incoming === null ? {} : { incoming });
  const text = await response.text();
  return {
    status: response.status,
    headers: response.headers,
    body: text === '' ? undefined : (JSON.parse(text) as Record<string, unknown>),
  };
}

export interface ServedProcedureRig {
  readonly baseUrl: string;
  readonly port: number;
  close(): Promise<void>;
}

export async function serveProcedureRig(options: ProcedureRigOptions): Promise<ServedProcedureRig> {
  const rig = buildProcedureRig(options);
  const handle = createPublicApiNodeHandler(rig, {
    log: loggerFactory.getLogger('local-procedure-rig'),
  });
  const server = createServer((request, response) => {
    void handle(request, response).then((handled) => {
      if (!handled && !response.writableEnded) {
        response.writeHead(404);
        response.end();
      }
    });
  });
  const { baseUrl, port } = await listenOnLoopback(server);
  return {
    baseUrl,
    port,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
}
