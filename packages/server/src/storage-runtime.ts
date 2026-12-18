// STOP: this barrel is the Cloudflare Worker's import surface. A re-export whose module graph reaches `node:fs`, `child_process` or `worker_threads` breaks the Worker bundle, and its build guard fails on it.

export { AsyncMutex } from './async-mutex.ts';
export {
  assertBrainMutationAuthority,
  type BrainActionAccess,
  type BrainActionAuthority,
  type BrainPermissionAccess,
  type DocumentActionAccess,
  type DocumentActionAuthority,
  type DocumentRequestAccess,
  MissingBrainActionAuthorityError,
} from './brain-action-authority.ts';
export {
  isLinkIndexExcludedDoc,
  isReservedForUserTree,
  isSystemDoc,
} from './cc1-broadcast.ts';
export { acquireDocumentMutation, withDocumentMutation } from './document-mutation.ts';
export { EMPTY_FRAGMENT_SEED_ORIGIN } from './empty-fragment-seed-origin.ts';
export { encodeEpochCarrier, epochCarrierClientId } from './epoch-carrier.ts';
export type { FileIndexEntry } from './file-watcher.ts';
export {
  type FolderSyncTerminalOutcome,
  type FolderSyncTerminalSummary,
  folderSyncResourceKey,
  folderSyncSummaryDigest,
} from './folder-sync/digest.ts';
export {
  folderSyncActor,
  personActor,
  resolveActor,
  SYSTEM_ACTOR,
} from './identity/resolve-actor.ts';
export {
  LinkIndexBuildingError,
  LinkIndexUnavailableError,
  LinkListChangedError,
} from './link-graph-errors.ts';
export {
  type BacklinkEntry,
  type ForwardLinkEntry,
  type HubEntry,
  type HubPosition,
  orphanPaths,
  parseSkillBundleDocAnyScope,
  skillBundleNeighbors,
  withBundlePartners,
} from './link-graph-index.ts';
export { LINK_INDEX_VERSION, linkIndexKeys } from './link-index.ts';
export {
  compareNameBytes,
  keysetRows,
  type NamePage,
  type NameRows,
} from './link-list-keyset.ts';
export {
  type DependencyKey,
  extractRawLinks,
  fileDependencyKeys,
  type LinkEdge,
  type LinkTargetCatalog,
  pageCatalogKeys,
  pageDependencyKeys,
  type RawLink,
  resolveRawLinks,
} from './link-resolution.ts';
export * from './metrics.ts';
export { gitFenceSession, isOwnEntrySession } from './own-entry-sessions.ts';
export {
  extractDeclaredPageTitle,
  extractPageIcon,
  extractPageTitle,
  parseFrontmatterMetadata,
} from './page-identity.ts';
export {
  createDocumentEditIdempotency,
  type DocumentEditIdempotency,
} from './public-api/document-edits.ts';
export {
  createKeyedChangeLedger,
  createKeyedChanges,
  type KeyedChangeLedger,
  type KeyedChangeRecord,
} from './public-api/keyed-changes.ts';
export { RecentlyRemovedDocs, type RemovalEntry } from './recently-removed-docs.ts';
export { restoreSession } from './restore-session.ts';
export {
  DuplicateNameExhaustedError,
  nextAvailableDuplicateAssetPath,
} from './services/duplicate-name.ts';
export { flashAgentWrite } from './storage/agent-write-flash.ts';
export * from './storage/asset-naming-policy.ts';
export * from './storage/brain-capacity.ts';
export {
  appliedUpdateStateGrowthBound,
  MAX_DOCUMENT_STATE_BYTES,
} from './storage/document-size.ts';
export { firstEditViewContext, isFirstEditView } from './storage/first-edit-pages.ts';
export * from './storage/folder-sync-store.ts';
export * from './storage/live-agent-client-id.ts';
export { NotImplementedError, notImplemented } from './storage/not-implemented-error.ts';
export * from './storage/providers.ts';
export * from './storage-core.ts';
export type {
  DeadLinkChunk,
  FactedAnswer,
  FolderFact,
  GraphChunk,
  GraphCursor,
  GraphEdge,
  GraphExternal,
  GraphPage,
  LinkedAnswer,
  LinkTablesReader,
  NeighborChunk,
  OrphanCountChunk,
  PageFact,
  StoredDeadLink,
  StoredExternalEdge,
  StoredGraphEdge,
  StoredGraphExternal,
  StoredLinkReads,
  StoredLinkSource,
  SynchronousRead,
  UnindexedDocuments,
} from './stored-link-graph.ts';
export { extractAuthoredTags, type TagDocMatch, type TagSummaryEntry } from './tag-catalog.ts';
export * from './telemetry-api.ts';
export { recordHistoryRead } from './timeline-telemetry.ts';
export {
  decodedUpdateIsRepresented,
  hasUnresolvedUpdates,
  sameDocumentState,
  updateIsRepresented,
} from './update-representation.ts';
export { GRAPH_BATCH_BYTES, GRAPH_BATCH_ROWS } from './whole-graph.ts';

export { isYjsUpdateIntegrated } from './yjs-update-integrated.ts';
