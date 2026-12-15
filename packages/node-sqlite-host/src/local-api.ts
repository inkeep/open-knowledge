import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Principal } from '@inkeep/openknowledge-core';
import { localApiContract } from '@inkeep/openknowledge-core/local-api';
import { listPublicApiProcedures } from '@inkeep/openknowledge-core/public-api';
import {
  type AcpRegistry,
  assertLocalHostComposition,
  composePublicApiHosts,
  createLocalMachineServices,
  createLocalOpenedBrainsApi,
  createLocalServerApi,
  createPublicApiFetch,
  createPublicApiNodeHandler,
  getLogger,
  type LocalMachineServicesOptions,
  type LocalPublicApi,
  localOpenedBrainsCallSemantics,
  localSkillRegistryCallSemantics,
  localV1Service,
  type MutationGate,
  type PrincipalResolver,
  type PublicApiRouteLabels,
} from '@inkeep/openknowledge-server';
import type { BrainRuntime } from '@inkeep/openknowledge-server/brain-runtime';
import type { MachineSkillCatalog } from '@inkeep/openknowledge-server/machine-skill-catalog';
import { createSkillRegistryApi } from '@inkeep/openknowledge-server/skill-registry-api';
import type { SkillImportRecordStore } from '@inkeep/openknowledge-server/storage-runtime';

export interface HostLocalApi extends PublicApiRouteLabels {
  owns(path: string): boolean;
  handle(request: IncomingMessage, response: ServerResponse): Promise<boolean>;
  readonly fetch: LocalPublicApi;
  readonly servedProcedures: ReadonlySet<string>;
  close(): Promise<void>;
}

export type HostMachineOptions = Pick<LocalMachineServicesOptions, 'agentIntegrations'>;

type HostDocuments = NonNullable<Parameters<typeof createLocalServerApi>[0]['documents']>;
type HostFolderSync = NonNullable<Parameters<typeof createLocalServerApi>[0]['folderSync']>;
type HostBrainOpen = NonNullable<Parameters<typeof createLocalServerApi>[0]['projectOpen']>;
type HostComments = NonNullable<Parameters<typeof createLocalServerApi>[0]['comments']>;

const COMMENT_OPERATIONS = new Set(
  listPublicApiProcedures(localApiContract.comments).map(({ route }) => route.operationId),
);

const DOCUMENT_OPERATIONS = new Set(
  listPublicApiProcedures({
    list: localApiContract.docNotices.list,
    dismiss: localApiContract.docNotices.dismiss,
    refresh: localApiContract.documents.refresh,
  }).map(({ route }) => route.operationId),
);

interface HostLocalApiOptions extends HostMachineOptions {
  readonly contentDir: string;
  readonly projectDir: string;
  readonly projectId: string;
  readonly principal: Principal;
  readonly principalResolver: PrincipalResolver;
  readonly recordBrainOpen: (principalId: string) => Promise<number>;
  readonly acpRegistry: AcpRegistry;
  readonly mutations: MutationGate;
  readonly singleFile?: boolean;
  readonly runtime: Pick<
    BrainRuntime,
    'hocuspocus' | 'agentPresence' | 'cc1Broadcaster' | 'servedPublicApi' | 'skillStores'
  >;
  readonly homeDirOverride?: string;
  readonly machineSkills: MachineSkillCatalog;
  readonly skillImports?: SkillImportRecordStore;
  readonly settleStoreWrites?: () => Promise<boolean>;
  readonly documents?: Omit<HostDocuments, 'docNotices'> & {
    readonly docNotices: NonNullable<HostDocuments['docNotices']>;
  };
  readonly folderSync?: HostFolderSync;
  readonly brainOpen?: HostBrainOpen;
  readonly comments?: HostComments;
  brainDocumentId(relPath: string): string | undefined;
}

function ownsLocalPath(path: string): boolean {
  return (
    path.startsWith('/v1/local/') ||
    path.startsWith('/v1/me/brains/') ||
    ownsSkillRegistryPath(path)
  );
}

function ownsSkillRegistryPath(path: string): boolean {
  // oxlint-disable-next-line ok/no-hand-written-api-path -- local host claims the skill registry path family before routing
  return path === '/v1/skill-registry' || path.startsWith('/v1/skill-registry/');
}

type HostSkillRegistryApiOptions = Pick<
  HostLocalApiOptions,
  'projectDir' | 'projectId' | 'mutations' | 'singleFile'
> & {
  readonly runtime: Pick<BrainRuntime, 'servedPublicApi'>;
};

function createHostSkillRegistry(options: HostSkillRegistryApiOptions) {
  return createSkillRegistryApi({
    projectDir: options.projectDir,
    projectId: options.projectId,
    semantics: localSkillRegistryCallSemantics({
      singleFile: options.singleFile === true,
      mutations: options.mutations,
      principalScope: undefined,
    }),
    skillSearchGitHubFallback: true,
  });
}

export function createHostSkillRegistryApi(options: HostSkillRegistryApiOptions): HostLocalApi {
  const log = getLogger('local-host-api');
  const registry = createHostSkillRegistry(options);
  return {
    owns: ownsSkillRegistryPath,
    handle: createPublicApiNodeHandler(registry, { log }),
    routeLabel: registry.routeLabel,
    fetch: createPublicApiFetch(registry, { log }),
    servedProcedures: localV1Service(options.runtime.servedPublicApi, registry).procedures,
    close: () => options.mutations.close(),
  };
}

export function createHostLocalApi(options: HostLocalApiOptions): HostLocalApi {
  const log = getLogger('local-host-api');
  const { mutations } = options;
  const singleFile = options.singleFile === true;
  const semantics = {
    singleFile,
    mutations,
    principalScope: undefined,
  } as const;
  const registry = createHostSkillRegistry(options);
  const machine = createLocalMachineServices({
    contentDir: options.contentDir,
    projectDir: options.projectDir,
    ...(options.homeDirOverride === undefined ? {} : { homeDirOverride: options.homeDirOverride }),
    log,
    acpRegistry: options.acpRegistry,
    getPrincipal: () => options.principal,
    agentIntegrations: options.agentIntegrations,
    machineSkills: options.machineSkills,
    brainDocumentId: (relPath) => options.brainDocumentId(relPath),
    ...(options.runtime.skillStores === undefined
      ? {}
      : { skillStores: options.runtime.skillStores }),
    ...(options.skillImports === undefined ? {} : { skillImports: options.skillImports }),
    ...(options.settleStoreWrites === undefined
      ? {}
      : { settleStoreWrites: options.settleStoreWrites }),
  });
  const local = createLocalServerApi({
    projectId: options.projectId,
    log,
    hocuspocus: options.runtime.hocuspocus,
    agentPresenceBroadcaster: options.runtime.agentPresence,
    agents: machine.agents,
    skills: machine.skills,
    ...(options.documents === undefined ? {} : { documents: options.documents }),
    ...(options.comments === undefined ? {} : { comments: options.comments }),
    ...(options.folderSync === undefined ? {} : { folderSync: options.folderSync }),
    ...(options.brainOpen === undefined ? {} : { projectOpen: options.brainOpen }),
    storeBackedOperations: new Set([
      ...machine.storeBackedOperations,
      ...(options.documents === undefined ? [] : DOCUMENT_OPERATIONS),
      ...(options.comments === undefined ? [] : COMMENT_OPERATIONS),
    ]),
    semantics,
  });
  const account = singleFile
    ? [registry]
    : [
        createLocalOpenedBrainsApi({
          projectId: options.projectId,
          acceptLocalAlias: true,
          principalResolver: options.principalResolver,
          semantics: localOpenedBrainsCallSemantics({ mutations }),
          recordOpen: options.recordBrainOpen,
        }),
        registry,
      ];
  assertLocalHostComposition({
    mutations,
    project: options.runtime.servedPublicApi,
    account,
    local,
  });
  const host = composePublicApiHosts(local, ...account);
  const handleApi = createPublicApiNodeHandler(host, { log });
  return {
    owns: ownsLocalPath,
    handle: handleApi,
    routeLabel: host.routeLabel,
    fetch: createPublicApiFetch(host, { log }),
    servedProcedures: localV1Service(options.runtime.servedPublicApi, ...account).procedures,
    close: () => mutations.close(),
  };
}
