import {
  documentSourceBytes,
  growsPastPageLine,
  SUPPORTED_DOC_EXTENSIONS,
} from '@inkeep/openknowledge-core';
import { type DocumentPath, storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { applyFastDiff } from '@inkeep/openknowledge-core/rename-links';
import type {
  LinksNotRewrittenReason,
  SkippedLinkPage,
  SkippedLinkPageReason,
} from '@inkeep/openknowledge-core/schemas/api';
import { resolveWikiLinkTargetPath } from '@inkeep/openknowledge-core/utils/wiki-link-resolve';
import * as Y from 'yjs';
import {
  type BrainActionAuthority,
  MissingBrainActionAuthorityError,
  recordBrainActionAuthority,
} from '../brain-action-authority.ts';
import { isLinkSourceExcludedDoc, isReservedForUserTree } from '../cc1-broadcast.ts';
import { wikiLinkStem } from '../doc-extensions.ts';
import {
  type AdmissionRefusalReason,
  DocumentAdmissionRefusedError,
} from '../document-admission.ts';
import { classifyStorageFailureCode, storageFailureCode } from '../fs-errno.ts';
import { linkIndexKeysFor } from '../link-index.ts';
import { applyRenameMap } from '../managed-rename-map.ts';
import {
  type AssetMoveCatalogStage,
  assetPathsBeforeMoves,
  createAssetMoveRewriteContext,
  createWikiRenameContext,
  folderLinkDestinations,
  foldersMovedWith,
  type RenameRewriteResult,
  rewriteAssetLinksForMoves,
  type WikiRenameContext,
} from '../managed-rename-rewrite.ts';
import type { RenamedAssetMapping, RenamedFolderMapping } from '../rename-mappings.ts';
import { documentPathOfRoom } from '../room-name.ts';
import { getLogger } from '../runtime-logger.ts';
import { STAGED_SOURCE_ORIGIN } from '../staged-write-origin.ts';
import { foldCatalogName } from '../storage/asset-naming-policy.ts';
import { LinkCandidatesOverCapError } from '../storage/document-corpus-read-service.ts';
import {
  AgentWriteRefusedError,
  type CappedStoredHeads,
  type CollaborationPersistence,
  type DocMutationAttribution,
  type DocRegistry,
  type DocRenameMapping,
  type DocRenameRequest,
  RENAME_CANDIDATE_BYTE_BUDGET,
  type RenameCandidateReader,
  type RenameCandidates,
  type StagedDocumentWrite,
  type StagedWritesCommit,
  type StagedWritesOutcome,
  StaleStagedWriteError,
  StorageFullRefusedError,
  type StoredHeadEntry,
  type StoredHeadsCap,
  type StoredHeadVersion,
  type StoredStateReplay,
  type UnsettledResident,
  WRITE_LEASE_LOST_ERROR_NAME,
} from '../storage/providers.ts';
import { captureTransactionUpdate } from '../transaction-update.ts';
import { catalogTextDocumentNames, storeFolderGraphTargets } from '../write-advisory-links.ts';

const log = getLogger('services:store-rename-references');

export const LINK_REWRITE_CHUNK_PAGES = 64;
const STALE_PAGE_ATTEMPTS = 4;
const LOGGED_MOVES_LIMIT = 10;

const TEXT_BUDGET = `${RENAME_CANDIDATE_BYTE_BUDGET / (1024 * 1024)} MiB`;

interface RewrittenStoreDocument {
  documentPath: DocumentPath;
  rewrites: number;
}

interface SkippedRewritePage {
  readonly documentPath: DocumentPath;
  readonly reason: SkippedLinkPageReason;
}

export type LinkRewriteStop =
  | {
      readonly reason: Extract<
        LinksNotRewrittenReason,
        'too_many_linking_documents' | 'too_much_linking_text'
      >;
      readonly cap: number;
    }
  | {
      readonly reason: Extract<LinksNotRewrittenReason, 'access_refused'>;
      readonly refusal: unknown;
    }
  | {
      readonly reason: Extract<
        LinksNotRewrittenReason,
        'storage_full' | 'storage_refused' | 'failed'
      >;
      readonly message: string;
    };

export interface LinkRewriteReport {
  readonly rewritten: readonly RewrittenStoreDocument[];
  readonly skipped: readonly SkippedRewritePage[];
  readonly notRewritten?: LinkRewriteStop;
}

const NO_LINK_REWRITES: LinkRewriteReport = { rewritten: [], skipped: [] };

export function linksNotRewritten(notRewritten: LinkRewriteStop): LinkRewriteReport {
  return { rewritten: [], skipped: [], notRewritten };
}

export function linksNotRewrittenClause(notRewritten: LinkRewriteStop): string {
  switch (notRewritten.reason) {
    case 'too_many_linking_documents':
      return `the move would need to update links in more than the limit of ${notRewritten.cap.toLocaleString('en-US')} documents`;
    case 'too_much_linking_text':
      return `the move would need to update links in documents holding more than the limit of ${TEXT_BUDGET} of text`;
    case 'storage_full':
      return 'the brain has run out of storage space';
    case 'storage_refused':
      return 'storage stopped accepting writes for the brain';
    case 'access_refused':
      return 'your brain access could not be confirmed while the links were being rewritten';
    case 'failed':
      return 'rewriting the links failed';
  }
}

export function linksNotRewrittenSentence(notRewritten: LinkRewriteStop): string {
  const clause = linksNotRewrittenClause(notRewritten);
  return `${clause.charAt(0).toUpperCase()}${clause.slice(1)}.`;
}

export const SKIPPED_LINK_PAGE_DESCRIPTIONS: Readonly<Record<SkippedLinkPage['reason'], string>> = {
  unreadable: 'the document could not be read',
  changing: 'the document kept changing while the move ran',
  too_large: 'the rewrite would take the document past the document size limit',
  conflict: 'the document is in conflict',
  rewrite_failed: "updating the document's links failed",
};

type StoreRenameAdmissionCap =
  | {
      readonly linkCandidateCap: number;
      readonly readStoredHeadsCapped: (cap: StoredHeadsCap) => Promise<CappedStoredHeads>;
    }
  | {
      readonly linkCandidateCap?: undefined;
      readonly readStoredHeadsCapped?: never;
    };

type RenameCommitStage = AssetMoveCatalogStage;

type RenameMove<R = DocRenameRequest> = R extends DocRenameRequest
  ? Pick<R, 'scope' | 'from' | 'to'>
  : never;

export interface RenameReferenceTally {
  readonly requests: readonly RenameMove[];
}

export interface RenameCandidateBudget {
  readonly pages: number;
  readonly bytes: number;
}

export type RenameCandidateSources = StoreRenameAdmissionCap & {
  readonly fencedCandidates?: RenameCandidateReader;
  readonly renameBudget?: RenameCandidateBudget;
};

type CandidateHeadReads = RenameCandidateSources & {
  readonly readStoredHeads: () => Promise<readonly StoredHeadEntry[]>;
};

export type StoreRenameReferenceDeps = CandidateHeadReads & {
  readonly documents: ReadonlyMap<string, Y.Doc>;
  readonly documentNames: () => Iterable<DocumentPath>;
  readonly filePaths: () => readonly string[];
  readonly textDocumentNames: () => readonly DocumentPath[];
  readonly replayStoredState: (name: DocumentPath, into: Y.Doc) => Promise<StoredStateReplay>;
  readonly commitStagedWrites: (commit: StagedWritesCommit) => Promise<StagedWritesOutcome>;
  readonly unloadResidents: (unsettled: readonly UnsettledResident[]) => Promise<void>;
  readonly admit?: (names: readonly DocumentPath[]) => Promise<{ finish(): Promise<void> }>;
  readonly pageGrowthLimit?: number;
  readonly rewritesPage?: (name: DocumentPath) => boolean;
};

export interface StoreRenameReferenceSources {
  readonly docRegistry: Pick<DocRegistry, 'list' | 'folderGraph' | 'catalogSnapshot'>;
  readonly persistence: Pick<
    CollaborationPersistence,
    'readStoredHeads' | 'replayStoredState' | 'commitStagedWrites' | 'pageGrowthLimit'
  >;
  readonly documents: ReadonlyMap<string, Y.Doc>;
  readonly candidates: RenameCandidateSources;
  readonly unloadResidents: StoreRenameReferenceDeps['unloadResidents'];
  readonly admit?: StoreRenameReferenceDeps['admit'];
  readonly rewritesPage?: StoreRenameReferenceDeps['rewritesPage'];
}

export function storeRenameReferenceDeps(
  sources: StoreRenameReferenceSources,
): StoreRenameReferenceDeps | undefined {
  const { docRegistry: registry, persistence } = sources;
  const { commitStagedWrites, replayStoredState, pageGrowthLimit } = persistence;
  if (commitStagedWrites === undefined || replayStoredState === undefined) return undefined;
  return {
    ...sources.candidates,
    documents: sources.documents,
    documentNames: () => registry.list(),
    filePaths: () => storeFolderGraphTargets(registry.folderGraph()).files,
    textDocumentNames: () => catalogTextDocumentNames(registry),
    readStoredHeads: () => persistence.readStoredHeads(),
    replayStoredState: (name, into) => replayStoredState.call(persistence, name, into),
    commitStagedWrites,
    unloadResidents: sources.unloadResidents,
    ...(sources.admit === undefined ? {} : { admit: sources.admit }),
    ...(pageGrowthLimit === undefined ? {} : { pageGrowthLimit }),
    ...(sources.rewritesPage === undefined ? {} : { rewritesPage: sources.rewritesPage }),
  };
}

interface PreparedRenameWrite extends StagedDocumentWrite {
  readonly rewrites: number;
  readonly markdown: string;
  readonly version: StoredHeadVersion;
  readonly resident: { readonly document: Y.Doc; readonly state: Uint8Array } | undefined;
}

function equalState(left: Uint8Array, right: Uint8Array): boolean {
  return left.length === right.length && left.every((byte, index) => byte === right[index]);
}

function folderMoves(renamedFolders: readonly RenamedFolderMapping[]): Map<string, string> {
  return new Map(renamedFolders.map(({ fromFolder, toFolder }) => [fromFolder, toFolder]));
}

function movedPaths(
  documentPaths: Iterable<string>,
  renamedAssets: readonly RenamedAssetMapping[],
): string[] {
  return [...documentPaths, ...renamedAssets.map(({ fromPath }) => fromPath)];
}

export type ReferenceRewriter = (
  content: string,
  previousName: string,
  name: string,
) => RenameRewriteResult;

export function referenceRewriter(
  wikiContext: WikiRenameContext,
  renamedAssets: readonly RenamedAssetMapping[],
  renamedFolders: readonly RenamedFolderMapping[],
  filePaths: readonly string[],
  textDocuments: ReadonlySet<string> = new Set(),
): ReferenceRewriter {
  const moves = new Map(renamedAssets.map(({ fromPath, toPath }) => [fromPath, toPath]));
  const storedFiles = new Set([...filePaths, ...moves.keys()].map(foldCatalogName));
  const pageRenames = new Map<string, string>();
  for (const [from, to] of wikiContext.renames) {
    if (!textDocuments.has(from)) {
      pageRenames.set(from, to);
      continue;
    }
    const linkText = wikiLinkStem(from);
    moves.set(from, to);
    moves.set(linkText, to);
    for (const suffix of SUPPORTED_DOC_EXTENSIONS) {
      const pageForm = `${linkText}${suffix}`;
      const owner = resolveWikiLinkTargetPath(pageForm, wikiContext.before);
      if (
        pageForm !== from &&
        !storedFiles.has(foldCatalogName(pageForm)) &&
        (owner === undefined || owner === from)
      ) {
        moves.set(pageForm, to);
      }
    }
  }
  const context = createAssetMoveRewriteContext(moves, [
    ...new Set([...filePaths, ...textDocuments, ...moves.keys()]),
  ]);
  const pageContext =
    textDocuments.size === 0
      ? wikiContext
      : createWikiRenameContext(
          [...wikiContext.before.pages].filter((name) => !textDocuments.has(name)),
          pageRenames,
        );
  const folders = folderLinkDestinations(
    folderMoves(renamedFolders),
    movedPaths(wikiContext.renames.keys(), renamedAssets),
    pageContext,
  );
  return (content, previousName, name) => {
    const links = applyRenameMap(content, previousName, pageContext, moves, folders, name);
    const assets = rewriteAssetLinksForMoves(
      links.markdown,
      { from: name, to: name, wikiFrom: previousName },
      context,
    );
    return assets.markdown === content
      ? { markdown: content, rewrites: 0 }
      : { markdown: assets.markdown, rewrites: links.rewrites + assets.rewrites };
  };
}

type PageStage =
  | { readonly kind: 'staged'; readonly write: PreparedRenameWrite }
  | { readonly kind: 'unchanged' }
  | { readonly kind: 'skipped'; readonly skip: SkippedRewritePage }
  | { readonly kind: 'stopped'; readonly stop: LinkRewriteStop; readonly error: unknown };

function skipPage(
  name: DocumentPath,
  reason: SkippedLinkPageReason,
  detail: Readonly<Record<string, unknown>> = {},
): SkippedRewritePage {
  log.warn(
    { documentPath: name, reason, ...detail },
    'a rename skipped a linking page whose links could not be rewritten',
  );
  return { documentPath: name, reason };
}

function skippedPage(
  name: DocumentPath,
  reason: SkippedLinkPageReason,
  detail?: Readonly<Record<string, unknown>>,
): PageStage {
  return { kind: 'skipped', skip: skipPage(name, reason, detail) };
}

type PageStageDeps = Pick<
  StoreRenameReferenceDeps,
  'documents' | 'replayStoredState' | 'pageGrowthLimit' | 'rewritesPage'
>;

type PageRewrite = (content: string, name: DocumentPath) => RenameRewriteResult;

async function stagePageRewrite(
  deps: PageStageDeps,
  name: DocumentPath,
  content: string | undefined,
  rewrite: PageRewrite,
): Promise<PageStage> {
  if (!rewritesReferencesIn(deps, name)) return { kind: 'unchanged' };
  try {
    return await preparePageRewrite(deps, name, content, rewrite);
  } catch (error) {
    return skippedPage(name, 'rewrite_failed', { err: error });
  }
}

async function preparePageRewrite(
  deps: PageStageDeps,
  name: DocumentPath,
  content: string | undefined,
  rewrite: PageRewrite,
): Promise<PageStage> {
  if (content !== undefined && rewrite(content, name).rewrites === 0) return { kind: 'unchanged' };
  const scratch = new Y.Doc();
  try {
    let replayed: StoredStateReplay;
    try {
      replayed = await deps.replayStoredState(name, scratch);
    } catch (error) {
      const stop = storageOutageStop(error);
      if (stop !== undefined) return { kind: 'stopped', stop, error };
      return skippedPage(name, 'unreadable', { err: error });
    }
    if (!replayed.ok) {
      if (replayed.reason === 'not-found') return { kind: 'unchanged' };
      return skippedPage(name, 'unreadable', { read: replayed.reason, cause: replayed.cause });
    }
    const document = deps.documents.get(name);
    const resident =
      document === undefined ? undefined : { document, state: Y.encodeStateAsUpdate(document) };
    if (resident !== undefined) Y.applyUpdate(scratch, resident.state);
    const source = scratch.getText('source');
    const before = source.toString();
    const rewritten = rewrite(before, name);
    if (rewritten.rewrites === 0) return { kind: 'unchanged' };
    if (growsPastLine(deps.pageGrowthLimit, name, before, rewritten.markdown))
      return skippedPage(name, 'too_large');
    const update = captureTransactionUpdate(scratch, () =>
      scratch.transact(() => {
        applyFastDiff(source, before, rewritten.markdown);
      }, STAGED_SOURCE_ORIGIN),
    );
    return {
      kind: 'staged',
      write: {
        documentName: name,
        version: replayed.version,
        resident,
        update,
        rewrites: rewritten.rewrites,
        markdown: rewritten.markdown,
      },
    };
  } finally {
    scratch.destroy();
  }
}

function growsPastLine(
  line: number | undefined,
  name: DocumentPath,
  before: string,
  after: string,
): boolean {
  if (line === undefined || isReservedForUserTree(name)) return false;
  return growsPastPageLine(documentSourceBytes(before), documentSourceBytes(after), line);
}

interface RenameScope {
  readonly renameMap: ReadonlyMap<DocumentPath, DocumentPath>;
  readonly movedDocs: readonly DocumentPath[];
  readonly renamedAssets: readonly RenamedAssetMapping[];
  readonly renamedFolders: readonly RenamedFolderMapping[];
}

function pageKeys(name: string): string[] {
  return linkIndexKeysFor(name, { blankKey: 'when-linkable' });
}

function linkTextRenames(renameMap: ReadonlyMap<DocumentPath, DocumentPath>): Map<string, string> {
  return new Map([...renameMap].map(([from, to]) => [wikiLinkStem(from), wikiLinkStem(to)]));
}

function renameCandidateKeys(
  pageRenames: ReadonlyMap<DocumentPath, DocumentPath>,
  renamedAssets: readonly RenamedAssetMapping[],
  renamedFolders: readonly RenamedFolderMapping[],
): string[] {
  const renameMap = linkTextRenames(pageRenames);
  const keys = new Set<string>();
  for (const [from, to] of pageRenames) {
    if (from === to) continue;
    for (const name of [wikiLinkStem(from), wikiLinkStem(to)])
      for (const key of pageKeys(name)) keys.add(key);
  }
  for (const { fromPath, toPath } of renamedAssets)
    for (const path of [fromPath, toPath]) for (const key of pageKeys(path)) keys.add(key);
  const folders = foldersMovedWith(
    folderMoves(renamedFolders),
    movedPaths(renameMap.keys(), renamedAssets),
  );
  for (const move of folders)
    for (const path of move) for (const key of pageKeys(path)) keys.add(key);
  return [...keys];
}

function candidateBudgetRefusal(
  found: Extract<RenameCandidates, { linkIndex: 'complete' }>,
  budget: RenameCandidateBudget,
  stage: RenameCommitStage,
): LinkCandidatesOverCapError | undefined {
  const referrerBytes = found.referrers.bytes ?? Number.POSITIVE_INFINITY;
  const unindexedBytes = found.unindexed.bytes ?? Number.POSITIVE_INFINITY;
  if (found.referrers.docs > budget.pages)
    return new LinkCandidatesOverCapError('linking-pages', budget.pages);
  if (referrerBytes > budget.bytes)
    return new LinkCandidatesOverCapError('linking-bytes', budget.pages);
  const pagesOver = found.referrers.docs + found.unindexed.docs > budget.pages;
  const bytesOver = referrerBytes + unindexedBytes > budget.bytes;
  if (!pagesOver && !bytesOver) return undefined;
  if (stage === 'before-commit')
    return new LinkCandidatesOverCapError('unindexed-pages', budget.pages);
  return new LinkCandidatesOverCapError(
    pagesOver ? 'linking-pages' : 'linking-bytes',
    budget.pages,
  );
}

function notRewrittenOf(refusal: LinkCandidatesOverCapError): LinkRewriteStop {
  return {
    reason:
      refusal.counted === 'linking-bytes' ? 'too_much_linking_text' : 'too_many_linking_documents',
    cap: refusal.cap,
  };
}

type CandidateTally =
  | { readonly kind: 'ready'; readonly pages: AsyncIterable<readonly StoredHeadEntry[]> }
  | { readonly kind: 'over'; readonly refusal: LinkCandidatesOverCapError }
  | { readonly kind: 'not-ready'; readonly refusal: LinkCandidatesOverCapError };

async function tallyFencedCandidates(
  reader: RenameCandidateReader,
  budget: RenameCandidateBudget,
  scope: RenameScope,
  stage: RenameCommitStage,
): Promise<CandidateTally> {
  const pageBudget = budget.pages;
  const found = await reader({
    keys: renameCandidateKeys(scope.renameMap, scope.renamedAssets, scope.renamedFolders),
    movedDocs: scope.movedDocs,
    stage,
    maxDocs: pageBudget,
  });
  if (found.linkIndex === 'incomplete') {
    log.info(
      { stage, outcome: 'link-index-incomplete', condition: found.condition, retryable: true },
      'rename candidates read',
    );
    return {
      kind: 'not-ready',
      refusal: new LinkCandidatesOverCapError('link-index-incomplete', pageBudget),
    };
  }
  const refusal = candidateBudgetRefusal(found, budget, stage);
  log.info(
    {
      stage,
      outcome: refusal?.counted ?? 'within-budget',
      ...(refusal === undefined ? {} : { retryable: refusal.retryable }),
      referrerDocs: found.referrers.docs,
      ...(found.referrers.bytes === undefined ? {} : { referrerBytes: found.referrers.bytes }),
      unindexedDocs: found.unindexed.docs,
      ...(found.unindexed.bytes === undefined ? {} : { unindexedBytes: found.unindexed.bytes }),
    },
    'rename candidates read',
  );
  if (refusal === undefined) return { kind: 'ready', pages: found.read() };
  return { kind: refusal.retryable ? 'not-ready' : 'over', refusal };
}

async function* singleBatch(
  heads: () => Promise<readonly StoredHeadEntry[]>,
): AsyncIterable<readonly StoredHeadEntry[]> {
  yield await heads();
}

async function tallyCandidates(
  deps: CandidateHeadReads,
  scope: RenameScope,
  stage: RenameCommitStage,
): Promise<CandidateTally> {
  if (deps.fencedCandidates)
    return tallyFencedCandidates(
      deps.fencedCandidates,
      deps.renameBudget ?? {
        pages: deps.linkCandidateCap ?? Number.POSITIVE_INFINITY,
        bytes: RENAME_CANDIDATE_BYTE_BUDGET,
      },
      scope,
      stage,
    );
  if (stage === 'after-commit' || deps.linkCandidateCap === undefined)
    return { kind: 'ready', pages: singleBatch(deps.readStoredHeads) };
  const read = await deps.readStoredHeadsCapped({ limit: deps.linkCandidateCap });
  if (read.truncated)
    return {
      kind: 'over',
      refusal: new LinkCandidatesOverCapError('whole-project', deps.linkCandidateCap),
    };
  return { kind: 'ready', pages: singleBatch(async () => read.heads) };
}

function rewritesReferencesIn(
  deps: Pick<StoreRenameReferenceDeps, 'rewritesPage'>,
  name: DocumentPath,
): boolean {
  return !isLinkSourceExcludedDoc(name) && deps.rewritesPage?.(name) !== false;
}

function residentPages(
  deps: Pick<StoreRenameReferenceDeps, 'documents' | 'rewritesPage'>,
): Map<DocumentPath, string> {
  const residents = new Map<DocumentPath, string>();
  for (const [roomName, document] of deps.documents) {
    const name = documentPathOfRoom(roomName);
    if (name !== undefined && rewritesReferencesIn(deps, name))
      residents.set(name, document.getText('source').toString());
  }
  return residents;
}

function movedAway(
  renameMap: ReadonlyMap<DocumentPath, DocumentPath>,
  name: DocumentPath,
): boolean {
  const to = renameMap.get(name);
  return to !== undefined && to !== name;
}

export async function tallyStoreRenameReferences(
  deps: CandidateHeadReads & Pick<StoreRenameReferenceDeps, 'documentNames'>,
  input: RenameReferenceTally,
  renamedAssets: readonly RenamedAssetMapping[],
  renamedFolders: readonly RenamedFolderMapping[],
): Promise<LinkRewriteStop | undefined> {
  const renameMap = new Map<DocumentPath, DocumentPath>();
  for (const request of input.requests)
    if (request.scope === 'doc') renameMap.set(request.from, request.to);
    else
      for (const name of deps.documentNames())
        if (name.startsWith(`${request.from}/`))
          renameMap.set(
            name,
            storedDocumentPath(`${request.to}${name.slice(request.from.length)}`),
          );
  const scope: RenameScope = {
    renameMap,
    movedDocs: [...renameMap].filter(([from, to]) => from !== to).map(([from]) => from),
    renamedAssets,
    renamedFolders,
  };
  const tally = await tallyCandidates(deps, scope, 'before-commit');
  if (tally.kind === 'not-ready') throw tally.refusal;
  return tally.kind === 'over' ? notRewrittenOf(tally.refusal) : undefined;
}

export type PageFailureVerdict =
  | { readonly kind: 'skip'; readonly reason: SkippedLinkPageReason }
  | { readonly kind: 'retry' }
  | { readonly kind: 'stop'; readonly stop: LinkRewriteStop };

const ADMISSION_REFUSAL_VERDICTS: Readonly<Record<AdmissionRefusalReason, PageFailureVerdict>> = {
  busy: { kind: 'skip', reason: 'changing' },
  dirty: { kind: 'retry' },
  'resident-changed': { kind: 'retry' },
  'recovery-required': { kind: 'skip', reason: 'unreadable' },
  unavailable: { kind: 'skip', reason: 'unreadable' },
};

const DATABASE_FULL_MESSAGE = /database or disk is full/i;
const DATABASE_CLOSED_MESSAGE = /database connection is not open/i;

type StorageOutage = Extract<LinksNotRewrittenReason, 'storage_full' | 'storage_refused'>;

function storageOutageOf(error: unknown): StorageOutage | undefined {
  const code = storageFailureCode(error);
  if (code !== undefined) {
    const failure = classifyStorageFailureCode(code);
    if (failure === 'full') return 'storage_full';
    if (failure === 'busy' || code === 'SQLITE_ABORT') return 'storage_refused';
  }
  if (!(error instanceof Error)) return undefined;
  if (error.name === WRITE_LEASE_LOST_ERROR_NAME || DATABASE_CLOSED_MESSAGE.test(error.message))
    return 'storage_refused';
  return DATABASE_FULL_MESSAGE.test(error.message) ? 'storage_full' : undefined;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function storageOutageStop(error: unknown): LinkRewriteStop | undefined {
  const outage = storageOutageOf(error);
  return outage === undefined ? undefined : { reason: outage, message: messageOf(error) };
}

export function classifyPageFailure(
  error: unknown,
  isAccessRefusal: (error: unknown) => boolean = () => false,
): PageFailureVerdict {
  if (isAccessRefusal(error))
    return { kind: 'stop', stop: { reason: 'access_refused', refusal: error } };
  if (error instanceof StaleStagedWriteError) return { kind: 'retry' };
  if (error instanceof DocumentAdmissionRefusedError)
    return ADMISSION_REFUSAL_VERDICTS[error.reason];
  if (
    error instanceof StorageFullRefusedError ||
    (error instanceof AgentWriteRefusedError && error.reason === 'project-storage-full')
  )
    return { kind: 'stop', stop: { reason: 'storage_full', message: error.message } };
  const outage = storageOutageStop(error);
  if (outage !== undefined) return { kind: 'stop', stop: outage };
  if (error instanceof MissingBrainActionAuthorityError)
    return { kind: 'stop', stop: { reason: 'failed', message: error.message } };
  return { kind: 'skip', reason: 'rewrite_failed' };
}

interface RewriteProgress {
  readonly startedAt: number;
  readonly rewritten: RewrittenStoreDocument[];
  readonly skipped: SkippedRewritePage[];
  readonly unsettled: UnsettledResident[];
  notRewritten?: LinkRewriteStop;
  commits: number;
}

interface ChunkCommitter {
  readonly add: (write: PreparedRenameWrite) => Promise<void>;
  readonly flush: () => Promise<void>;
}

function chunkCommitter(
  deps: StoreRenameReferenceDeps,
  progress: RewriteProgress,
  commit: {
    readonly attribution: DocMutationAttribution;
    readonly authority: BrainActionAuthority | undefined;
    readonly isAccessRefusal: (error: unknown) => boolean;
    readonly movedDocs: readonly DocumentPath[];
    readonly mappings: readonly Pick<DocRenameMapping, 'from' | 'to'>[];
    readonly onUncaptured: StagedWritesCommit['onUncaptured'];
  },
  restage: (name: DocumentPath) => Promise<PageStage>,
): ChunkCommitter {
  let chunk: PreparedRenameWrite[] = [];
  const stopWith = (notRewritten: LinkRewriteStop, error: unknown) =>
    stopRewrite(progress, commit.mappings, notRewritten, error);
  const skipWith = (name: DocumentPath, reason: SkippedLinkPageReason, error: unknown) => {
    progress.skipped.push(skipPage(name, reason, { err: error }));
  };
  const commitPages = async (writes: readonly PreparedRenameWrite[]) => {
    const byName = new Map(writes.map((entry) => [entry.documentName, entry]));
    const owner = await deps.admit?.(writes.map(({ documentName }) => documentName));
    let result: StagedWritesOutcome;
    try {
      progress.commits += 1;
      result = await deps.commitStagedWrites({
        authority: commit.authority,
        writes: writes.map(({ documentName, update }) => ({ documentName, update })),
        expectedHeads: writes.map(({ documentName: name, version }) => ({ name, version })),
        validateResident: (name, document) => {
          const prepared = byName.get(name);
          if (
            prepared === undefined ||
            prepared.resident?.document !== document ||
            deps.documents.get(name) !== document
          )
            throw new StaleStagedWriteError();
          if (
            prepared.resident !== undefined &&
            !equalState(prepared.resident.state, Y.encodeStateAsUpdate(prepared.resident.document))
          )
            throw new StaleStagedWriteError();
        },
        attribution: commit.attribution,
        command: 'managed-rename-references',
        residentDocument: async (name) => deps.documents.get(name),
        ...(commit.onUncaptured === undefined ? {} : { onUncaptured: commit.onUncaptured }),
        linkRewrite: {
          rewritten: writes.map(({ documentName, markdown, version }) => ({
            documentName,
            markdown,
            baseVersion: version,
          })),
          moved: commit.movedDocs,
        },
      });
    } catch (error) {
      await releaseAdmission(owner);
      throw error;
    }
    for (const { documentName: documentPath, rewrites } of writes)
      progress.rewritten.push({ documentPath, rewrites });
    if (result.kind === 'committed') progress.unsettled.push(...result.unsettled);
    await releaseAdmission(owner);
  };
  const commitAlone = async (name: DocumentPath) => {
    for (let attempt = 1; ; attempt++) {
      const staged = await restage(name);
      if (staged.kind === 'unchanged') return;
      if (staged.kind === 'stopped') return stopWith(staged.stop, staged.error);
      if (staged.kind === 'skipped') {
        progress.skipped.push(staged.skip);
        return;
      }
      try {
        await commitPages([staged.write]);
        return;
      } catch (error) {
        const verdict = classifyPageFailure(error, commit.isAccessRefusal);
        switch (verdict.kind) {
          case 'stop':
            return stopWith(verdict.stop, error);
          case 'skip':
            return skipWith(name, verdict.reason, error);
          case 'retry':
            if (attempt >= STALE_PAGE_ATTEMPTS) {
              progress.skipped.push(skipPage(name, 'changing', { err: error, attempts: attempt }));
              return;
            }
            break;
          default: {
            const unhandled: never = verdict;
            return unhandled;
          }
        }
      }
    }
  };
  const commitChunk = async (writes: readonly PreparedRenameWrite[]) => {
    try {
      await commitPages(writes);
      return;
    } catch (error) {
      const verdict = classifyPageFailure(error, commit.isAccessRefusal);
      const alone = writes.length === 1 ? writes[0] : undefined;
      switch (verdict.kind) {
        case 'stop':
          return stopWith(verdict.stop, error);
        case 'skip':
          if (alone !== undefined && verdict.reason === 'changing')
            return skipWith(alone.documentName, 'changing', error);
          break;
        case 'retry':
          break;
        default: {
          const unhandled: never = verdict;
          return unhandled;
        }
      }
      log.warn(
        { err: error, chunkPages: writes.length },
        'a rename could not commit a chunk of linking pages together and retries them one by one',
      );
    }
    for (const { documentName } of writes) {
      if (progress.notRewritten !== undefined) return;
      await commitAlone(documentName);
    }
  };
  const flush = async () => {
    if (chunk.length === 0 || progress.notRewritten !== undefined) return;
    const writes = chunk;
    chunk = [];
    await commitChunk(writes);
  };
  return {
    add: async (write) => {
      chunk.push(write);
      if (chunk.length >= LINK_REWRITE_CHUNK_PAGES) await flush();
    },
    flush,
  };
}

function stopRewrite(
  progress: RewriteProgress,
  mappings: readonly Pick<DocRenameMapping, 'from' | 'to'>[],
  notRewritten: LinkRewriteStop,
  error: unknown,
): void {
  progress.notRewritten = notRewritten;
  log.warn(
    { err: error, ...rewriteOutcomeLog(progress, mappings) },
    'a rename stopped rewriting links to the moved pages',
  );
}

async function releaseAdmission(owner: { finish(): Promise<void> } | undefined): Promise<void> {
  try {
    await owner?.finish();
  } catch (error) {
    log.warn(
      { err: error },
      'a rename could not release its admission of the linking pages it committed',
    );
  }
}

async function unloadUnsettled(
  deps: Pick<StoreRenameReferenceDeps, 'unloadResidents'>,
  unsettled: readonly UnsettledResident[],
): Promise<void> {
  if (unsettled.length === 0) return;
  try {
    await deps.unloadResidents(unsettled);
  } catch (error) {
    log.warn(
      { err: error, unsettledPages: unsettled.length },
      'a rename rewrote links in open pages that could not be refreshed; they reload from the ledger',
    );
  }
}

function rewriteOutcomeLog(
  progress: RewriteProgress,
  mappings: readonly Pick<DocRenameMapping, 'from' | 'to'>[],
) {
  const skippedByReason: Partial<Record<SkippedLinkPageReason, number>> = {};
  for (const { reason } of progress.skipped)
    skippedByReason[reason] = (skippedByReason[reason] ?? 0) + 1;
  const moved = mappings.filter(({ from, to }) => from !== to);
  return {
    elapsedMs: Date.now() - progress.startedAt,
    movedPages: moved.length,
    moves: moved.slice(0, LOGGED_MOVES_LIMIT).map(({ from, to }) => ({ from, to })),
    rewrittenPages: progress.rewritten.length,
    skippedPages: progress.skipped.length,
    skippedByReason,
    unsettledPages: progress.unsettled.length,
    commits: progress.commits,
    ...(progress.notRewritten === undefined ? {} : { notRewritten: progress.notRewritten.reason }),
  };
}

export async function rewriteStoreRenameReferences(
  deps: StoreRenameReferenceDeps,
  mappings: readonly Pick<DocRenameMapping, 'from' | 'to'>[],
  renamedAssets: readonly RenamedAssetMapping[],
  renamedFolders: readonly RenamedFolderMapping[],
  attribution: DocMutationAttribution,
  authority: BrainActionAuthority | undefined,
  keepOwnLinks: ReadonlySet<DocumentPath> = new Set(),
  onUncaptured?: StagedWritesCommit['onUncaptured'],
): Promise<LinkRewriteReport> {
  const renameMap = new Map(mappings.map(({ from, to }) => [from, to]));
  if (
    ![...renameMap].some(([from, to]) => from !== to) &&
    renamedAssets.length === 0 &&
    renamedFolders.length === 0
  )
    return NO_LINK_REWRITES;
  const progress: RewriteProgress = {
    startedAt: Date.now(),
    rewritten: [],
    skipped: [],
    unsettled: [],
    commits: 0,
  };
  const report = (): LinkRewriteReport => ({
    rewritten: [...progress.rewritten].sort((a, b) => a.documentPath.localeCompare(b.documentPath)),
    skipped: [...progress.skipped].sort((a, b) => a.documentPath.localeCompare(b.documentPath)),
    ...(progress.notRewritten === undefined ? {} : { notRewritten: progress.notRewritten }),
  });
  try {
    const recorded = recordBrainActionAuthority(authority);
    const previousNames = new Map(mappings.map(({ from, to }) => [to, from]));
    const residents = residentPages(deps);
    for (const name of residents.keys()) if (movedAway(renameMap, name)) residents.delete(name);
    const wikiContext = createWikiRenameContext(
      new Set([
        ...[...deps.documentNames()].map((name) => previousNames.get(name) ?? name),
        ...renameMap.keys(),
      ]),
      renameMap,
    );
    const assetMoves = new Map(renamedAssets.map(({ fromPath, toPath }) => [fromPath, toPath]));
    const rewriteReferences = referenceRewriter(
      wikiContext,
      renamedAssets,
      renamedFolders,
      assetPathsBeforeMoves(assetMoves, deps.filePaths(), 'after-commit'),
      new Set(deps.textDocumentNames().map((name) => previousNames.get(name) ?? name)),
    );
    const rewrite = (content: string, name: DocumentPath) =>
      rewriteReferences(
        content,
        (!keepOwnLinks.has(name) && previousNames.get(name)) || name,
        name,
      );
    const scope: RenameScope = {
      renameMap,
      movedDocs: mappings.filter(({ from, to }) => from !== to).map(({ to }) => to),
      renamedAssets,
      renamedFolders,
    };
    const tally = await tallyCandidates(deps, scope, 'after-commit');
    if (tally.kind !== 'ready') {
      progress.notRewritten =
        tally.kind === 'over'
          ? notRewrittenOf(tally.refusal)
          : { reason: 'failed', message: tally.refusal.message };
      log.warn(rewriteOutcomeLog(progress, mappings), 'a rename rewrote no links');
      return report();
    }
    const committer = chunkCommitter(
      deps,
      progress,
      {
        attribution,
        authority: recorded.authority,
        isAccessRefusal: recorded.isRefusal,
        movedDocs: scope.movedDocs,
        mappings,
        onUncaptured,
      },
      (name) => stagePageRewrite(deps, name, undefined, rewrite),
    );
    const stopped = () => progress.notRewritten !== undefined;
    const stage = async (name: DocumentPath, content: string | undefined) => {
      const staged = await stagePageRewrite(deps, name, content, rewrite);
      if (staged.kind === 'staged') await committer.add(staged.write);
      else if (staged.kind === 'skipped') progress.skipped.push(staged.skip);
      else if (staged.kind === 'stopped')
        stopRewrite(progress, mappings, staged.stop, staged.error);
    };
    for await (const batch of tally.pages) {
      for (const head of batch) {
        if (stopped()) break;
        if (!residents.has(head.name)) await stage(head.name, head.content);
      }
      if (stopped()) break;
    }
    for (const [name, content] of residents) {
      if (stopped()) break;
      await stage(name, content);
    }
    await committer.flush();
    log.info(rewriteOutcomeLog(progress, mappings), 'a rename rewrote links to the moved pages');
    return report();
  } catch (error) {
    stopRewrite(
      progress,
      mappings,
      storageOutageStop(error) ?? { reason: 'failed', message: messageOf(error) },
      error,
    );
    return report();
  } finally {
    await unloadUnsettled(deps, progress.unsettled);
  }
}

export interface RenameReferencePreview {
  readonly candidates: readonly DocumentPath[];
  rewrite(content: string, name: DocumentPath): RenameRewriteResult;
}

export async function previewStoreRenameReferences(
  deps: CandidateHeadReads & {
    readonly documents: ReadonlyMap<string, Y.Doc>;
    readonly documentNames: () => Iterable<DocumentPath>;
    readonly filePaths: () => readonly string[];
    readonly textDocumentNames: () => readonly DocumentPath[];
  },
  mapping: Pick<DocRenameMapping, 'from' | 'to'>,
): Promise<RenameReferencePreview> {
  const heads = new Map<DocumentPath, string>();
  const scope: RenameScope = {
    renameMap: new Map([[mapping.from, mapping.to]]),
    movedDocs: [mapping.from],
    renamedAssets: [],
    renamedFolders: [],
  };
  const tally = await tallyCandidates(deps, scope, 'before-commit');
  if (tally.kind !== 'ready') throw tally.refusal;
  for await (const batch of tally.pages)
    for (const head of batch) heads.set(head.name, head.content);
  for (const [name, content] of residentPages(deps)) heads.set(name, content);
  const { renameMap } = scope;
  const rewriteReferences = referenceRewriter(
    createWikiRenameContext(new Set([...deps.documentNames(), ...renameMap.keys()]), renameMap),
    [],
    [],
    deps.filePaths(),
    new Set(deps.textDocumentNames()),
  );
  const rewrite = (content: string, name: DocumentPath) =>
    rewriteReferences(content, name, renameMap.get(name) ?? name);
  const candidates = [...heads]
    .filter(
      ([name, content]) => !isLinkSourceExcludedDoc(name) && rewrite(content, name).rewrites > 0,
    )
    .map(([name]) => name)
    .sort();
  return { candidates, rewrite };
}
