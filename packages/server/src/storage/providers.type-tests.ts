import { type DocumentPath, storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { FileIndexEntry } from '../file-watcher.ts';
import { type DocId, parseDocId } from './doc-id.ts';
import type {
  AssetStore,
  ChangeSignal,
  CheckpointHistoryStore,
  CollaborationPersistence,
  DocDeleteEntry,
  DocDeleteRefusal,
  DocDeleteRequest,
  DocDeleteResult,
  DocFolderCreateRefusal,
  DocFolderCreateRequest,
  DocFolderCreateResult,
  DocMutationAttribution,
  DocMutationScope,
  DocRegistry,
  DocRenameMapping,
  DocRenameRefusal,
  DocRenameRequest,
  DocRenameResult,
  FolderAssetNode,
  HistoryCapability,
  HistoryListing,
  HistoryStore,
  Lease,
  ResolvePathResult,
  StorageProviders,
  StoredHeadEntry,
  StoredHeadResult,
  VersionContentRequest,
  VersionContentResult,
  WorkspaceUpdateActorMetadata,
} from './providers.ts';

const id: DocId = parseDocId('notes/index');
const indexPath = storedDocumentPath('notes/index.md');
const renamedPath = storedDocumentPath('notes/renamed.md');

const _registry: DocRegistry = {
  capabilities: { symlinkInodeAliasing: true },
  resolvePath: () => ({ ok: true, id, path: indexPath }),
  pathForId: () => undefined,
  idForPath: () => undefined,
  list: () => [],
  enumerate: () => Promise.resolve([]),
  admittedNames: () => Promise.resolve([]),
  folderGraph: () => [],
  recordedTimes: () => ({
    folders: new Map(),
    documents: new Map(),
    files: new Map(),
    links: new Map(),
  }),
};
void _registry;

const _persistence: CollaborationPersistence = {
  extension: {},
  seedStrategy: 'file-is-truth',
  readStoredHead: () => Promise.resolve({ ok: false, reason: 'not-found' }),
  readStoredHeads: () => Promise.resolve([]),
};
void _persistence;

const _reconcilingPersistence: CollaborationPersistence = {
  extension: {},
  seedStrategy: 'store-binary-is-identity',
  readStoredHead: () => Promise.resolve({ ok: false, reason: 'not-found' }),
  readStoredHeads: () => Promise.resolve([]),
  reconcileStoredHeads: (_signal: AbortSignal) => Promise.resolve(),
};
void _reconcilingPersistence;

const _emptyListing: HistoryListing = { entries: [], total: 0, hasMore: false };
const _notFound: VersionContentResult = { ok: false, reason: 'not-found' };
const _archiveUnreachable: VersionContentResult = {
  ok: false,
  reason: 'unavailable',
  cause: 'archive-unreachable',
};
void _archiveUnreachable;
const _gapUnreadable: VersionContentResult = {
  ok: false,
  reason: 'version-unreadable',
  cause: 'gap',
};
void _gapUnreadable;
// @ts-expect-error -- a permanent refusal names why the version cannot be read.
const _unreadableWithoutCause: VersionContentResult = { ok: false, reason: 'version-unreadable' };
void _unreadableWithoutCause;
const _unavailableWithUnreadableCause: VersionContentResult = {
  ok: false,
  reason: 'unavailable',
  // @ts-expect-error -- an outage is retryable, so it never carries a permanent cause.
  cause: 'gap',
};
void _unavailableWithUnreadableCause;

const _checkpointHistory: CheckpointHistoryStore = {
  capability: 'checkpoint-history',
  listHistory: () => Promise.resolve(_emptyListing),
  readVersionContent: () => Promise.resolve(_notFound),
};
void _checkpointHistory;

const _history: HistoryStore = _checkpointHistory;
void _history;

const _assets: AssetStore = {
  put: () => Promise.resolve({ ok: true }),
  head: () => Promise.resolve(null),
  delete: () => Promise.resolve({ ok: true }),
  get: () => Promise.resolve({ ok: false, reason: 'not-found' }),
  findDuplicate: () => Promise.resolve(null),
};
void _assets;

const _assetsWithoutDedup: AssetStore = {
  put: () => Promise.resolve({ ok: true }),
  head: () => Promise.resolve(null),
  delete: () => Promise.resolve({ ok: true }),
  get: () => Promise.resolve({ ok: false, reason: 'not-found' }),
};
void _assetsWithoutDedup;

// @ts-expect-error -- AssetStore requires get; a write-only literal does not satisfy it.
const _writeOnlyAsset: AssetStore = {
  put: () => Promise.resolve({ ok: true }),
  head: () => Promise.resolve(null),
  delete: () => Promise.resolve({ ok: true }),
};
void _writeOnlyAsset;

const _sirvShapedAsset: AssetStore = {
  ..._assets,
  // @ts-expect-error -- the read side is store.get; AssetStore no longer carries an HTTP middleware.
  serve: (_req: unknown, _res: unknown, _fallback: () => void) => {},
};
void _sirvShapedAsset;

const _change: ChangeSignal = {
  getGeneration: () => 0,
  getContentGeneration: () => 0,
  getIndex: () => new Map<DocumentPath, FileIndexEntry>(),
  subscribe: () => () => {},
};
void _change;

// @ts-expect-error -- ChangeSignal requires getContentGeneration; omitting it fails.
const _noContentGeneration: ChangeSignal = {
  getGeneration: () => 0,
  getIndex: () => new Map<DocumentPath, FileIndexEntry>(),
  subscribe: () => () => {},
};
void _noContentGeneration;

const _lease: Lease = {
  acquire: () =>
    Promise.resolve({
      markDraining: () => Promise.resolve(),
      release: () => Promise.resolve(),
    }),
};
void _lease;

const _bundle: StorageProviders = {
  docRegistry: _registry,
  collaborationPersistence: _persistence,
  historyStore: _history,
  assetStore: _assets,
  changeSignal: _change,
  lease: _lease,
};
void _bundle;

// @ts-expect-error -- StorageProviders requires lease; omitting it fails.
const _partialBundle: StorageProviders = {
  docRegistry: _registry,
  collaborationPersistence: _persistence,
  historyStore: _history,
  assetStore: _assets,
  changeSignal: _change,
};
void _partialBundle;

const _actor: WorkspaceUpdateActorMetadata = {
  actor: 'file-system',
  session: 'session-1',
  workspace: 'local',
  doc: id,
  timestamp: 0,
  summary: undefined,
};
void _actor;

// @ts-expect-error -- WorkspaceUpdateActorMetadata.summary is required; omitting the key fails.
const _missingSummary: WorkspaceUpdateActorMetadata = {
  actor: 'file-system',
  session: 'session-1',
  workspace: 'local',
  doc: id,
  timestamp: 0,
};
void _missingSummary;

const _rawDoc: WorkspaceUpdateActorMetadata = {
  actor: 'file-system',
  session: 'session-1',
  workspace: 'local',
  // @ts-expect-error -- doc must be a branded DocId, not a raw string.
  doc: 'notes/index',
  timestamp: 0,
  summary: undefined,
};
void _rawDoc;

declare const reg: DocRegistry;

// @ts-expect-error -- pathForId takes a DocId; a raw string is not an identity.
reg.pathForId('notes/index');

// @ts-expect-error -- CollaborationPersistence requires the extension.
const _noExtension: CollaborationPersistence = { seedStrategy: 'file-is-truth' };
void _noExtension;

const _badSeed: CollaborationPersistence = {
  extension: {},
  readStoredHead: () => Promise.resolve({ ok: false, reason: 'not-found' }),
  readStoredHeads: () => Promise.resolve([]),
  // @ts-expect-error -- seedStrategy is one of the two known strategies, not an arbitrary string.
  seedStrategy: 'whatever',
};
void _badSeed;

// @ts-expect-error -- CollaborationPersistence requires readStoredHead.
const _noStoredHead: CollaborationPersistence = {
  extension: {},
  seedStrategy: 'file-is-truth',
  readStoredHeads: () => Promise.resolve([]),
};
void _noStoredHead;

// @ts-expect-error -- CollaborationPersistence requires readStoredHeads.
const _noStoredHeads: CollaborationPersistence = {
  extension: {},
  seedStrategy: 'file-is-truth',
  readStoredHead: () => Promise.resolve({ ok: false, reason: 'not-found' }),
};
void _noStoredHeads;

const _headMissingChangeKey: StoredHeadEntry = {
  name: indexPath,
  content: '# hi',
  // @ts-expect-error -- StoredHeadEntry requires changeKey.
  changeKey: undefined,
};
void _headMissingChangeKey;

declare const storedHead: StoredHeadResult;

// @ts-expect-error -- content exists only on the ok branch; the union must be narrowed first.
void storedHead.content;

if (storedHead.ok) {
  const _content: string = storedHead.content;
  void _content;
} else {
  const _reason: 'not-found' = storedHead.reason;
  void _reason;
}

// @ts-expect-error -- capability is checkpoint-history only.
const _badCapability: HistoryCapability = 'git-log';
void _badCapability;

const _versionReadNoRenameParam: VersionContentRequest = {
  doc: indexPath,
  version: 'v1',
  // @ts-expect-error -- reading content at a version carries no rename-chain parameter.
  renameChain: [],
};
void _versionReadNoRenameParam;

const _bufferedAsset: AssetStore = {
  ..._assets,
  // @ts-expect-error -- AssetStore exposes no buffered read; the read side streams only.
  read: () => Promise.resolve(new Uint8Array()),
};
void _bufferedAsset;

const _bufferedAssetGet: AssetStore = {
  ..._assets,
  // @ts-expect-error -- get is a stream getter; returning buffered bytes is not the contract.
  get: () => Promise.resolve({ ok: true, bytes: new Uint8Array(), byteLength: 0, path: 'a.png' }),
};
void _bufferedAssetGet;

// @ts-expect-error -- a DocRegistry must expose its capabilities.
const _noCaps: DocRegistry = {
  resolvePath: () => ({ ok: false, reason: 'not-found' }),
  pathForId: () => undefined,
  idForPath: () => undefined,
  list: () => [],
  enumerate: () => Promise.resolve([]),
  admittedNames: () => Promise.resolve([]),
  folderGraph: () => [],
  recordedTimes: () => ({
    folders: new Map(),
    documents: new Map(),
    files: new Map(),
    links: new Map(),
  }),
};
void _noCaps;

declare const result: ResolvePathResult;

// @ts-expect-error -- id exists only on the ok branch; the union must be narrowed first.
void result.id;

if (result.ok) {
  const _narrowed: DocId = result.id;
  void _narrowed;
}

const _mutatingRegistry: DocRegistry = {
  capabilities: { symlinkInodeAliasing: false },
  resolvePath: () => ({ ok: true, id, path: indexPath }),
  pathForId: () => undefined,
  idForPath: () => undefined,
  list: () => [],
  enumerate: () => Promise.resolve([]),
  admittedNames: () => Promise.resolve([]),
  folderGraph: () => [],
  recordedTimes: () => ({
    folders: new Map(),
    documents: new Map(),
    files: new Map(),
    links: new Map(),
  }),
  rename: (request): Promise<DocRenameResult> =>
    Promise.resolve(
      request.scope === 'doc'
        ? { ok: true, renamed: [{ id, from: request.from, to: request.to }] }
        : { ok: false, reason: 'duplicate' },
    ),
  delete: (request): Promise<DocDeleteResult> =>
    Promise.resolve(
      request.scope === 'doc'
        ? { ok: true, deleted: [{ id, path: request.path }] }
        : { ok: false, reason: 'not-found' },
    ),
  createFolder: (request): Promise<DocFolderCreateResult> =>
    Promise.resolve(
      request.path === 'occupied' ? { ok: false, reason: 'duplicate' } : { ok: true },
    ),
};
void _mutatingRegistry;

const _attribution: DocMutationAttribution = {
  actor: 'principal-3f2b6d84-0000-4000-8000-000000000000',
  session: 'session-1',
  summary: undefined,
};
void _attribution;

declare const maybeMutating: DocRegistry;
void maybeMutating.rename?.({
  scope: 'doc',
  from: indexPath,
  to: renamedPath,
  attribution: _attribution,
});
void maybeMutating.rename?.({
  scope: 'subtree',
  from: 'notes',
  to: 'archive',
  attribution: _attribution,
});
// @ts-expect-error -- a single-document rename names both ends by DocumentPath, not a raw string.
void maybeMutating.rename?.({ scope: 'doc', from: 'a', to: 'b', attribution: _attribution });
// @ts-expect-error -- a single-document delete names its target by DocumentPath, not a raw string.
void maybeMutating.delete?.({ scope: 'doc', path: 'notes/index.md', attribution: _attribution });
void maybeMutating.delete?.({ scope: 'subtree', path: 'notes', attribution: _attribution });
void maybeMutating.createFolder?.({ path: 'notes', attribution: _attribution });

// @ts-expect-error -- DocMutationAttribution.summary is a required key (nullable value).
const _attributionNoSummary: DocMutationAttribution = {
  actor: 'agent-a1',
  session: 'session-1',
};
void _attributionNoSummary;

const _attributionStamped: DocMutationAttribution = {
  actor: 'agent-a1',
  session: 'session-1',
  summary: undefined,
  // @ts-expect-error -- the provider stamps the event time itself; attribution carries none.
  timestamp: 0,
};
void _attributionStamped;

// @ts-expect-error -- a mutation request carries attribution; identity threading is required.
const _renameNoAttribution: DocRenameRequest = { scope: 'doc', from: 'a', to: 'b' };
void _renameNoAttribution;

// @ts-expect-error -- a mutation request carries attribution; identity threading is required.
const _deleteNoAttribution: DocDeleteRequest = { scope: 'subtree', name: 'notes' };
void _deleteNoAttribution;

// @ts-expect-error -- a mutation request carries attribution; identity threading is required.
const _folderCreateNoAttribution: DocFolderCreateRequest = { name: 'notes' };
void _folderCreateNoAttribution;

// @ts-expect-error -- a mutation scope is doc or subtree only, not an arbitrary string.
const _badScope: DocMutationScope = 'file';
void _badScope;

// @ts-expect-error -- a held upload carries no stored-asset fields, so nothing reads it as a stored file.
const _heldUploadWithAssetFields: FolderAssetNode = {
  path: 'img/up.png',
  ext: 'png',
  byteLength: 3,
  updatedAt: 0,
  contentModifiedAt: 0,
  state: 'uploading',
  storedLeaf: 'assets/img/up.png',
};
void _heldUploadWithAssetFields;

// @ts-expect-error -- a held upload has no stored digest, so it carries no etag.
const _heldUploadWithEtag: FolderAssetNode = {
  path: 'img/up.png',
  ext: 'png',
  byteLength: 3,
  updatedAt: 0,
  contentModifiedAt: 0,
  state: 'uploading',
  etag: '"sha256-parts-8388608-x"',
};
void _heldUploadWithEtag;

// @ts-expect-error -- rename refusals are reserved-name, secret-path, not-found, duplicate, into-own-subtree, or asset-collision only.
const _badRenameRefusal: DocRenameRefusal = 'destination-locked';
void _badRenameRefusal;

// @ts-expect-error -- reserved-name is a rename refusal, not a delete refusal.
const _reservedDelete: DocDeleteRefusal = 'reserved-name';
void _reservedDelete;

const _exhaustiveRenameRefusal = (reason: DocRenameRefusal): string => {
  switch (reason) {
    case 'invalid-name':
      return 'invalid';
    case 'reserved-name':
      return 'reserved';
    case 'secret-path':
      return 'credentials';
    case 'not-found':
      return 'absent';
    case 'duplicate':
      return 'occupied';
    case 'into-own-subtree':
      return 'cyclic';
    case 'asset-collision':
      return 'file-occupied';
    default: {
      const unreachable: never = reason;
      return unreachable;
    }
  }
};
void _exhaustiveRenameRefusal;

const _rawIdMapping: DocRenameMapping = {
  // @ts-expect-error -- a mapping's id is the branded DocId, not a raw string.
  id: 'notes/index',
  from: indexPath,
  to: renamedPath,
};
void _rawIdMapping;

declare const renameResult: DocRenameResult;

// @ts-expect-error -- the mappings exist only on the ok branch; narrow first.
void renameResult.renamed;

if (renameResult.ok) {
  const _mappings: readonly DocRenameMapping[] = renameResult.renamed;
  void _mappings;
} else if (renameResult.reason === 'case-clash') {
  const _existing: string = renameResult.clashesWith;
  void _existing;
} else {
  const _refusal: DocRenameRefusal = renameResult.reason;
  void _refusal;
}

declare const deleteResult: DocDeleteResult;

// @ts-expect-error -- the removed set exists only on the ok branch; narrow first.
void deleteResult.deleted;

if (deleteResult.ok) {
  const _removed: readonly DocDeleteEntry[] = deleteResult.deleted;
  void _removed;
} else {
  const _refusal: DocDeleteRefusal = deleteResult.reason;
  void _refusal;
}

// @ts-expect-error -- not-found is a rename/delete refusal, not a folder-create refusal.
const _absentFolderCreate: DocFolderCreateRefusal = 'not-found';
void _absentFolderCreate;

const _exhaustiveFolderCreateRefusal = (reason: DocFolderCreateRefusal): string => {
  switch (reason) {
    case 'invalid-name':
      return 'invalid';
    case 'reserved-name':
      return 'reserved';
    case 'secret-path':
      return 'credentials';
    case 'duplicate':
      return 'occupied';
    case 'asset-collision':
      return 'file-occupied';
    default: {
      const unreachable: never = reason;
      return unreachable;
    }
  }
};
void _exhaustiveFolderCreateRefusal;

declare const folderCreateResult: DocFolderCreateResult;

// @ts-expect-error -- the refusal reason exists only on the failure branch; narrow first.
void folderCreateResult.reason;

if (!folderCreateResult.ok && folderCreateResult.reason !== 'case-clash') {
  const _refusal: DocFolderCreateRefusal = folderCreateResult.reason;
  void _refusal;
}

// @ts-expect-error -- only a case-clash refusal names the record it clashes with.
void (!folderCreateResult.ok && folderCreateResult.clashesWith);
