import {
  resolveUploadPlacement,
  uploadAnchorDocument,
} from '@inkeep/openknowledge-core/asset-naming';
import {
  AGENT_CONNECTION_TYPES,
  CONNECTION_TYPE_HEADER,
  isAgentConnectionType,
} from '@inkeep/openknowledge-core/client-version';
import { SESSION_ID_HEADER, SESSION_NAME_HEADER } from '@inkeep/openknowledge-core/public-api';
import { uploadParentNotFoundMessage } from '@inkeep/openknowledge-core/uploads';
import { Hono, type MiddlewareHandler } from 'hono';
import { parseAgentBodyFields, type RawWriterId } from '../../agent-id.ts';
import { normalizeSummary } from '../../agent-write-summary.ts';
import { brainExecDeps, type ExecAssetLinks, type ExecCallDeps } from '../../bash/exec-call.ts';
import {
  type BrainActionAccess,
  type BrainPermissionAccess,
  withBrainActionScope,
} from '../../brain-action-authority.ts';
import { documentAt } from '../../brain-create-route.ts';
import { BrainOpenRefusal } from '../../brain-open-refusal.ts';
import { operationProblem } from '../../brain-operation-error.ts';
import { importUploadedDocument } from '../../brain-pages/import.ts';
import { unavailable } from '../../brain-pages/problems.ts';
import type { BrainRuntime } from '../../brain-runtime.ts';
import type { CommentsApiProviders } from '../../comments/providers.ts';
import { type BrainDocumentByIdReader, brainDocumentByIdReader } from '../../document-listing.ts';
import { declaredActionAccess, ENTRY_ACTIONS } from '../../entry-actions.ts';
import { brainHttpBoundary } from '../../http/brain-http-boundary.ts';
import { type PrincipalResolver, principalDisplayName } from '../../identity/principal-resolver.ts';
import { resolveActor } from '../../identity/resolve-actor.ts';
import type { WriteAdmission } from '../../mutation-gate.ts';
import { traceOperation } from '../../operation-tracing.ts';
import { getLogger } from '../../runtime-logger.ts';
import type { StoreFileOps } from '../../services/store-file-ops.ts';
import type { AssetStore, ResidentDocuments, StorageProviders } from '../../storage/providers.ts';
import { type AccountV1, withAccountRoutes } from './generated/binding/account-routes.ts';
import { inProcessBinding } from './generated/binding/in-process.ts';
import type { ForwardedAgentIdentity, V1Host } from './generated/binding/types.ts';
import type { BrainFileReads } from './generated/extras/read-asset.ts';
import { brainDocumentAdvisor } from './shared/advise.ts';
import type { BrainNameSource } from './shared/brain.ts';
import { brainCaller, forwardedApiSession } from './shared/caller.ts';
import type { AgentPresenceWriter } from './shared/presence.ts';
import { calledToolName, parseMcpJson, readCappedMcpBody } from './shared/request-body.ts';
import type { AgentRunIdentity } from './shared/run.ts';
import {
  mcpClientOutdated,
  mcpIdentityUnavailable,
  mcpRequestTooLarge,
  mcpTransportError,
} from './shared/transport-error.ts';
import { type BrainUploadProfile, brainOpenUploadRefusal } from './shared/upload-answers.ts';
import type { BrainSkillsSource } from './skills-extension.ts';
import type {
  BrainImportedDocument,
  BrainUploadActor,
  BrainUploadAttribution,
  BrainUploadCaller,
  BrainUploadInput,
  BrainUploadOps,
  BrainUploadResult,
  BrainUploadTools,
} from './tools/upload.ts';

export { EXEC_QUEUE_BOUND } from '../../bash/exec-call.ts';
export type { FederatedBrainsOutput } from './federated/catalog.ts';
export { federatedBrainsOutputSchema } from './federated/catalog.ts';
export type {
  FederatedApiFailureFacts,
  FederatedFailure,
  FederatedHostFailure,
} from './federated/failure.ts';
export { federatedFailure, federatedFailureOf } from './federated/failure.ts';
export type {
  FederatedApiCall,
  FederatedBrain,
  FederatedBrains,
  FederatedClient,
  FederatedDeviceSettings,
  FederatedMcpFetch,
  FederatedRelay,
  FederatedRelayCall,
  FederatedServeOptions,
  ForwardedToolCall,
  SyncedFolder,
  SyncedFolderTrashAnswer,
} from './federated/types.ts';
export type { AccountV1 } from './generated/binding/account-routes.ts';
export { runApiToolOperation } from './generated/binding/brain-host.ts';
export { callApiProcedure } from './generated/binding/in-process.ts';
export type { ForwardedCreator, V1Host } from './generated/binding/types.ts';
export type { BrainFileReads, BrainStoredBytes } from './generated/extras/read-asset.ts';
export { cloudMcpServed } from './generated/tools/assemble.ts';
export { READ_FILE_IMAGE_MAX_BYTES } from './generated/tools/registry.ts';
export type {
  BrainName,
  BrainNameSource,
  BrainResolution,
} from './shared/brain.ts';
export { resolveBrain } from './shared/brain.ts';
export { sentBrainConnectionId } from './shared/caller.ts';
export {
  BRAIN_MCP_CONTRACT,
  BRAIN_MCP_CONTRACT_HEADER,
  BRAIN_MCP_ID_HEADER,
  BRAIN_MCP_PATH,
  EARLIER_BRAIN_MCP_HEADER,
} from './shared/contract.ts';
export { BRAIN_NAMES_META_KEY, MODERN_PROTOCOL_VERSION } from './shared/protocol.ts';
export { parseMcpJson } from './shared/request-body.ts';
export type { AgentRunIdentity } from './shared/run.ts';
export type { SkillsHintRequest } from './shared/skills-hint.ts';
export { mcpTransportError } from './shared/transport-error.ts';
export type {
  BrainUploadProfile,
  BrainUploadRefusal,
} from './shared/upload-answers.ts';
export type {
  BrainDocumentImportResult,
  BrainExistingPage,
  BrainUploadActor,
  BrainUploadCaller,
  BrainUploadInput,
  BrainUploadOpResult,
  BrainUploadOps,
  BrainUploadResult,
} from './tools/upload.ts';

export async function loadFederatedTools(): Promise<
  typeof import('./federated/forward.ts') &
    Pick<typeof import('./federated/stdio.ts'), 'serveFederatedStdio'> &
    Pick<typeof import('./federated/relay.ts'), 'projectCallFailed' | 'brainUnreachable'>
> {
  const [
    {
      cancelledBeforeSending,
      cloudOffline,
      forwardToolCall,
      HOST_ENDING_CODE,
      HostEndingRefusal,
      isCloudUnreachable,
      brainFailure,
      serializeToolCall,
      toolError,
      unknownProject,
      unknownBrainError,
      wasNotSent,
    },
    { serveFederatedStdio },
    { projectCallFailed, brainUnreachable },
  ] = await Promise.all([
    import('./federated/forward.ts'),
    import('./federated/stdio.ts'),
    import('./federated/relay.ts'),
  ]);
  return {
    cancelledBeforeSending,
    cloudOffline,
    forwardToolCall,
    HOST_ENDING_CODE,
    HostEndingRefusal,
    isCloudUnreachable,
    brainFailure,
    serializeToolCall,
    toolError,
    unknownProject,
    unknownBrainError,
    wasNotSent,
    serveFederatedStdio,
    projectCallFailed,
    brainUnreachable,
  };
}

export async function loadFederatedMcpFetch(
  version: string,
): Promise<import('./federated/types.ts').FederatedMcpFetch> {
  const { createFederatedMcpFetch } = await import('./federated/http.ts');
  return createFederatedMcpFetch(version);
}

export type {
  GatewayFetch,
  GatewayFetchOptions,
  GatewayRequestScope,
} from './federated/gateway.ts';

import type { BrainApplication } from '../../brain-application.ts';
import type { BrainAccessDecisionRead } from '../../public-api/brain-authorization.ts';

export async function loadGatewayFetch(
  options: import('./federated/gateway.ts').GatewayFetchOptions,
): Promise<import('./federated/gateway.ts').GatewayFetch> {
  const { createGatewayFetch } = await import('./federated/gateway.ts');
  return createGatewayFetch(options);
}

type CheckedActionsV1 =
  | { readonly v1: V1Host; readonly getAuthorization?: never }
  | { readonly v1?: never; readonly getAuthorization: BrainAccessDecisionRead };

export type BrainMcpIdentity = (
  | ({
      readonly actionAccess: BrainPermissionAccess;
      readonly mapActionRefusal: NonNullable<
        import('./server.ts').BrainMcpServeOptions['mapActionRefusal']
      >;
    } & CheckedActionsV1)
  | {
      readonly actionAccess?: never;
      readonly mapActionRefusal?: never;
      readonly v1?: V1Host;
      readonly getAuthorization?: never;
    }
) &
  AgentRunIdentity & {
    readonly execRequestRefusal?: import('./server.ts').BrainMcpServeOptions['execRequestRefusal'];
    readonly project?: BrainNameSource;
    readonly brainUrl?: () => Promise<string | undefined>;
    readonly onTool?: (tool: string) => void;
  };

export type BrainMcpHandler = (request: Request, identity: BrainMcpIdentity) => Promise<Response>;

export interface BrainMcpOptions {
  readonly projectId: string;
  readonly storage: Omit<StorageProviders, 'assetStore'>;
  readonly assetStore: AssetStore;
  readonly assetLinks?: ExecAssetLinks;
  readonly maxDocBytes: number;
  readonly storesFiles?: boolean;
  readonly shellSessions?: ExecCallDeps['commit']['shellSessions'];
  readonly version: string;
  readonly cloudIdentity?: true;
  readonly versionFloor?: string | null;
  readonly firstPartyClientIds?: ReadonlySet<string>;
  readonly accountV1?: () => AccountV1 | undefined;
  readonly comments?: {
    readonly workspaceId: string;
    readonly providers: CommentsApiProviders;
    resolveDocPath(path: string): string | undefined;
  };
  readonly uploads?: {
    readonly profile?: BrainUploadProfile;
    upload(
      actor: BrainUploadActor,
      input: BrainUploadInput,
      actionAccess?: BrainActionAccess,
    ): Promise<BrainUploadResult>;
    readonly attachmentFolderPath: () => Promise<string>;
    ops?(caller: BrainUploadCaller): BrainUploadOps;
  };
  readonly fileReads?: BrainFileReads;
  readonly publicApi?: Pick<BrainRuntime, 'httpApi' | 'servedPublicApi'>;
}

export function brainRuntimeStoreFileOps(application: BrainRuntime['application']): StoreFileOps {
  const renameDocuments = application.renameDocuments;
  return {
    createDocument: application.createDocument,
    createFolder: application.createFolder,
    rename: renameDocuments,
    delete: application.deleteDocuments,
    settleExecCommit: application.settleExecCommit,
    rewriteRenameReferences: application.rewriteRenameReferences,
    tallyRenameReferences: application.tallyRenameReferences,
    ...(application.findSymlink === undefined ? {} : { findSymlink: application.findSymlink }),
    ...(application.admitContentPath === undefined
      ? {}
      : { admitContentPath: application.admitContentPath }),
  };
}

export function brainRuntimeResidentDocuments(
  runtime: Pick<BrainRuntime, 'hocuspocus' | 'unloadResident'>,
): ResidentDocuments {
  const { hocuspocus } = runtime;
  return {
    open: async (name) =>
      hocuspocus.documents.get(name) ??
      (await hocuspocus.loadingDocuments.get(name)?.catch(() => undefined)),
    unload: (name, removal, owner) =>
      owner === undefined
        ? runtime.unloadResident(name, removal)
        : runtime.unloadResident(name, removal, owner),
  };
}

export function brainRuntimeExecDeps(
  runtime: Pick<
    BrainRuntime,
    | 'application'
    | 'hocuspocus'
    | 'unloadResident'
    | 'execQueue'
    | 'linkGraph'
    | 'settleReceivedEdits'
  > &
    Partial<Pick<BrainRuntime, 'admission' | 'remoteShell' | 'writeAdmission' | 'readsAwaitOpen'>>,
  options: Pick<
    BrainMcpOptions,
    'storage' | 'assetStore' | 'assetLinks' | 'maxDocBytes' | 'storesFiles'
  >,
): ExecCallDeps {
  const { application } = runtime;
  const registry = options.storage.docRegistry;
  const deps = brainExecDeps(
    {
      storage: { ...options.storage, assetStore: options.assetStore },
      storeFileOps: brainRuntimeStoreFileOps(application),
      residentDocuments: brainRuntimeResidentDocuments(runtime),
      documentCorpusReadService: application.documentCorpusReadService,
      adviseDocument: brainDocumentAdvisor(registry, application.writeAdvisoryTargets),
      linkCandidateCap: application.linkCandidateCap,
      ...(options.storesFiles === true
        ? { storesFiles: { settleReceivedEdits: runtime.settleReceivedEdits } }
        : {}),
      ...(runtime.linkGraph === undefined ? {} : { linkGraph: runtime.linkGraph }),
    },
    options.maxDocBytes,
  );
  return {
    ...deps,
    commit: {
      ...deps.commit,
      connectionPresence: application.sessionManager,
      agentCreates: application.sessionManager,
      ...(runtime.admission === undefined ? {} : { admission: runtime.admission }),
    },
    queue: runtime.execQueue,
    ...(runtime.writeAdmission === undefined ? {} : { writeAdmission: runtime.writeAdmission }),
    ...(runtime.readsAwaitOpen === undefined ? {} : { readsAwaitOpen: runtime.readsAwaitOpen }),
    ...(runtime.remoteShell === undefined ? {} : { shell: runtime.remoteShell }),
    ...(runtime.remoteShell !== undefined && application.advisesFromStoreAlone
      ? { adviseOnRunner: true }
      : {}),
    ...(options.assetLinks === undefined ? {} : { assetLinks: options.assetLinks }),
  };
}

export type BrainMcpRuntime = Pick<
  BrainRuntime,
  | 'application'
  | 'documentItem'
  | 'hocuspocus'
  | 'unloadResident'
  | 'execQueue'
  | 'linkGraph'
  | 'settleReceivedEdits'
> &
  Partial<Pick<BrainRuntime, 'httpApi' | 'servedPublicApi'>> &
  Partial<
    Pick<
      BrainRuntime,
      | 'agentPresence'
      | 'skillStores'
      | 'admission'
      | 'remoteShell'
      | 'writeAdmission'
      | 'readsAwaitOpen'
    >
  >;

export interface BrainMcpDocumentImports {
  readonly application: BrainApplication;
  readonly document: BrainDocumentByIdReader;
}

export interface BrainMcpServices {
  readonly exec: ExecCallDeps;
  readonly documentImports?: BrainMcpDocumentImports;
  readonly writeAdmission?: WriteAdmission;
  readonly v1?: (identity: BrainMcpIdentity) => V1Host;
  readonly agentPresence?: AgentPresenceWriter;
  readonly skills?: BrainSkillsSource;
}

export function brainRuntimeMcpServices(
  runtime: BrainMcpRuntime,
  options: Pick<
    BrainMcpOptions,
    | 'storage'
    | 'assetStore'
    | 'assetLinks'
    | 'maxDocBytes'
    | 'projectId'
    | 'publicApi'
    | 'shellSessions'
  >,
): BrainMcpServices {
  const { httpApi, servedPublicApi } = options.publicApi ?? runtime;
  const exec = brainRuntimeExecDeps(runtime, options);
  return {
    exec:
      options.shellSessions === undefined
        ? exec
        : { ...exec, commit: { ...exec.commit, shellSessions: options.shellSessions } },
    documentImports: {
      application: runtime.application,
      document: brainDocumentByIdReader(
        runtime.documentItem,
        runtime.application.docRegistry,
        options.projectId,
      ),
    },
    ...(runtime.writeAdmission === undefined ? {} : { writeAdmission: runtime.writeAdmission }),
    ...(httpApi === undefined || servedPublicApi === undefined
      ? {}
      : {
          v1: (identity: BrainMcpIdentity): V1Host => ({
            projectId: options.projectId,
            served: new Set(servedPublicApi.procedures.keys()),
            fetch: async (request, _mcpClient, writer, creator) =>
              httpApi(
                request,
                {
                  outcome: 'resolved',
                  principal: identity.principal,
                  ...(identity.client === undefined ? {} : { client: identity.client }),
                },
                {
                  ...(identity.actionAccess === undefined
                    ? {}
                    : { actionAccess: identity.actionAccess }),
                  ...(identity.getAuthorization === undefined
                    ? {}
                    : { getAuthorization: identity.getAuthorization }),
                  ...(writer === undefined ? {} : { writer }),
                  ...(creator === undefined ? {} : { creator }),
                },
              ),
          }),
        }),
    agentPresence: runtime.agentPresence,
    skills: runtime.application.skills && {
      projectId: options.projectId,
      catalog: runtime.application.skills,
      ...(runtime.skillStores === undefined ? {} : { stores: runtime.skillStores }),
    },
  };
}

export function createBrainMcpHandler(
  runtime: BrainMcpRuntime,
  options: BrainMcpOptions,
): BrainMcpHandler {
  return createBrainMcpServicesHandler(brainRuntimeMcpServices(runtime, options), options);
}

export function createBrainMcpServicesHandler(
  services: BrainMcpServices,
  options: Omit<
    BrainMcpOptions,
    'storage' | 'assetStore' | 'assetLinks' | 'maxDocBytes' | 'projectId'
  > &
    Partial<Pick<BrainMcpOptions, 'storage'>>,
): BrainMcpHandler {
  const exec = services.exec;
  let serve: Promise<import('./server.ts').BrainMcpFetch> | undefined;
  return async (request, identity) => {
    if (request.method !== 'POST') {
      return mcpTransportError(405, 'method-not-allowed', 'Method not allowed.', {
        headers: { Allow: 'POST' },
      });
    }
    let body: unknown;
    try {
      body = await traceOperation('mcp.body.parse', {}, async () =>
        parseMcpJson(await request.arrayBuffer()),
      );
    } catch {
      return mcpTransportError(400, 'parse-error', 'Parse error.');
    }
    const tool = calledToolName(body);
    if (tool !== undefined) identity.onTool?.(tool);
    const outdated = mcpClientOutdated(request, body, options.versionFloor);
    if (outdated) return outdated;
    const headers = Object.fromEntries(request.headers);
    const resolution = resolveActor({
      principalId: identity.principal.id,
      client: identity.client,
      headers,
    });
    if (resolution.kind === 'refused')
      return mcpTransportError(400, 'invalid-request', resolution.detail);
    const { connectionType } = resolution.actor;
    if (
      connectionType !== null &&
      connectionType !== 'cloud_mcp' &&
      !isAgentConnectionType(connectionType)
    )
      return mcpTransportError(
        400,
        'invalid-request',
        `${CONNECTION_TYPE_HEADER} has a value that is not allowed here. Send one of ${AGENT_CONNECTION_TYPES.join(', ')}.`,
      );
    const permissions = identity.actionAccess;
    const brainV1 = identity.v1 ?? services.v1?.(identity);
    const caller = {
      ...brainCaller(
        identity.principal.id,
        headers,
        principalDisplayName(identity.principal),
        identity.client,
        'mcp',
        brainV1?.projectId,
      ),
      writer: resolution.actor,
      ...(permissions === undefined
        ? {}
        : { actionAccess: declaredActionAccess(permissions, ENTRY_ACTIONS.execCommand) }),
    };
    const sharedSignIn =
      caller.derivedConnection === true &&
      identity.client !== undefined &&
      options.firstPartyClientIds?.has(identity.client.id) === true;
    serve ??= traceOperation('mcp.server.load', {}, () =>
      import('./server.ts').then((module) => module.createBrainMcpFetch()),
    );
    const comments = options.comments;
    const uploads = options.uploads;
    const serveMcp = await serve;
    const forwardedIdentity: ForwardedAgentIdentity = {
      ...(headers[SESSION_ID_HEADER] === undefined
        ? {}
        : { connectionId: headers[SESSION_ID_HEADER] }),
      ...(headers[SESSION_NAME_HEADER] === undefined
        ? {}
        : { agentName: headers[SESSION_NAME_HEADER] }),
      ...(connectionType === null ? {} : { connectionType }),
    };
    const v1 =
      brainV1 === undefined ? undefined : withAccountRoutes(brainV1, options.accountV1?.());
    const suppliedWriterId = parseAgentBodyFields({
      agentId: forwardedApiSession(forwardedIdentity, caller, identity.principal, identity.client),
    }).suppliedWriterId;
    return withBrainActionScope(permissions, () =>
      serveMcp(request, body, {
        exec,
        execRequestRefusal: identity.execRequestRefusal,
        caller,
        writerClient: {
          trustsRun: !sharedSignIn,
          ...(identity.client?.displayName === undefined
            ? {}
            : { displayName: identity.client.displayName }),
        },
        project: identity.project,
        ...(identity.brainUrl === undefined ? {} : { brainUrl: identity.brainUrl }),
        version: options.version,
        ...(options.cloudIdentity ? { cloudIdentity: true } : {}),
        mapActionRefusal: identity.mapActionRefusal,
        ...(v1 === undefined
          ? {}
          : {
              v1: {
                projectId: v1.projectId,
                binding: inProcessBinding({
                  host: (call, mcpClient, writer, creator) =>
                    v1.fetch(call, mcpClient, writer, creator),
                  served: v1.served,
                  identity: forwardedIdentity,
                  creator: { writerId: suppliedWriterId },
                }),
                ...(options.fileReads === undefined ? {} : { fileReads: options.fileReads }),
              },
            }),
        agentPresence: services.agentPresence,
        skills: services.skills,
        comments: comments && {
          providers: comments.providers,
          resolveDocPath: comments.resolveDocPath,
          context: {
            workspaceId: comments.workspaceId,
            ...(permissions === undefined
              ? {}
              : { actionAccess: declaredActionAccess(permissions, ENTRY_ACTIONS.comments) }),
            actor: { kind: 'principal', id: identity.principal.id },
          },
        },
        uploads:
          uploads &&
          uploadToolsFor(
            uploads,
            identity,
            services.documentImports,
            headers,
            services.writeAdmission,
            suppliedWriterId,
          ),
        suppliedWriterId,
      }),
    );
  };
}

async function uploadAuthorized(
  identity: BrainMcpIdentity,
  lease: BrainActionAccess | undefined,
): Promise<() => boolean> {
  const authority = await lease?.require();
  if (!authority) return () => true;
  return () => {
    try {
      authority.assertCurrent();
      return true;
    } catch (error) {
      const refusal = identity.mapActionRefusal?.(error);
      if (refusal && !refusal.retryable) return false;
      throw error;
    }
  };
}

const log = getLogger('mcp:brain-upload');

const IMPORTED_PAGE_GONE =
  'The page was saved, but it has since been moved to the trash or deleted. Someone may have removed it on purpose: restore it or upload it again only if the user asks.';

async function importedDocument(
  imported: Awaited<ReturnType<typeof importUploadedDocument>>,
  document: BrainDocumentByIdReader,
  size: number,
): Promise<BrainImportedDocument> {
  if (imported.kind !== 'page') return imported;
  let item: Awaited<ReturnType<BrainDocumentByIdReader>>;
  try {
    item = await document(imported.id);
  } catch (cause) {
    log.error(
      { err: cause, event: 'upload', endpoint: 'mcp:upload', destPath: imported.path },
      '[upload] the imported page could not be read back',
    );
    return {
      kind: 'refused',
      type: 'urn:openknowledge:error:asset-not-ready',
      message: `The page was saved at \`${imported.path}\`, but it could not be read back to describe it here. Do not upload it again unless the user asks.`,
    };
  }
  if (item === undefined)
    return {
      kind: 'refused',
      type: 'urn:openknowledge:error:asset-not-found',
      message: IMPORTED_PAGE_GONE,
    };
  return {
    kind: 'page',
    document: { ...item, size },
    deduped: imported.deduped,
  };
}

function uploadToolsFor(
  uploads: NonNullable<BrainMcpOptions['uploads']>,
  identity: BrainMcpIdentity,
  documentImports: BrainMcpDocumentImports | undefined,
  headers: Readonly<Record<string, string>>,
  writeAdmission: WriteAdmission | undefined,
  suppliedWriterId: RawWriterId | undefined,
): BrainUploadTools {
  const permissions = identity.actionAccess;
  const uploadAccess =
    permissions === undefined ? undefined : declaredActionAccess(permissions, ENTRY_ACTIONS.upload);
  const importAccess =
    permissions === undefined
      ? undefined
      : declaredActionAccess(permissions, ENTRY_ACTIONS.importDocument);
  const actor = async (attribution: BrainUploadAttribution): Promise<BrainUploadActor> => ({
    authorized: await uploadAuthorized(identity, uploadAccess),
    principalId: identity.principal.id,
    ...(identity.client === undefined ? {} : { clientId: identity.client.id }),
    attribution,
  });
  const ops = uploads.ops;
  const upload = async (
    attribution: BrainUploadAttribution,
    input: BrainUploadInput,
  ): Promise<BrainUploadResult> => uploads.upload(await actor(attribution), input, uploadAccess);
  return {
    ...(uploads.profile === undefined ? {} : { profile: uploads.profile }),
    ...(uploadAccess === undefined ? {} : { actionAccess: uploadAccess }),
    upload,
    importDocument: async (attribution, { name, bytes, summary, ...placement }) => {
      if (!documentImports)
        return { kind: 'problem', problem: unavailable('Document import').problem };
      const { application, document } = documentImports;
      const normalized = normalizeSummary(summary);
      const folder = await resolveUploadPlacement(placement, uploads.attachmentFolderPath);
      if (folder === undefined)
        return {
          kind: 'problem',
          problem: operationProblem(400, 'invalid-request', 'That folder cannot hold a file.')
            .problem,
        };
      const anchor = uploadAnchorDocument(placement);
      const imported = async (): Promise<BrainImportedDocument> => {
        await importAccess?.require();
        if (anchor !== undefined && !documentAt(application.docRegistry)(anchor))
          return {
            kind: 'problem' as const,
            problem: operationProblem(
              404,
              'document-not-found',
              uploadParentNotFoundMessage(anchor),
            ).problem,
          };
        return importedDocument(
          await importUploadedDocument(
            {
              application,
              attribution: {
                ...attribution,
                summary: normalized.kind === 'value' ? normalized.value : undefined,
                onBehalfOf: identity.principal.id,
              },
              ...(importAccess === undefined ? {} : { actionAccess: importAccess }),
            },
            {
              path: folder === '' ? name : `${folder}/${name}`,
              bytes,
              ...(suppliedWriterId === undefined ? {} : { suppliedWriterId }),
            },
            (_actor, input) => upload(attribution, input),
          ),
          document,
          bytes.byteLength,
        );
      };
      if (writeAdmission === undefined) return imported();
      try {
        return await writeAdmission.admit(imported, {});
      } catch (error) {
        if (error instanceof BrainOpenRefusal) return brainOpenUploadRefusal(error);
        throw error;
      }
    },
    ...(ops === undefined
      ? {}
      : {
          ops: () => ops({ actionAccess: uploadAccess, headers }),
        }),
  };
}

export interface BrainMcpAdmission {
  readonly principalResolver: PrincipalResolver;
  readonly origin?: string;
  readonly isOriginAllowed?: (origin: string, host: string | undefined) => boolean;
  readonly originRefusalDetail?: (origin: string) => string;
  readonly project?: BrainNameSource;
  readonly responseHeaders?: Readonly<Record<string, string>>;
}

export function createAuthenticatedBrainMcpHandler(
  runtime: BrainMcpRuntime,
  options: BrainMcpOptions & BrainMcpAdmission,
): (request: Request) => Promise<Response> {
  return admitBrainMcp(createBrainMcpHandler(runtime, options), options);
}

export function createAuthenticatedBrainMcpServicesHandler(
  services: BrainMcpServices,
  options: Parameters<typeof createBrainMcpServicesHandler>[1] & BrainMcpAdmission,
): (request: Request) => Promise<Response> {
  return admitBrainMcp(createBrainMcpServicesHandler(services, options), options);
}

const capMcpRequestBody: MiddlewareHandler = async (context, next) => {
  const request = context.req.raw;
  if (request.body === null) return next();
  const body = await readCappedMcpBody(request);
  if (body === null) return mcpRequestTooLarge();
  context.req.raw = new Request(request.url, {
    method: request.method,
    headers: request.headers,
    body,
    signal: request.signal,
  });
  return next();
};

type BrainMcpBoundaryOptions = Pick<
  BrainMcpAdmission,
  'origin' | 'isOriginAllowed' | 'originRefusalDetail' | 'responseHeaders'
>;

function brainMcpBoundaryApp(options: BrainMcpBoundaryOptions): Hono {
  const app = new Hono();
  const headers = options.responseHeaders;
  if (headers)
    app.use('*', async (context, next) => {
      await next();
      for (const [name, value] of Object.entries(headers)) context.res.headers.set(name, value);
    });
  app.use(
    '*',
    brainHttpBoundary({
      routeLabel: () => '/mcp',
      problemHandler: 'mcp',
      origin: options.origin,
      isOriginAllowed: options.isOriginAllowed,
      originRefusalDetail: options.originRefusalDetail,
    }),
  );
  return app;
}

export async function answerBrainMcpPreflight(
  request: Request,
  options: BrainMcpBoundaryOptions,
): Promise<Response> {
  return brainMcpBoundaryApp(options).fetch(request);
}

function admitBrainMcp(
  handle: BrainMcpHandler,
  options: BrainMcpAdmission,
): (request: Request) => Promise<Response> {
  const app = brainMcpBoundaryApp(options);
  app.use('*', capMcpRequestBody);
  app.all('*', async (context) => {
    const request = context.req.raw;
    const resolution = await options.principalResolver.resolve({
      transport: 'http',
      headers: Object.fromEntries(request.headers),
    });
    if (resolution.outcome === 'unavailable') return mcpIdentityUnavailable(503);
    if (resolution.outcome !== 'resolved')
      return mcpTransportError(401, 'identity-refused', 'Credential required.');
    return handle(request, {
      principal: resolution.principal,
      client: resolution.client,
      ...(options.project ? { project: options.project } : {}),
    });
  });
  return async (request) => app.fetch(request);
}
