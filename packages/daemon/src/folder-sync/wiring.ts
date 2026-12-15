import type { FetchLike } from '@inkeep/openknowledge-core/cloud-auth';
import type { AssetHttp } from '../asset-http.ts';
import type { DaemonUploadChannel } from '../asset-model.ts';
import type { BindingSafetyGate } from '../binding-safety/binding-safety-gate.ts';
import type { CustodyStore, DocKey } from '../custody-store.ts';
import type { DeleteServerClient } from '../delete-sync.ts';
import { DocumentAdmissionRefused } from '../failure-classes.ts';
import type { DaemonLogger } from '../logger.ts';
import type { RenameServerClient } from '../rename-sync.ts';
import type { LocalPresence } from '../review-snapshot.ts';
import type { DaemonTransport } from '../transport.ts';
import type { FolderSyncApi } from './api.ts';
import { FolderSyncBatchRunner } from './approved-runner.ts';
import { FolderSyncAssets } from './asset-operations.ts';
import { FolderSyncDocuments } from './document-operations.ts';
import type { HeldConflicts } from './held-conflicts.ts';
import type { FolderSyncIdentitySlot } from './identity.ts';
import { FolderSyncLinks } from './link-operations.ts';
import { CustodyLocalPhases, type LocalPhaseHost } from './local-phases.ts';
import { recordReplacedBatch } from './replacement.ts';
import { FolderSyncReviewCloud } from './review-cloud.ts';
import { FolderSyncSession, type FolderSyncStatus } from './session.ts';

export interface FolderSyncProtocolConfig {
  readonly identity: FolderSyncIdentitySlot;
  readonly retryDelaysMs?: readonly number[];
  readonly startupBudgetMs?: number;
  readonly api?: FolderSyncApi;
}

export interface FolderSyncWiringInput {
  readonly config: FolderSyncProtocolConfig;
  readonly channel: DaemonUploadChannel;
  readonly serverUrl: string;
  readonly transport: DaemonTransport | undefined;
  readonly custody: CustodyStore;
  readonly workspaceId: string;
  readonly boundFolder: string;
  readonly assertAdmitted: (relPath: string) => void;
  readonly gate: BindingSafetyGate;
  readonly logger: DaemonLogger;
  readonly onStatus: () => void;
  readonly onIdentityRefused: () => void;
  readonly onNegotiated: () => void;
  readonly nextSeq: (key: DocKey) => number;
  readonly noteAssetCloudChange: LocalPhaseHost['noteAssetCloudChange'];
  readonly settleRecoveredAsset: LocalPhaseHost['settleRecoveredAsset'];
  readonly dropBinding: (docId: string) => void;
  readonly clearStuck: (docId: string) => void;
  readonly relocateStuck: LocalPhaseHost['relocateStuck'];
  readonly completePageCreate: LocalPhaseHost['completePageCreate'];
  readonly documentKey: LocalPhaseHost['documentKey'];
  readonly settleCreatedPage: LocalPhaseHost['settleCreatedPage'];
  readonly settleDiskLink: LocalPhaseHost['settleDiskLink'];
  readonly principal?: () => string | null;
  readonly localPresence: (relPath: string) => Promise<LocalPresence | null>;
  readonly documentIdentity: (relPath: string) => string | null;
  readonly conflicts: () => HeldConflicts | null;
  readonly onApprovedRecovered?: (reviewId: string) => void;
}

export interface FolderSyncWiring {
  readonly session: FolderSyncSession;
  readonly documents: FolderSyncDocuments;
  readonly assets: FolderSyncAssets;
  readonly links: FolderSyncLinks;
  readonly runner: FolderSyncBatchRunner;
  readonly reviewCloud: FolderSyncReviewCloud;
  status(): FolderSyncStatus;
  deleteClient(base: DeleteServerClient): DeleteServerClient;
  renameClient(base: RenameServerClient): RenameServerClient;
  assetHttp(base: AssetHttp): AssetHttp;
}

function admitsPath(assertAdmitted: (relPath: string) => void, relPath: string): boolean {
  try {
    assertAdmitted(relPath);
    return true;
  } catch (error) {
    if (error instanceof DocumentAdmissionRefused) return false;
    throw error;
  }
}

export function createFolderSyncWiring(input: FolderSyncWiringInput): FolderSyncWiring {
  const fetch: FetchLike = input.transport?.fetch ?? ((url, init) => globalThis.fetch(url, init));
  const session = new FolderSyncSession({
    assertAdmitted: input.assertAdmitted,
    serverUrl: input.serverUrl,
    ...(input.transport === undefined ? {} : { transport: input.transport }),
    identity: input.config.identity,
    journal: input.custody.folderSyncJournalFor(input.workspaceId),
    gate: input.gate,
    logger: input.logger,
    ...(input.config.api === undefined ? {} : { api: input.config.api }),
    ...(input.config.retryDelaysMs === undefined
      ? {}
      : { retryDelaysMs: input.config.retryDelaysMs }),
    ...(input.config.startupBudgetMs === undefined
      ? {}
      : { startupBudgetMs: input.config.startupBudgetMs }),
    onStatus: input.onStatus,
    onIdentityRefused: input.onIdentityRefused,
    onNegotiated: input.onNegotiated,
    replacedBatches: {
      record: (replaces, sealed) => recordReplacedBatch(replaces, sealed, input.logger),
    },
    ...(input.onApprovedRecovered === undefined
      ? {}
      : { onApprovedRecovered: input.onApprovedRecovered }),
  });
  const documents = new FolderSyncDocuments(session, input.logger);
  const assets = new FolderSyncAssets({
    session,
    assertAdmitted: input.assertAdmitted,
    serverUrl: input.serverUrl,
    fetch,
    logger: input.logger,
    channel: input.channel,
    ...(input.principal === undefined ? {} : { principal: input.principal }),
  });
  const local = new CustodyLocalPhases({
    custody: input.custody,
    workspaceId: input.workspaceId,
    boundFolder: input.boundFolder,
    assertAdmitted: input.assertAdmitted,
    logger: input.logger,
    nextSeq: input.nextSeq,
    noteAssetCloudChange: input.noteAssetCloudChange,
    settleRecoveredAsset: input.settleRecoveredAsset,
    dropBinding: input.dropBinding,
    clearStuck: input.clearStuck,
    relocateStuck: input.relocateStuck,
    completePageCreate: input.completePageCreate,
    documentKey: input.documentKey,
    settleCreatedPage: input.settleCreatedPage,
    settleDiskLink: input.settleDiskLink,
  });
  const runner = new FolderSyncBatchRunner({
    session,
    boundFolder: input.boundFolder,
    assertAdmitted: input.assertAdmitted,
    serverUrl: input.serverUrl,
    fetch,
    logger: input.logger,
    channel: input.channel,
    local,
    conflicts: input.conflicts,
  });
  const reviewCloud = new FolderSyncReviewCloud(session, {
    documentBase: (relPath) => local.documentBase(relPath),
    assetBase: (relPath) => local.assetBase(relPath),
    presence: input.localPresence,
    documentIdentity: input.documentIdentity,
    admits: (relPath) => admitsPath(input.assertAdmitted, relPath),
  });
  return {
    session,
    documents,
    assets,
    links: new FolderSyncLinks(session),
    runner,
    reviewCloud,
    status: () => session.status(),
    deleteClient: (base) => ({
      ...base,
      deletePath: async () => {
        throw new Error(
          'path-only cloud deletion is not used once folder sync operations are negotiated',
        );
      },
      conditionalDelete: (relPath, accept, permit, target, onRefused) =>
        documents.delete(relPath, accept, permit, target, onRefused),
    }),
    renameClient: (base) => ({
      ...base,
      conditionalRename: (fromPath, toPath, permit) => documents.rename(fromPath, toPath, permit),
    }),
    assetHttp: (base) => assets.decorate(base),
  };
}
