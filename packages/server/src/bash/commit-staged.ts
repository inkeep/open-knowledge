import { randomUUID } from 'node:crypto';
import { applyFastDiff } from '@inkeep/openknowledge-core';
import { applySourceEdits } from '@inkeep/openknowledge-core/bridge/apply-diff';
import {
  documentSourceBytes,
  documentSourceLimitDetail,
  documentStateLimitDetail,
} from '@inkeep/openknowledge-core/cloud-constants';
import { contentAddressedAssetLeaf } from '@inkeep/openknowledge-core/uploads';
import * as Y from 'yjs';
import { type RawWriterId, toBroadcasterKey } from '../agent-id.ts';
import type { AgentSessionIdentity, AgentSessionManager } from '../agent-sessions.ts';
import {
  assertBrainMutationAuthority,
  type BrainActionAccess,
  type BrainActionAuthority,
  recordBrainActionAuthority,
} from '../brain-action-authority.ts';
import { documentNameKeys } from '../brain-admission.ts';
import { deriveFragmentFromYtext } from '../bridge-intake.ts';
import { type DocumentKindFacts, isSystemDoc, isTextOnlyDoc } from '../cc1-broadcast.ts';
import {
  isContentScopeRefusal,
  isLinkEscape,
  nestedBrainPathOf,
} from '../content-scope-refusal.ts';
import { type DocExtensions, isSupportedDocFile, splitDocFilename } from '../doc-extensions.ts';
import {
  type AdmissionKey,
  type AdmissionOwner,
  type DocumentAdmission,
  DocumentAdmissionRefusedError,
  namespaceAdmissionKey,
} from '../document-admission.ts';
import { holdsPendingFragmentContent } from '../pending-fragment-content.ts';
import { getLogger } from '../runtime-logger.ts';
import type { ContentPathAdmission } from '../server-content-policy.ts';
import { getConvergedFragmentWitness } from '../server-observers.ts';
import { withLinkRenameWindow } from '../services/link-rename-window.ts';
import type { StoreFileOps } from '../services/store-file-ops.ts';
import {
  type LinkRewriteReport,
  type LinkRewriteStop,
  linksNotRewritten,
} from '../services/store-rename-references.ts';
import { STAGED_DERIVE_ORIGIN, STAGED_SOURCE_ORIGIN } from '../staged-write-origin.ts';
import { foldAssetName } from '../storage/asset-naming-policy.ts';
import type { DocId } from '../storage/doc-id.ts';
import { LinkCandidatesOverCapError } from '../storage/document-corpus-read-service.ts';
import { MAX_DOCUMENT_STATE_BYTES } from '../storage/document-size.ts';
import type {
  AgentWriteAttribution,
  CollaborationPersistence,
  CommittedCommand,
  CommittedDocumentVersion,
  DocFileSuffix,
  DocName,
  ExecCatalogPlan,
  ExecCatalogRefusal,
  ExecCatalogRequest,
  ResidentDocuments,
  StagedDocumentWrite,
  StagedWriteFlash,
  StoredStateReplay,
} from '../storage/providers.ts';
import {
  QUARANTINED_PAGE_DETAIL,
  StagedTargetChangedError,
  unloadResidents,
} from '../storage/providers.ts';
import {
  findSymlinkedPath,
  type SymlinkedPath,
  type SymlinkedPathUse,
  type SymlinkFinder,
  symlinkAdvice,
} from '../symlinked-path-refusal.ts';
import {
  applyTextOnlySource,
  clearStaleFragment,
  stageTextOnlyContentInto,
} from '../text-only-write.ts';
import { captureTransactionUpdate } from '../transaction-update.ts';
import type { BrainConnection } from './connection-views.ts';
import type {
  StagedCatalog,
  StagedChanges,
  StagedDocument,
  StagedPathRename,
  StagedStoredFile,
} from './crdt-fs.ts';
import { type Refusal, type RefusalCode, refusalOf } from './refusals.ts';

export interface StagedCommitDeps {
  readonly docExtensions: StagedDocumentKinds;
  readonly fileOps: Required<
    Pick<StoreFileOps, 'createDocument' | 'createFolder' | 'rename' | 'delete'>
  > &
    Pick<StoreFileOps, 'settleExecCommit' | 'rewriteRenameReferences' | 'tallyRenameReferences'>;
  readonly persistence: Required<
    Pick<CollaborationPersistence, 'commitStagedWrites' | 'replayStoredState'>
  > &
    Pick<CollaborationPersistence, 'unwrittenEmptyPageSeed' | 'linkRenameWindows'>;
  readonly maxDocBytes: number;
  readonly residents: ResidentDocuments;
  readonly shellSessions?: Pick<
    AgentSessionManager,
    'bindStagedWriter' | 'markUncapturedWrite' | 'reserveStagedPublications'
  >;
  readonly connectionPresence?: Pick<
    AgentSessionManager,
    'recordConnectionPresence' | 'linkPresence'
  >;
  readonly agentCreates?: Pick<AgentSessionManager, 'recordAgentCreate'>;
  readonly storeFile?: (file: StagedStoredFile) => Promise<StoredFileOutcome>;
  readonly releaseStoredFiles?: (files: readonly StagedStoredFile[]) => Promise<void>;
  readonly runExecCommit: <T>(
    commit: (plan: ExecCatalogPlan) => Promise<T>,
    request: ExecCatalogRequest,
  ) => Promise<T>;
  readonly admission?: DocumentAdmission;
  readonly findSymlink?: SymlinkFinder;
  readonly docsThroughLink?: (linkPath: string) => readonly string[];
  readonly admitContentPath?: ContentPathAdmission;
}

type StagedDocumentKinds = Pick<DocExtensions, 'canonicalDocName'> & DocumentKindFacts;

const STAGED_ADMISSION_ATTEMPTS = 3;

export const MAX_EXEC_WRITTEN_FILES = 100;

const CONCURRENT_FILE_STORES = 8;

export type StoredFileOutcome = 'created' | 'exists';

async function storeFiles(
  storeFile: (file: StagedStoredFile) => Promise<StoredFileOutcome>,
  files: readonly StagedStoredFile[],
  created: StagedStoredFile[],
): Promise<void> {
  const sameKey = new Map<string, StagedStoredFile[]>();
  for (const file of files) {
    const key = `${file.assetClass}:${file.sha256}`;
    const group = sameKey.get(key);
    if (group === undefined) sameKey.set(key, [file]);
    else group.push(file);
  }
  const queue = sameKey.values();
  let failure: { readonly error: unknown } | undefined;
  const worker = async () => {
    for (const group of queue) {
      for (const file of group) {
        if (failure !== undefined) return;
        try {
          if ((await storeFile(file)) === 'created') created.push(file);
        } catch (error) {
          failure ??= { error };
          return;
        }
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENT_FILE_STORES, sameKey.size) }, worker));
  if (failure !== undefined) throw failure.error;
}

async function releaseFiles(
  releaseStoredFiles: ((files: readonly StagedStoredFile[]) => Promise<void>) | undefined,
  files: readonly StagedStoredFile[],
  session: string | undefined,
): Promise<void> {
  if (releaseStoredFiles === undefined || files.length === 0) return;
  try {
    await releaseStoredFiles(files);
  } catch (error) {
    log.warn(
      {
        event: 'exec.commit.release-failed',
        err: error,
        session,
        storedKeys: files.map((file) => contentAddressedAssetLeaf(file.sha256, file.assetClass)),
      },
      'the command was not applied, and the stored files it uploaded were not queued for deletion, so they stay in the bucket',
    );
  }
}

class StagedAdmissionSetChanged extends Error {}

function stagedAdmissionKeys(
  docExtensions: Pick<DocExtensions, 'canonicalDocName'>,
  admission: DocumentAdmission,
  changes: StagedChanges,
  renames: readonly PlannedRename[],
  expectedHeads: StagedCommitRequest['expectedHeads'],
): AdmissionKey[] {
  const { catalog } = changes;
  const docNames = [
    ...changes.documents.flatMap((document) => [
      splitDocFilename(document.path).name,
      ...(document.docName === undefined ? [] : [document.docName]),
    ]),
    ...catalog.deletedDocs.map((entry) => entry.name),
    ...renames.flatMap((rename) => [rename.from, rename.to]),
    ...(expectedHeads ?? []).map((head) => head.name),
  ];
  const paths = [
    ...catalog.createdFolders,
    ...catalog.renamedFolders.map((rename) => rename.to),
    ...catalog.deletedAssets,
    ...catalog.createdAssets.flatMap((copy) => [copy.from, copy.to]),
    ...catalog.renamedAssets.flatMap((rename) => [rename.from, rename.to]),
    ...(catalog.removedSymlinks ?? []),
    ...(catalog.renamedSymlinks ?? []).flatMap((rename) => [rename.from, rename.to]),
    ...(catalog.createdSymlinks ?? []).map((created) => created.path),
  ];
  return [
    ...docNames.flatMap((name) => documentNameKeys(docExtensions, admission, name)),
    ...[...catalog.deletedFolders, ...catalog.renamedFolders.map((rename) => rename.from)].flatMap(
      (folder) => admission.keysForSubtree(folder),
    ),
    ...paths.map(namespaceAdmissionKey),
  ];
}

async function admitStagedCommit(
  admission: DocumentAdmission | undefined,
  keys: () => AdmissionKey[],
  commit: (owner: AdmissionOwner | undefined) => Promise<StagedCommitOutcome>,
  refusalPath: string,
): Promise<StagedCommitOutcome> {
  if (admission === undefined) return commit(undefined);
  for (let attempt = 0; attempt < STAGED_ADMISSION_ATTEMPTS; attempt += 1) {
    let owner: AdmissionOwner;
    try {
      owner = await admission.admit(keys(), 'mutation');
    } catch (error) {
      if (error instanceof DocumentAdmissionRefusedError) {
        log.warn(
          { event: 'exec.commit.admission-refused', reason: error.reason, path: refusalPath },
          'An exec command was refused because a page it changes is held by other work or recovering',
        );
        return {
          kind: 'refused',
          refusal: refusalOf(
            error.reason === 'resident-changed' ? 'brain-changed' : 'document-busy',
            'commit',
            refusalPath,
          ),
        };
      }
      throw error;
    }
    try {
      return await commit(owner);
    } catch (error) {
      if (!(error instanceof StagedAdmissionSetChanged)) throw error;
    } finally {
      await owner.finish();
    }
  }
  return { kind: 'refused', refusal: refusalOf('brain-changed', 'commit', refusalPath) };
}

const log = getLogger('bash:commit-staged');

export function withDerivedFragment(
  live: Y.Doc | undefined,
  update: Uint8Array,
  seed: Uint8Array | undefined,
): Uint8Array {
  const witness = live && getConvergedFragmentWitness(live);
  if (!live || witness === undefined) return update;
  const fork = new Y.Doc();
  try {
    Y.applyUpdate(fork, Y.encodeStateAsUpdate(live));
    if (holdsPendingFragmentContent(fork, witness)) return update;
    Y.applyUpdate(fork, update);
    const derived: Uint8Array[] = [];
    fork.on('update', (bytes: Uint8Array) => derived.push(bytes));
    fork.transact(() => {
      deriveFragmentFromYtext(fork);
    }, STAGED_DERIVE_ORIGIN);
    if (derived.length === 0) return update;
    return Y.mergeUpdates(seed ? [seed, update, ...derived] : [update, ...derived]);
  } finally {
    fork.destroy();
  }
}

export function withClearedStaleFragment(live: Y.Doc, update: Uint8Array): Uint8Array {
  if (live.getXmlFragment('default').length === 0) return update;
  const fork = new Y.Doc();
  try {
    Y.applyUpdate(fork, Y.encodeStateAsUpdate(live));
    const cleared: Uint8Array[] = [];
    fork.on('update', (bytes: Uint8Array) => cleared.push(bytes));
    clearStaleFragment(fork);
    return Y.mergeUpdates([update, ...cleared]);
  } finally {
    fork.destroy();
  }
}

const BASE_REFUSALS = {
  'not-found': 'brain-changed',
  unavailable: 'base-unavailable',
  'version-unreadable': 'base-unreadable',
} as const satisfies Record<
  Exclude<StoredStateReplay, { readonly ok: true }>['reason'],
  RefusalCode
>;

function baseRefusal(
  refusal: Exclude<StoredStateReplay, { readonly ok: true }>,
  path: string,
): Refusal {
  if (refusal.reason === 'version-unreadable' && refusal.cause === 'quarantined')
    return { ...refusalOf('document-too-large', 'commit', path), detail: QUARANTINED_PAGE_DETAIL };
  return refusalOf(BASE_REFUSALS[refusal.reason], 'commit', path);
}

export async function stagedUpdate(
  docExtensions: DocumentKindFacts,
  replay: Required<CollaborationPersistence>['replayStoredState'],
  document: StagedDocument,
  maxDocBytes: number,
  connectionId?: string,
  editSource = applyFastDiff,
): Promise<{ readonly update: Uint8Array } | { readonly refusal: Refusal }> {
  const bytes = documentSourceBytes(document.text);
  if (bytes > maxDocBytes)
    return {
      refusal: {
        ...refusalOf('document-too-large', 'commit', document.path),
        detail: documentSourceLimitDetail(bytes, maxDocBytes),
      },
    };
  const doc = new Y.Doc();
  try {
    if (document.docName !== undefined) {
      let replayed: StoredStateReplay;
      try {
        replayed = await replay(document.docName, doc, document.baseVersion);
      } catch (error) {
        log.warn(
          {
            err: error,
            connectionId,
            docName: document.docName,
            baseVersion: document.baseVersion,
            op: 'commit',
            path: document.path,
          },
          'exec could not read the store',
        );
        return { refusal: refusalOf('read-failed', 'commit', document.path) };
      }
      if (!replayed.ok) return { refusal: baseRefusal(replayed, document.path) };
      if (
        replayed.version.epoch !== document.baseVersion.epoch ||
        replayed.version.seq !== document.baseVersion.seq
      )
        return { refusal: refusalOf('brain-changed', 'commit', document.path) };
    }
    const text = doc.getText('source');
    const base = text.toString();
    const textOnly = stagedPathIsTextOnly(docExtensions, document.path);
    const update = captureTransactionUpdate(doc, () =>
      doc.transact(() => {
        if (textOnly) applyTextOnlySource(text, base, document.text);
        else editSource(text, base, document.text);
        if (textOnly) clearStaleFragment(doc);
      }, STAGED_SOURCE_ORIGIN),
    );
    if (Y.encodeStateAsUpdate(doc).byteLength > MAX_DOCUMENT_STATE_BYTES)
      return {
        refusal: {
          ...refusalOf('document-too-large', 'commit', document.path),
          detail: documentStateLimitDetail(MAX_DOCUMENT_STATE_BYTES),
        },
      };
    return { update };
  } finally {
    doc.destroy();
  }
}

export interface StagedCommitRequest {
  readonly changes: StagedChanges;
  readonly deletes?: 'trash' | 'none';
  readonly actionAccess?: BrainActionAccess;
  readonly onAuthorizedWrite?: () => void;
  readonly flash?: StagedWriteFlash;
  readonly writerIdentity?: AgentSessionIdentity;
  readonly suppliedWriterId?: RawWriterId;
  readonly publishedPages?: readonly string[];
  readonly keepaliveId?: string;
  readonly attribution: AgentWriteAttribution;
  readonly command: string;
  readonly enforceStorageQuota?: true;
  readonly limitWrittenFiles?: true;
  readonly stdinDigest?: string;
  readonly connection?: BrainConnection;
  readonly duplicateSince?: number;
  readonly expectedHeads?: readonly {
    readonly name: DocName;
    readonly version: { readonly epoch: string; readonly seq: number };
  }[];
  readonly expectedFolders?: readonly {
    readonly path: string;
    readonly files: readonly string[];
  }[];
}

export type StagedCommitOutcome =
  | {
      readonly kind: 'committed';
      readonly committed: readonly CommittedDocumentVersion[];
      readonly docIds: Extract<ExecCatalogPlan, { ok: true }>['docIds'];
      readonly links?: LinkRewriteReport;
    }
  | { readonly kind: 'duplicate'; readonly duplicateOf: CommittedCommand }
  | { readonly kind: 'refused'; readonly refusal: Refusal };

interface PlannedRename {
  readonly from: DocName;
  readonly fromPath: string;
  readonly to: DocName;
  readonly suffix: DocFileSuffix;
  readonly expectedId?: DocId;
}

function planRenames(renames: StagedCatalog['renamedDocs']): PlannedRename[] {
  const pending = new Map<DocName, PlannedRename>();
  for (const { from, fromPath, to, expectedId } of renames) {
    const { name, suffix } = splitDocFilename(to);
    pending.set(from, {
      from,
      fromPath,
      to: name,
      suffix,
      ...(expectedId === undefined ? {} : { expectedId }),
    });
  }
  const ordered: PlannedRename[] = [];
  while (pending.size > 0) {
    const pendingRenames = [...pending.values()];
    const ready = pendingRenames.find(
      (rename) => rename.to === rename.from || !pending.has(rename.to),
    );
    if (ready) {
      ordered.push(ready);
      pending.delete(ready.from);
      continue;
    }
    const [cycleStart] = pendingRenames;
    if (!cycleStart) break;
    const parked = `${cycleStart.from}.${randomUUID()}`;
    ordered.push({ ...cycleStart, to: parked });
    pending.delete(cycleStart.from);
    pending.set(parked, { ...cycleStart, from: parked });
  }
  return ordered;
}

function assetSlotKey(path: string): string {
  const slash = path.lastIndexOf('/');
  return `${path.slice(0, slash + 1)}${foldAssetName(path.slice(slash + 1))}`;
}

function parkedAssetPath(path: string): string {
  const slash = path.lastIndexOf('/');
  return `${path.slice(0, slash + 1)}${randomUUID()}-${path.slice(slash + 1)}`;
}

function planAssetRenames(renames: StagedCatalog['renamedAssets']): StagedPathRename[] {
  const pending = new Map<string, StagedPathRename>(
    renames.map((rename) => [assetSlotKey(rename.from), rename]),
  );
  const ordered: StagedPathRename[] = [];
  while (pending.size > 0) {
    const pendingRenames = [...pending.entries()];
    const ready = pendingRenames.find(
      ([slot, rename]) => assetSlotKey(rename.to) === slot || !pending.has(assetSlotKey(rename.to)),
    );
    if (ready) {
      ordered.push(ready[1]);
      pending.delete(ready[0]);
      continue;
    }
    const [cycleStart] = pendingRenames;
    if (!cycleStart) break;
    const [slot, rename] = cycleStart;
    const parked = parkedAssetPath(rename.from);
    ordered.push({ from: rename.from, to: parked });
    pending.delete(slot);
    pending.set(assetSlotKey(parked), { from: parked, to: rename.to });
  }
  return ordered;
}

const PLAN_REFUSALS = {
  'not-found': 'brain-changed',
  duplicate: 'name-collision',
  'name-collision': 'name-collision',
  'reserved-name': 'reserved-path',
  'invalid-name': 'invalid-name',
  'asset-uploading': 'asset-uploading',
  'page-extension': 'page-extension',
  'symlink-unsupported': 'symlink-unsupported',
} as const satisfies Record<ExecCatalogRefusal, RefusalCode>;

function stagedDocPaths(changes: StagedChanges): ReadonlyMap<string, string> {
  const paths = new Map<string, string>();
  for (const { name, path } of changes.catalog.deletedDocs) paths.set(name, path);
  for (const { from, fromPath, to } of changes.catalog.renamedDocs) {
    paths.set(from, fromPath);
    paths.set(splitDocFilename(to).name, to);
  }
  for (const { path } of changes.documents) paths.set(splitDocFilename(path).name, path);
  return paths;
}

function planRefusal(
  plan: Extract<ExecCatalogPlan, { ok: false }>,
  changes: StagedChanges,
): StagedCommitOutcome {
  const path = stagedDocPaths(changes).get(plan.subject) ?? plan.subject;
  if (plan.reason === 'storage-quota-exceeded') {
    const { limitBytes, usedBytes, requestedBytes } = plan;
    return refused({
      ...refusalOf('storage-quota-exceeded', 'commit', path),
      storage: { limitBytes, usedBytes, requestedBytes },
    });
  }
  if (plan.reason === 'case-clash')
    return {
      kind: 'refused',
      refusal: { ...refusalOf('case-clash', 'commit', path), detail: plan.clashesWith },
    };
  return { kind: 'refused', refusal: refusalOf(PLAN_REFUSALS[plan.reason], 'commit', path) };
}

function storedContent(file: StagedStoredFile) {
  return {
    sha256: file.sha256,
    ext: file.assetClass,
    byteLength: file.bytes.byteLength,
    contentType: file.contentType,
  };
}

function refused(refusal: Refusal): StagedCommitOutcome {
  return { kind: 'refused', refusal };
}

function stagedPathIsTextOnly(docExtensions: DocumentKindFacts, path: string): boolean {
  const { name, suffix } = splitDocFilename(path);
  return suffix === '' && isTextOnlyDoc(docExtensions, name);
}

function pageBecomesTextOnly(
  docExtensions: DocumentKindFacts,
  from: DocName,
  toPath: string,
): boolean {
  return !isTextOnlyDoc(docExtensions, from) && stagedPathIsTextOnly(docExtensions, toPath);
}

function residentsByOrigin(
  docExtensions: DocumentKindFacts,
  residents: ResidentDocuments,
  documents: StagedChanges['documents'],
): ResidentDocuments {
  const origins = new Map<DocName, DocName | undefined>(
    documents.map(({ path, docName: origin }) => {
      const name = splitDocFilename(path).name;
      return [
        name,
        origin !== undefined && !pageBecomesTextOnly(docExtensions, origin, path)
          ? origin
          : undefined,
      ];
    }),
  );
  const originOf = (name: DocName) => (origins.has(name) ? origins.get(name) : name);
  return {
    open: async (name) => {
      const origin = originOf(name);
      return origin === undefined ? undefined : residents.open(origin);
    },
    unload: async (name, ...exact) => {
      const origin = originOf(name);
      if (origin !== undefined) await residents.unload(origin, ...exact);
    },
  };
}

function symlinkedDestination(
  findSymlink: SymlinkFinder | undefined,
  { documents, files, catalog, movedDocs, movedAssets }: StagedCommitRequest['changes'],
): Refusal | undefined {
  const edited = findSymlinkedPath(findSymlink, [
    ...documents.flatMap((document) => (document.docName === undefined ? [document.path] : [])),
    ...files.map(({ path }) => path),
  ]);
  if (edited !== undefined) return symlinkRefusal(edited, 'edit');
  const removed = new Set(catalog.removedSymlinks);
  const keptLink = (path: string) => {
    const link = findSymlink?.(path);
    return link === undefined || removed.has(link) ? undefined : link;
  };
  const destination = findSymlinkedPath(keptLink, [
    ...catalog.createdFolders,
    ...catalog.renamedFolders.map(({ to }) => to),
    ...catalog.renamedDocs.map(({ to }) => to),
    ...movedDocs.map(({ to }) => to),
    ...catalog.renamedAssets.map(({ to }) => to),
    ...catalog.createdAssets.map(({ to }) => to),
    ...movedAssets.map(({ to }) => to),
  ]);
  return destination === undefined ? undefined : symlinkRefusal(destination, 'destination');
}

function pathOutsideScope(
  admitContentPath: ContentPathAdmission | undefined,
  { documents, files, catalog, movedDocs, movedAssets }: StagedCommitRequest['changes'],
): Refusal | undefined {
  if (admitContentPath === undefined) return undefined;
  const entries = [
    ...documents.map(({ path }) => path),
    ...files.map(({ path }) => path),
    ...catalog.createdFolders,
    ...catalog.deletedDocs.map(({ path }) => path),
    ...catalog.renamedDocs.flatMap(({ fromPath, to }) => [fromPath, to]),
    ...movedDocs.flatMap(({ fromPath, to }) => [fromPath, to]),
    ...catalog.renamedFolders.map(({ to }) => to),
    ...catalog.renamedAssets.flatMap(({ from, to }) => [from, to]),
    ...catalog.createdAssets.map(({ to }) => to),
    ...catalog.deletedAssets,
    ...movedAssets.flatMap(({ from, to }) => [from, to]),
  ];
  const subtrees = [...catalog.deletedFolders, ...catalog.renamedFolders.map(({ from }) => from)];
  const checks = [
    ...entries.map((path) => [path, 'entry'] as const),
    ...subtrees.map((path) => [path, 'subtree'] as const),
  ];
  for (const [path, extent] of checks) {
    try {
      admitContentPath(path, extent);
    } catch (error) {
      if (isLinkEscape(error)) return refusalOf('outside-brain', 'write', path);
      if (!isContentScopeRefusal(error)) throw error;
      const nestedBrain = nestedBrainPathOf(error);
      return {
        ...refusalOf('outside-brain', 'write', path),
        ...(nestedBrain === undefined ? {} : { detail: nestedBrain }),
      };
    }
  }
  return undefined;
}

function symlinkRefusal(found: SymlinkedPath, use: SymlinkedPathUse): Refusal {
  return {
    ...refusalOf('symlink-unsupported', 'write', found.link),
    detail: symlinkAdvice(found, use),
  };
}

export function stagesWrites(changes: StagedChanges): boolean {
  const { catalog, documents, files } = changes;
  return (
    documents.length > 0 ||
    files.length > 0 ||
    Object.values(catalog).some((entries) => entries.length > 0)
  );
}

export type SerializeStagedCommit = (
  commit: () => Promise<StagedCommitOutcome>,
) => Promise<StagedCommitOutcome>;

export async function commitStagedChanges(
  deps: StagedCommitDeps,
  request: StagedCommitRequest,
  serialize: SerializeStagedCommit = (commit) => commit(),
): Promise<StagedCommitOutcome> {
  const { changes, attribution } = request;
  const { files } = changes;
  const mutating = stagesWrites(changes);
  const { authority } = recordBrainActionAuthority(
    mutating ? await request.actionAccess?.require() : undefined,
  );
  if (mutating) assertBrainMutationAuthority(authority);
  const refusedBeforeStoring = stagedRefusal(deps, request);
  if (refusedBeforeStoring !== undefined) return refusedBeforeStoring;
  const { storeFile } = deps;
  if (files.length > 0 && !storeFile)
    throw new Error('exec staged files on a store that keeps no file bytes');
  const storedHere: StagedStoredFile[] = [];
  let committed = false;
  try {
    if (storeFile) await storeFiles(storeFile, files, storedHere);
    const result = await serialize(() => commitStoredChanges(deps, request, authority));
    committed = result.kind === 'committed';
    return result;
  } finally {
    if (!committed) await releaseFiles(deps.releaseStoredFiles, storedHere, attribution.session);
  }
}

function stagedRefusal(
  deps: StagedCommitDeps,
  request: StagedCommitRequest,
): StagedCommitOutcome | undefined {
  const { changes } = request;
  const symlinked = symlinkedDestination(deps.findSymlink, changes);
  if (symlinked !== undefined) return { kind: 'refused', refusal: symlinked };
  const outside = pathOutsideScope(deps.admitContentPath, changes);
  if (outside !== undefined) return { kind: 'refused', refusal: outside };
  if (request.limitWrittenFiles === true) {
    const { documents, files } = changes;
    const rewrittenOnly = Math.min(changes.linkRewriteOnlyDocuments ?? 0, documents.length);
    const written = documents.length - rewrittenOnly + files.length;
    if (written > MAX_EXEC_WRITTEN_FILES)
      return {
        kind: 'refused',
        refusal: { ...refusalOf('too-many-files', 'commit', ''), detail: String(written) },
      };
  }
  return undefined;
}

async function commitStoredChanges(
  deps: StagedCommitDeps,
  request: StagedCommitRequest,
  authority: BrainActionAuthority | undefined,
): Promise<StagedCommitOutcome> {
  const { persistence, fileOps } = deps;
  const { changes, attribution, command } = request;
  const { catalog, documents, files } = changes;
  const mutating = stagesWrites(changes);
  const refusedInTurn = stagedRefusal(deps, request);
  if (refusedInTurn !== undefined) return refusedInTurn;
  const residents = residentsByOrigin(deps.docExtensions, deps.residents, documents);
  const createdDocuments = documents.filter((document) => document.docName === undefined);
  const created = createdDocuments.map((document) => splitDocFilename(document.path));
  const renames = planRenames(catalog.renamedDocs);
  const moves = [
    ...changes.movedDocs.map((move) => ({
      from: move.from,
      to: splitDocFilename(move.to).name,
    })),
    ...(catalog.renamedSymlinks ?? []).flatMap(({ from, to }) =>
      (deps.docsThroughLink?.(from) ?? []).map((rest) => ({
        from: `${from}/${rest}`,
        to: `${to}/${rest}`,
      })),
    ),
  ];
  const renamedAssets = () =>
    changes.movedAssets.map(({ from, to }) => ({ fromPath: from, toPath: to }));
  const renamedFolders = () =>
    catalog.renamedFolders.map(({ from, to }) => ({ fromFolder: from, toFolder: to }));
  const relink = moves.length > 0 || catalog.renamedFolders.length > 0;
  let notRewritten: LinkRewriteStop | undefined;
  if (relink) {
    try {
      notRewritten = await fileOps.tallyRenameReferences?.(
        moves,
        renamedAssets(),
        renamedFolders(),
      );
    } catch (error) {
      if (error instanceof LinkCandidatesOverCapError && error.retryable)
        return {
          kind: 'refused',
          refusal: refusalOf('links-not-ready', 'rename', changes.movedDocs[0]?.fromPath ?? ''),
        };
      throw error;
    }
  }
  const catalogRequest = {
    origin: 'exec' as const,
    ...(request.enforceStorageQuota === true ? { enforceStorageQuota: true as const } : {}),
    ...(request.deletes === undefined ? {} : { deletes: request.deletes }),
    expectedFolders: request.expectedFolders,
    deletedDocs: catalog.deletedDocs.map((entry) => entry.name),
    writtenDocs: documents.flatMap(({ docName, baseVersion }) =>
      docName === undefined ? [] : [{ name: docName, epoch: baseVersion.epoch }],
    ),
    deletedFolders: catalog.deletedFolders,
    renamedDocs: renames.map((rename) => ({
      from: rename.from,
      to: rename.to,
      suffix: rename.suffix,
      ...(rename.expectedId === undefined ? {} : { expectedId: rename.expectedId }),
    })),
    createdFolders: catalog.createdFolders,
    createdDocs: created,
    createdAssets: catalog.createdAssets,
    importedAssets: files.flatMap((file) =>
      file.replaces
        ? []
        : [
            {
              path: file.path,
              ...storedContent(file),
              ...(file.replacesDocument === undefined
                ? {}
                : { replacesDocument: file.replacesDocument }),
            },
          ],
    ),
    replacedAssets: files.flatMap((file) =>
      file.replaces
        ? [
            {
              path: file.replaces.path,
              expectedSha256: file.replaces.sha256,
              ...storedContent(file),
            },
          ]
        : [],
    ),
    renamedAssets: planAssetRenames(catalog.renamedAssets),
    assetLinkRewrites: changes.assetLinkRewrites,
    deletedAssets: catalog.deletedAssets,
    renamedFolders: catalog.renamedFolders,
    removedSymlinks: catalog.removedSymlinks,
    renamedSymlinks: catalog.renamedSymlinks,
    createdSymlinks: catalog.createdSymlinks,
    attribution: {
      actor: attribution.actor,
      session: attribution.session,
      summary: attribution.summary,
      onBehalfOf: attribution.onBehalfOf ?? null,
      ...(attribution.writer === undefined ? {} : { writer: attribution.writer }),
    },
  };
  const writer =
    deps.shellSessions && request.connection?.id === attribution.session
      ? {
          sessions: deps.shellSessions,
          id: toBroadcasterKey(attribution.session),
          paths: new Map(
            changes.wrote
              .filter((entry) => entry.op === 'update' && entry.kind !== 'asset')
              .map(({ path }) => [splitDocFilename(path).name, path]),
          ),
        }
      : undefined;
  const preparedWrites: {
    documentName: DocName;
    document: StagedDocument;
    update: Uint8Array;
    writerEpoch: string | undefined;
  }[] = [];
  let encodedBytes = 0;
  for (const document of documents) {
    const documentName = splitDocFilename(document.path).name;
    const writerEpoch =
      writer?.paths.get(documentName) === document.path &&
      document.docName === documentName &&
      isSupportedDocFile(document.path) &&
      !isSystemDoc(documentName) &&
      !isTextOnlyDoc(deps.docExtensions, documentName)
        ? document.baseVersion.epoch
        : undefined;
    const staged = await stagedUpdate(
      deps.docExtensions,
      (name, into, at) => persistence.replayStoredState(name, into, at),
      document,
      deps.maxDocBytes,
      request.connection?.id,
      writerEpoch === undefined ? applyFastDiff : applySourceEdits,
    );
    if ('refusal' in staged) return refused(staged.refusal);
    const { update } = staged;
    encodedBytes += update.byteLength;
    if (encodedBytes > MAX_DOCUMENT_STATE_BYTES)
      return refused(refusalOf('staged-too-large', 'commit', document.path));
    preparedWrites.push({ documentName, document, update, writerEpoch });
  }
  const admission = deps.admission;
  const admissionKeys = () =>
    admission === undefined
      ? []
      : stagedAdmissionKeys(deps.docExtensions, admission, changes, renames, request.expectedHeads);
  const firstPath = stagedDocPaths(changes).values().next().value ?? '';
  const commitAdmitted = (owner: AdmissionOwner | undefined) =>
    deps.runExecCommit(async (plan): Promise<StagedCommitOutcome> => {
      if (owner && !admissionKeys().every((key) => owner.covers(key)))
        throw new StagedAdmissionSetChanged();
      if (!plan.ok) return planRefusal(plan, changes);

      const writes: StagedDocumentWrite[] = [];
      for (const { documentName, document, update, writerEpoch } of preparedWrites) {
        const { docName } = document;
        const residentWriter =
          writerEpoch === undefined
            ? undefined
            : writer?.sessions.bindStagedWriter(
                documentName,
                writerEpoch,
                writer.id,
                request.writerIdentity,
              );
        if (residentWriter) {
          writes.push({ documentName, update, flash: request.flash, residentWriter });
          continue;
        }
        const live = await residents.open(documentName);
        writes.push({
          documentName,
          update:
            live && stagedPathIsTextOnly(deps.docExtensions, document.path)
              ? withClearedStaleFragment(live, update)
              : withDerivedFragment(
                  live,
                  update,
                  docName === undefined ? undefined : persistence.unwrittenEmptyPageSeed?.(docName),
                ),
          ...(request.flash === undefined ? {} : { flash: request.flash }),
        });
      }
      const written = new Set(writes.map((write) => write.documentName));
      for (const rename of catalog.renamedDocs) {
        const documentName = splitDocFilename(rename.to).name;
        if (
          written.has(documentName) ||
          !pageBecomesTextOnly(deps.docExtensions, rename.from, rename.to)
        )
          continue;
        const staged = new Y.Doc();
        try {
          let replayed: StoredStateReplay;
          try {
            replayed = await persistence.replayStoredState(rename.from, staged);
          } catch (error) {
            log.warn(
              {
                err: error,
                connectionId: request.connection?.id,
                docName: rename.from,
                op: 'commit',
                path: rename.to,
              },
              'exec could not read the store',
            );
            return refused(refusalOf('read-failed', 'commit', rename.to));
          }
          if (!replayed.ok) return refused(baseRefusal(replayed, rename.to));
          const source = staged.getText('source').toString();
          writes.push({ documentName, update: stageTextOnlyContentInto(staged, source) });
        } finally {
          staged.destroy();
        }
      }
      authority?.assertCurrent();
      if (mutating && request.flash !== undefined && changes.documents.length > 0) {
        if (writer !== undefined)
          deps.connectionPresence?.linkPresence(request.flash.agentId, writer.id);
        if (request.keepaliveId !== undefined)
          deps.connectionPresence?.recordConnectionPresence(
            request.keepaliveId,
            request.flash.agentId,
          );
      }
      if (mutating) request.onAuthorizedWrite?.();
      let outcome: Awaited<ReturnType<typeof persistence.commitStagedWrites>>;
      try {
        outcome = await persistence.commitStagedWrites({
          writes,
          authority,
          attribution,
          command,
          stdinDigest: request.stdinDigest,
          residentDocument: residents.open,
          ...(writer === undefined
            ? {}
            : {
                onUncaptured: (name, document) => {
                  if (writer.paths.has(name))
                    writer.sessions.markUncapturedWrite(name, writer.id, document);
                },
                reserveResidentWriters: (residentWriters) =>
                  writer.sessions.reserveStagedPublications(
                    residentWriters.map(({ documentName }) => documentName),
                    writer.id,
                    request.keepaliveId,
                    request.flash?.agentId,
                  ),
              }),
          duplicateSince: request.duplicateSince,
          expectedHeads: request.expectedHeads,
          catalog: mutating
            ? { sql: (conn) => plan.sql(conn as never), lineage: plan.docIds }
            : undefined,
          ...(catalog.renamedAssets.length === 0
            ? {}
            : {
                linkRewrite: {
                  rewritten: documents.map((document) => ({
                    documentName: splitDocFilename(document.path).name,
                    markdown: document.text,
                    baseVersion: document.baseVersion,
                  })),
                },
              }),
        });
      } catch (error) {
        const changed =
          error instanceof StagedTargetChangedError
            ? preparedWrites.find((write) => write.documentName === error.documentName)
            : undefined;
        if (changed === undefined) throw error;
        return {
          kind: 'refused' as const,
          refusal: refusalOf('brain-changed', 'commit', changed.document.path),
        };
      }
      if (outcome.kind === 'duplicate') return outcome;
      const { agentCreates } = deps;
      const { suppliedWriterId } = request;
      if (agentCreates !== undefined && suppliedWriterId !== undefined) {
        const createdPages = new Set(
          [
            ...createdDocuments
              .filter((document) => document.text !== '')
              .map((document) => document.path),
            ...(request.publishedPages ?? []),
          ].map((path) => splitDocFilename(path).name),
        );
        for (const [name, { id }] of plan.docIds)
          if (createdPages.has(name)) agentCreates.recordAgentCreate(id, suppliedWriterId);
      }

      const { connection } = request;
      connection?.views.remember(
        connection.id,
        outcome.committed.map(({ documentName, version }) => ({ docName: documentName, version })),
      );
      await afterCommit(async () => {
        const settlement = plan.settle();
        await plan.repair?.();
        await fileOps.settleExecCommit?.({
          deleted: [...settlement.deletedDocs, ...settlement.removedDocs],
          renamed: [...renames, ...settlement.movedDocs].map(({ from, to }) => {
            const moved = plan.docIds.get(to);
            return moved === undefined
              ? { from, to }
              : { from, to, id: moved.id, epoch: moved.epoch };
          }),
          created: created.map((entry) => entry.name),
          changedFolders: [
            ...catalog.createdFolders,
            ...catalog.deletedFolders,
            ...catalog.renamedFolders.flatMap((rename) => [rename.from, rename.to]),
          ],
          changedAssets: [
            ...catalog.renamedAssets.flatMap((rename) => [rename.from, rename.to]),
            ...catalog.createdAssets.map((copy) => copy.to),
            ...files.map((file) => file.path),
            ...catalog.deletedAssets,
          ],
          changedSymlinks: [
            ...(catalog.removedSymlinks ?? []),
            ...(catalog.renamedSymlinks ?? []).flatMap((rename) => [rename.from, rename.to]),
            ...(catalog.createdSymlinks ?? []).map((created) => created.path),
          ],
          written: outcome.committed.map((entry) => entry.documentName),
        });
        await unloadResidents(residents, outcome.unsettled);
      });
      return { kind: 'committed', committed: outcome.committed, docIds: plan.docIds };
    }, catalogRequest);
  const commitAndRelink = async (): Promise<StagedCommitOutcome> => {
    const result = await admitStagedCommit(admission, admissionKeys, commitAdmitted, firstPath);
    if (result.kind !== 'committed' || !relink || !fileOps.rewriteRenameReferences) return result;
    if (notRewritten !== undefined) return { ...result, links: linksNotRewritten(notRewritten) };
    const links = await fileOps.rewriteRenameReferences(
      moves,
      renamedAssets(),
      renamedFolders(),
      attribution,
      new Set(documents.map((document) => splitDocFilename(document.path).name)),
      authority,
      writer &&
        ((name, document) => writer.sessions.markUncapturedWrite(name, writer.id, document)),
    );
    return { ...result, links };
  };
  return withLinkRenameWindow(
    relink && notRewritten === undefined ? persistence.linkRenameWindows : undefined,
    commitAndRelink,
  );
}

async function afterCommit(work: () => Promise<void>): Promise<void> {
  try {
    await work();
  } catch (error) {
    log.warn(
      { err: error },
      'the command committed, but settling open documents and the file tree afterwards failed',
    );
  }
}
