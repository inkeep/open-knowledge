import type { BrainServer, ServedBrainServerStatus } from '@inkeep/openknowledge-core/public-api';
import type { BrainApplication } from '../brain-application.ts';
import type { ImportedFileUpload, ImportedRequestAnswer } from '../brain-pages/index.ts';
import type { BrainLocalTrash } from '../brain-trash.ts';
import { createCatalogTrashOperations } from '../catalog-trash.ts';
import type { DocumentItemReader } from '../document-listing.ts';
import type { FileItemOptions, ReadListingRevision } from '../file-listing.ts';
import type { FolderSyncAdmission } from '../folder-sync/admission.ts';
import type { FolderSyncExecution } from '../folder-sync/execution.ts';
import type { FolderSyncFinalizeVerification } from '../folder-sync/finalize-verification.ts';
import type { FolderSyncService } from '../folder-sync/service.ts';
import type { LinkGraphReads } from '../link-graph-reads.ts';
import type { LocalUploads } from '../local-uploads.ts';
import type { AgentPresenceWriter } from '../mcp/brain/shared/presence.ts';
import type { WebsiteSkillTransport } from '../skills-marketplace/acquire.ts';
import type { StudioSkillProvenanceHost } from '../skills-served/studio-provenance.ts';
import type { LocalSkillHost, StudioSkillStoreFor } from '../skills-served/studio-store.ts';
import type { BrainCapacityReader } from '../storage/brain-capacity.ts';
import type { BrainSpaceReader } from '../storage/brain-space-reader.ts';
import type { FolderSyncStore } from '../storage/folder-sync-store.ts';
import type { CatalogTrash, NamespaceRepository } from '../storage/providers.ts';
import { createBrainAssetLinksPublicApi } from './asset-links.ts';
import {
  type BrainBootstrapReader,
  brainBootstrapOf,
  createBrainBootstrapPublicApi,
} from './bootstrap.ts';
import { createBrainServerPublicApi } from './brain-server.ts';
import {
  type BrainSettingsFamilyContext,
  type BrainSettingsHost,
  createBrainSettingsPublicApi,
} from './brain-settings.ts';
import { type BrainCommentsPublicApiOptions, createBrainCommentsPublicApi } from './comments.ts';
import { createDocumentAccessPublicApi } from './document-access.ts';
import type { DocumentEditIdempotency } from './document-edits.ts';
import {
  type BrainDocumentsPublicApiOptions,
  createBrainDocumentsPublicApi,
  type SlideSourceReader,
} from './documents.ts';
import type { BrainFamilyOptions } from './family.ts';
import { createBrainFileActionsPublicApi } from './file-actions.ts';
import { createBrainFolderSyncPublicApi } from './folder-sync.ts';
import { type BrainPublicApiFamilies, composePublicApiOperations } from './host.ts';
import type { KeyedChanges } from './keyed-changes.ts';
import { createBrainLinkGraphPublicApi } from './link-graph.ts';
import { createLocalBrainPublicApi, type LocalBrainIdentity } from './local-brain.ts';
import { createLocalFolderSyncCapabilitiesPublicApi } from './local-folder-sync-capabilities.ts';
import { createLocalUploadsPublicApi } from './local-uploads.ts';
import { createBrainNamespacePublicApi } from './namespace.ts';
import { createBrainSearchPublicApi } from './search.ts';
import { createBrainSkillsPublicApi } from './skills.ts';
import { createBrainTrashPublicApi } from './trash.ts';
import { createBrainUsagePublicApi } from './usage.ts';

export interface BrainFamiliesSource {
  readonly application: BrainApplication;
  readonly server: BrainServer;
  readonly singleFile?: boolean;
  readonly serverStatus: () => Promise<ServedBrainServerStatus>;
  readonly namespace?: NamespaceRepository;
  readonly capacity?: BrainCapacityReader;
  readonly spaceReader?: BrainSpaceReader;
  readonly fileItems?: FileItemOptions;
  readonly listingRevision?: ReadListingRevision;
  readonly documentItem?: DocumentItemReader;
  readonly skillStores?: StudioSkillStoreFor;
  readonly localSkills?: LocalSkillHost;
  readonly skillProvenance?: StudioSkillProvenanceHost;
  readonly settings?: BrainSettingsHost<BrainSettingsFamilyContext>;
  readonly links?: LinkGraphReads;
  readonly orphanHints?: BrainDocumentsPublicApiOptions['orphanHints'];
  readonly localTrash?: BrainLocalTrash;
  readonly catalogTrash?: CatalogTrash;
  readonly folderSyncAdmission?: FolderSyncAdmission;
  readonly folderSync?: {
    readonly store: FolderSyncStore;
    readonly execution: FolderSyncExecution;
    readonly service?: FolderSyncService;
    readonly verification?: FolderSyncFinalizeVerification;
  };
  readonly fetch?: typeof fetch;
  readonly websiteTransport: WebsiteSkillTransport;
  readonly uploadFile?: ImportedFileUpload;
  readonly answerUploadRequest?: ImportedRequestAnswer;
  readonly agentPresence?: AgentPresenceWriter;
  readonly keyedChanges?: KeyedChanges;
  readonly documentEditIdempotency?: DocumentEditIdempotency;
}

export interface BrainFamiliesHost {
  readonly bootstrap?: BrainBootstrapReader;
  readonly comments?: Pick<BrainCommentsPublicApiOptions, 'providers'>;
  readonly localBrain?: LocalBrainIdentity;
  readonly uploads?: LocalUploads;
  readonly slideSource?: SlideSourceReader;
}

export function createBrainPublicApiFamilies(
  source: BrainFamiliesSource,
  hostFamily: BrainFamilyOptions,
  host: BrainFamiliesHost = {},
): BrainPublicApiFamilies {
  const { application } = source;
  const family =
    source.capacity === undefined ? hostFamily : { ...hostFamily, capacity: source.capacity };
  const skills = createBrainSkillsPublicApi({
    ...family,
    websiteTransport: source.websiteTransport,
    catalog: application.skills,
    ...(source.skillStores === undefined ? {} : { stores: source.skillStores }),
    ...(source.skillProvenance === undefined ? {} : { skillProvenance: source.skillProvenance }),
    ...(source.fetch === undefined ? {} : { fetch: source.fetch }),
    ...(source.localSkills === undefined ? {} : { localSkills: source.localSkills }),
    ...(source.catalogTrash === undefined ? {} : { catalogTrash: source.catalogTrash }),
    ...(source.namespace === undefined ? {} : { namespace: source.namespace }),
  });
  const folderSyncPaths =
    source.folderSyncAdmission === undefined ? {} : { folderSync: source.folderSyncAdmission };
  const linkGraph =
    source.links === undefined
      ? undefined
      : createBrainLinkGraphPublicApi({
          ...family,
          links: source.links,
          registry: application.docRegistry,
        });
  const files =
    source.namespace === undefined || source.fileItems === undefined
      ? {}
      : {
          files: {
            namespace: source.namespace,
            items: source.fileItems,
            ...(source.listingRevision === undefined ? {} : { revision: source.listingRevision }),
          },
        };
  const documents = createBrainDocumentsPublicApi({
    ...family,
    ...files,
    application,
    documents: application.documentReadService,
    registry: application.docRegistry,
    ...(source.documentItem === undefined ? {} : { documentItem: source.documentItem }),
    ...(source.agentPresence === undefined ? {} : { agentPresence: source.agentPresence }),
    ...(source.keyedChanges === undefined ? {} : { keyedChanges: source.keyedChanges }),
    ...(source.documentEditIdempotency === undefined
      ? {}
      : { documentEditIdempotency: source.documentEditIdempotency }),
    ...(source.orphanHints === undefined ? {} : { orphanHints: source.orphanHints }),
    history: application.historyStore,
    ...(host.slideSource === undefined ? {} : { slideSource: host.slideSource }),
    ...(source.uploadFile === undefined ? {} : { uploadFile: source.uploadFile }),
    ...(source.answerUploadRequest === undefined
      ? {}
      : { answerUploadRequest: source.answerUploadRequest }),
    ...folderSyncPaths,
  });
  const namespace = createBrainNamespacePublicApi({
    ...family,
    ...files,
  });
  const fileActions = createBrainFileActionsPublicApi({
    ...family,
    application,
    ...(source.namespace === undefined || source.fileItems === undefined
      ? {}
      : { files: { namespace: source.namespace, items: source.fileItems } }),
    ...(source.documentItem === undefined ? {} : { documentItem: source.documentItem }),
    ...(source.localTrash === undefined ? {} : { localTrash: source.localTrash }),
    ...(source.catalogTrash === undefined ? {} : { catalogTrash: source.catalogTrash }),
    ...(source.keyedChanges === undefined ? {} : { keyedChanges: source.keyedChanges }),
    ...folderSyncPaths,
  });
  const namespaceAndActions = composePublicApiOperations(namespace, fileActions);
  const localUploads = localUploadsOperations(source, host.uploads, family);
  return {
    files: composePublicApiOperations(namespaceAndActions, documents),
    folders: namespaceAndActions,
    symlinks: namespaceAndActions,
    assets: composePublicApiOperations(fileActions, localUploads),
    documents: composePublicApiOperations(
      documents,
      createDocumentAccessPublicApi({
        ...family,
        documents: application.documentReadService,
        registry: application.docRegistry,
      }),
      fileActions,
    ),
    assetLinks: createBrainAssetLinksPublicApi({
      ...family,
      application,
      ...(source.folderSyncAdmission === undefined
        ? {}
        : { folderSync: source.folderSyncAdmission }),
    }),
    search: createBrainSearchPublicApi({
      ...family,
      search: application.searchService,
    }),
    ...(source.settings === undefined
      ? {}
      : { settings: createBrainSettingsPublicApi({ ...family, settings: source.settings }) }),
    ...(source.capacity === undefined || source.spaceReader === undefined
      ? {}
      : {
          usage: createBrainUsagePublicApi({
            ...family,
            capacity: source.capacity,
            spaceReader: source.spaceReader,
          }),
        }),
    bootstrap: createBrainBootstrapPublicApi({
      ...family,
      bootstrap:
        host.bootstrap ??
        brainBootstrapOf({
          brainId: family.projectId,
          server: source.server,
          singleFile: source.singleFile ?? false,
        }),
    }),
    server: createBrainServerPublicApi({
      ...family,
      server: source.server,
      serverStatus: source.serverStatus,
    }),
    ...(linkGraph === undefined ? {} : { links: linkGraph, tags: linkGraph }),
    ...trashFamily(source, family, folderSyncPaths),
    ...(host.comments === undefined
      ? {}
      : {
          comments: createBrainCommentsPublicApi({
            ...family,
            ...host.comments,
            registry: application.docRegistry,
            documents: application.documentReadService,
          }),
        }),
    folderSync:
      source.folderSync === undefined
        ? createLocalFolderSyncCapabilitiesPublicApi(family)
        : createBrainFolderSyncPublicApi({
            ...family,
            ...source.folderSync,
            ...(source.folderSyncAdmission === undefined
              ? {}
              : { admission: source.folderSyncAdmission }),
          }),
    ...(host.localBrain === undefined
      ? {}
      : { brain: createLocalBrainPublicApi({ ...family, brain: host.localBrain }) }),
    ...(localUploads === undefined ? {} : { uploads: localUploads }),
    ...skills,
  };
}

function localUploadsOperations(
  source: BrainFamiliesSource,
  uploads: LocalUploads | undefined,
  family: BrainFamilyOptions,
): ReturnType<typeof createLocalUploadsPublicApi> | undefined {
  if (
    uploads === undefined ||
    source.namespace === undefined ||
    source.fileItems === undefined ||
    source.documentItem === undefined
  )
    return undefined;
  return createLocalUploadsPublicApi({
    ...family,
    uploads,
    namespace: source.namespace,
    items: source.fileItems,
    registry: source.application.docRegistry,
    documentItem: source.documentItem,
  });
}

function trashFamily(
  source: BrainFamiliesSource,
  family: BrainFamilyOptions,
  folderSyncPaths: { readonly folderSync?: FolderSyncAdmission },
): Pick<BrainPublicApiFamilies, 'trash'> {
  const operations =
    source.catalogTrash === undefined
      ? undefined
      : createCatalogTrashOperations(source.application, source.catalogTrash);
  return operations === undefined
    ? {}
    : { trash: createBrainTrashPublicApi({ ...family, operations, ...folderSyncPaths }) };
}
