import type { Hocuspocus } from '@hocuspocus/server';
import {
  ASSET_RENAME_REFERENCE_CEILING,
  LINK_CANDIDATE_PAGE_CAP,
  type RewriteAssetLinksSkipReason,
} from '@inkeep/openknowledge-core';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { assetReferenceNeedles, mentionAssetReferences } from './asset-reference-candidates.ts';
import type { BrainActionAuthority } from './brain-action-authority.ts';
import type { BrainApplication } from './brain-application.ts';
import { admissiblePath } from './brain-document-name.ts';
import { reserveBrainEditDocument } from './brain-editing.ts';
import { COLD_DOCUMENT_WORK_COST, WARM_DOCUMENT_WORK_COST } from './brain-work-budget.ts';
import { composeAndWriteRawBody } from './bridge-intake.ts';
import { directoryScopeOf, isLinkSourceExcludedDoc } from './cc1-broadcast.ts';
import {
  assetPathsBeforeMoves,
  createAssetMoveRewriteContext,
  removeAssetCover,
  removeAssetReferences,
  rewriteAssetLinksForMoves,
} from './managed-rename-rewrite.ts';
import type { ManagedRenameRewrittenDoc, RenamedAssetMapping } from './rename-mappings.ts';
import { documentPathOfRoom } from './room-name.ts';
import { foldCatalogName } from './storage/asset-naming-policy.ts';
import {
  type DocumentCorpusReadService,
  LinkCandidatesOverCapError,
} from './storage/document-corpus-read-service.ts';
import {
  type AgentWriteAttribution,
  type CommittedPageRewrite,
  type DocRegistry,
  mentionMatcher,
} from './storage/providers.ts';
import { catalogTextDocumentNames, storeFolderGraphTargets } from './write-advisory-links.ts';

export class AssetRenameTooManyReferencesError extends Error {
  readonly referencingDocs: number;
  readonly ceiling: number;
  constructor(referencingDocs: number, ceiling: number) {
    super(
      `Renaming this asset would rewrite ${referencingDocs} documents, above the ${ceiling} allowed in one request.`,
    );
    this.name = 'AssetRenameTooManyReferencesError';
    this.referencingDocs = referencingDocs;
    this.ceiling = ceiling;
  }
}

interface LinkEditResult {
  readonly markdown: string;
  readonly rewrites: number;
}

type UnlinkedReason = Extract<RewriteAssetLinksSkipReason, 'already_linked' | 'not_linked'>;

type AssetLinkSkippedDoc<R extends UnlinkedReason = UnlinkedReason> = {
  readonly path: string;
  readonly reason: R | 'not_found';
};

interface LinkEdit<R extends UnlinkedReason = UnlinkedReason> {
  apply(markdown: string, documentPath: string): LinkEditResult;
  unlinked(markdown: string, documentPath: string): R;
}

interface PendingRewrite<R extends UnlinkedReason = UnlinkedReason> extends LinkEditResult {
  readonly documentPath: DocumentPath;
  readonly edit: LinkEdit<R>;
}

function renameEdit(
  renamedAssets: readonly RenamedAssetMapping[],
  filePaths: readonly string[],
): LinkEdit {
  const moves = new Map(renamedAssets.map(({ fromPath, toPath }) => [fromPath, toPath]));
  const forward = createAssetMoveRewriteContext(moves, filePaths);
  const reverse = createAssetMoveRewriteContext(
    new Map(renamedAssets.map(({ fromPath, toPath }) => [toPath, fromPath])),
    [...forward.wikiFilesAfter],
  );
  return {
    apply: (markdown, documentPath) =>
      rewriteAssetLinksForMoves(markdown, { from: documentPath, to: documentPath }, forward),
    unlinked: (markdown, documentPath) =>
      rewriteAssetLinksForMoves(markdown, { from: documentPath, to: documentPath }, reverse)
        .rewrites > 0
        ? 'already_linked'
        : 'not_linked',
  };
}

function removalEdit(assetPaths: readonly string[]): LinkEdit<'not_linked'> {
  return {
    apply(markdown, documentPath) {
      const body = removeAssetReferences(markdown, documentPath, assetPaths);
      const cover = removeAssetCover(body.markdown, assetPaths);
      return { markdown: cover.markdown, rewrites: body.rewrites + cover.rewrites };
    },
    unlinked: () => 'not_linked',
  };
}

function pendingEdit<R extends UnlinkedReason>(
  markdown: string,
  documentPath: DocumentPath,
  edit: LinkEdit<R>,
): PendingRewrite<R> {
  return { ...edit.apply(markdown, documentPath), documentPath, edit };
}

type FileCatalog = Pick<DocRegistry, 'folderGraph' | 'catalogSnapshot'>;

export function fileTargetsOf(registry: FileCatalog): readonly string[] {
  return [
    ...storeFolderGraphTargets(registry.folderGraph()).files,
    ...catalogTextDocumentNames(registry),
  ];
}

interface AssetReferenceCandidateSources {
  readonly documentCorpusReadService: Pick<DocumentCorpusReadService, 'readStoredHeadsMentioning'>;
  readonly hocuspocus: Pick<Hocuspocus, 'documents'>;
  readonly docRegistry: FileCatalog;
}

export function assetRenameMappings(
  fromPath: string,
  toPath: string,
): { fromPath: string; toPath: string }[] {
  return foldCatalogName(fromPath) === foldCatalogName(toPath) ? [] : [{ fromPath, toPath }];
}

export async function collectAssetReferenceRewrites(
  application: AssetReferenceCandidateSources,
  renamedAssets: readonly RenamedAssetMapping[],
  cap: number = LINK_CANDIDATE_PAGE_CAP,
): Promise<PendingRewrite[]> {
  if (renamedAssets.length === 0) return [];
  const fromPaths = renamedAssets.map(({ fromPath }) => fromPath);
  const mentions = mentionMatcher(assetReferenceNeedles(fromPaths));
  const mention = await mentionAssetReferences(application.documentCorpusReadService, fromPaths, {
    cap,
  });
  if (mention.truncated)
    throw new LinkCandidatesOverCapError(
      mention.unindexedCounted === true ? 'mentioning-unindexed-pages' : 'mentioning-moved-files',
      cap,
    );
  const candidates = new Map(
    mention.heads
      .filter((head) => !isLinkSourceExcludedDoc(head.name))
      .map((head) => [head.name, head.content]),
  );
  for (const [roomName, document] of application.hocuspocus.documents) {
    const name = documentPathOfRoom(roomName);
    if (name === undefined || isLinkSourceExcludedDoc(name)) continue;
    const live = document.getText('source').toString();
    if (mentions(live)) candidates.set(name, live);
    else candidates.delete(name);
  }
  const edit = renameEdit(renamedAssets, fileTargetsOf(application.docRegistry));
  const pending: PendingRewrite[] = [];
  for (const [name, content] of [...candidates].sort(([a], [b]) => a.localeCompare(b))) {
    const rewritten = pendingEdit(content, name, edit);
    if (rewritten.rewrites > 0) pending.push(rewritten);
  }
  if (pending.length > ASSET_RENAME_REFERENCE_CEILING)
    throw new AssetRenameTooManyReferencesError(pending.length, ASSET_RENAME_REFERENCE_CEILING);
  return pending;
}

interface AssetRenameReferencePreview {
  readonly candidates: readonly DocumentPath[];
  rewrite(content: string, name: DocumentPath): LinkEditResult;
}

export async function previewAssetReferenceRewrites(
  application: AssetReferenceCandidateSources,
  mapping: { readonly fromPath: string; readonly toPath: string },
  cap: number,
): Promise<AssetRenameReferencePreview> {
  const renamedAssets = assetRenameMappings(mapping.fromPath, mapping.toPath);
  const pending = await collectAssetReferenceRewrites(application, renamedAssets, cap);
  const edit = renameEdit(renamedAssets, fileTargetsOf(application.docRegistry));
  return {
    candidates: pending.map(({ documentPath }) => documentPath),
    rewrite: (content, name) => edit.apply(content, name),
  };
}

interface NamedAssetReferenceRewrites<R extends UnlinkedReason = UnlinkedReason> {
  readonly pending: readonly PendingRewrite<R>[];
  readonly skipped: readonly AssetLinkSkippedDoc<R>[];
}

async function collectNamedLinkEdits<R extends UnlinkedReason>(
  application: Pick<BrainApplication, 'documentReadService'>,
  edit: LinkEdit<R>,
  documentPaths: readonly DocumentPath[],
): Promise<NamedAssetReferenceRewrites<R>> {
  const pending: PendingRewrite<R>[] = [];
  const skipped: AssetLinkSkippedDoc<R>[] = [];
  for (const documentPath of [...new Set(documentPaths)].sort((a, b) => a.localeCompare(b))) {
    const read = await application.documentReadService.readDoc(documentPath);
    if (!read.ok) {
      skipped.push({ path: documentPath, reason: 'not_found' });
      continue;
    }
    const rewritten = pendingEdit(read.content, documentPath, edit);
    if (rewritten.rewrites === 0)
      skipped.push({ path: documentPath, reason: edit.unlinked(read.content, documentPath) });
    else pending.push(rewritten);
  }
  return { pending, skipped };
}

export function collectNamedAssetReferenceRewrites(
  application: Pick<BrainApplication, 'documentReadService'> & {
    readonly docRegistry: FileCatalog;
  },
  renamedAsset: RenamedAssetMapping,
  documentPaths: readonly DocumentPath[],
): Promise<NamedAssetReferenceRewrites> {
  const current = storeFolderGraphTargets(application.docRegistry.folderGraph()).files;
  const from = foldCatalogName(renamedAsset.fromPath);
  const before = assetPathsBeforeMoves(
    new Map([[renamedAsset.fromPath, renamedAsset.toPath]]),
    [...current, ...catalogTextDocumentNames(application.docRegistry)],
    current.some((path) => foldCatalogName(path) === from) ? 'before-commit' : 'after-commit',
  );
  return collectNamedLinkEdits(application, renameEdit([renamedAsset], before), documentPaths);
}

export function collectNamedAssetLinkRemovals(
  application: Pick<BrainApplication, 'documentReadService'>,
  assetPaths: readonly string[],
  documentPaths: readonly DocumentPath[],
): Promise<NamedAssetReferenceRewrites<'not_linked'>> {
  return collectNamedLinkEdits(application, removalEdit(assetPaths), documentPaths);
}

type RewriteSession = Awaited<ReturnType<BrainApplication['sessionManager']['getSession']>>;

export interface OpenedAssetReferenceRewrites<R extends UnlinkedReason = UnlinkedReason> {
  readonly entries: readonly PendingRewrite<R>[];
  readonly sessions: readonly RewriteSession[];
}

type OpenedRewrite<R extends UnlinkedReason> =
  | { readonly kind: 'opened'; readonly entry: PendingRewrite<R>; readonly session: RewriteSession }
  | { readonly kind: 'skipped'; readonly skip: AssetLinkSkippedDoc<R> };

async function openEach<R extends UnlinkedReason>(
  application: { sessionManager: Pick<BrainApplication['sessionManager'], 'getSession'> },
  pending: readonly PendingRewrite<R>[],
  sessionKey: string,
): Promise<OpenedRewrite<R>[]> {
  const sessions = await Promise.all(
    pending.map((entry) => application.sessionManager.getSession(entry.documentPath, sessionKey)),
  );
  return sessions.map((session, index): OpenedRewrite<R> => {
    const { documentPath, edit } = pending[index];
    const markdown = session.dc.document.getText('source').toString();
    const live = pendingEdit(markdown, documentPath, edit);
    return live.rewrites === 0
      ? {
          kind: 'skipped',
          skip: { path: documentPath, reason: edit.unlinked(markdown, documentPath) },
        }
      : { kind: 'opened', entry: live, session };
  });
}

/*
 * STOP: every referencing document must be opened for writing here, before the caller commits the
 * record rename. The cloud rename has no journal and no forwarding alias, so a document refused
 * after the commit leaves the asset moved and its pages pointing at a path that stops resolving.
 */
export async function openAssetReferenceRewrites(
  application: { sessionManager: Pick<BrainApplication['sessionManager'], 'getSession'> },
  pending: readonly PendingRewrite[],
  sessionKey: string,
): Promise<OpenedAssetReferenceRewrites> {
  const entries: PendingRewrite[] = [];
  const sessions: RewriteSession[] = [];
  for (const opened of await openEach(application, pending, sessionKey)) {
    if (opened.kind !== 'opened') continue;
    entries.push(opened.entry);
    sessions.push(opened.session);
  }
  return { entries, sessions };
}

type OpenedNamedAssetLinkEdits<R extends UnlinkedReason> = OpenedAssetReferenceRewrites<R> & {
  readonly skipped: AssetLinkSkippedDoc<R>[];
};

export async function openNamedAssetReferenceRewrites<R extends UnlinkedReason>(
  application: { sessionManager: Pick<BrainApplication['sessionManager'], 'getSession'> },
  pending: readonly PendingRewrite<R>[],
  sessionKey: string,
): Promise<OpenedNamedAssetLinkEdits<R>> {
  const entries: PendingRewrite<R>[] = [];
  const sessions: RewriteSession[] = [];
  const skipped: AssetLinkSkippedDoc<R>[] = [];
  for (const opened of await openEach(application, pending, sessionKey)) {
    if (opened.kind !== 'opened') {
      skipped.push(opened.skip);
      continue;
    }
    entries.push(opened.entry);
    sessions.push(opened.session);
  }
  return { entries, sessions, skipped };
}

export type AssetReferenceRewriteOutcome =
  | { readonly ok: true; readonly rewritten: readonly ManagedRenameRewrittenDoc[] }
  | {
      readonly ok: false;
      readonly rewritten: readonly ManagedRenameRewrittenDoc[];
      readonly cause: unknown;
      readonly failedPath?: string;
    };

/*
 * STOP: a failure part-way through this loop must report the documents it already rewrote, not
 * only the failure. They name the destination path, so a caller that compensates by reverting the
 * record leaves exactly those documents pointing at a path the revert has just vacated.
 */
export async function writeAssetReferenceRewrites(
  application: Pick<BrainApplication, 'writeContent'>,
  opened: OpenedAssetReferenceRewrites,
  attribution: AgentWriteAttribution,
  authority?: BrainActionAuthority,
  onRewriteCommitted?: (rewrite: CommittedPageRewrite) => void,
): Promise<AssetReferenceRewriteOutcome> {
  const rewritten: ManagedRenameRewrittenDoc[] = [];
  for (const [index, session] of opened.sessions.entries()) {
    const entry = opened.entries[index];
    let rewrites = 0;
    let markdown: string | undefined;
    try {
      await application.writeContent(
        session,
        entry.documentPath,
        attribution,
        (document) => {
          const live = entry.edit.apply(document.getText('source').toString(), entry.documentPath);
          rewrites = live.rewrites;
          if (rewrites > 0) {
            composeAndWriteRawBody(document, live.markdown, 'managed-rename');
            markdown = live.markdown;
          }
        },
        authority,
        onRewriteCommitted &&
          ((receipt) => {
            if (receipt !== undefined && markdown !== undefined)
              onRewriteCommitted({ ...receipt, markdown });
          }),
      );
    } catch (cause) {
      return { ok: false, rewritten, cause, failedPath: entry.documentPath };
    }
    if (rewrites > 0) rewritten.push({ documentPath: entry.documentPath, rewrites });
  }
  return { ok: true, rewritten };
}

interface NamedAssetLinkEdits<R extends UnlinkedReason = UnlinkedReason> {
  readonly written: AssetReferenceRewriteOutcome;
  readonly skippedDocs: AssetLinkSkippedDoc<R>[];
}

export async function applyNamedAssetLinkEdits<R extends UnlinkedReason>(
  application: Pick<
    BrainApplication,
    | 'sessionManager'
    | 'writeContent'
    | 'signal'
    | 'documentReadService'
    | 'hocuspocus'
    | 'workBudget'
    | 'residentCapacity'
  >,
  writer: { readonly attribution: AgentWriteAttribution; readonly sessionKey: string },
  rawPaths: readonly string[],
  collect: (documentPaths: readonly DocumentPath[]) => Promise<NamedAssetReferenceRewrites<R>>,
): Promise<NamedAssetLinkEdits<R>> {
  const unadmitted: AssetLinkSkippedDoc<R>[] = [];
  const admitted = new Set<DocumentPath>();
  for (const raw of new Set(rawPaths)) {
    const path = admissiblePath(raw);
    if (path === null) unadmitted.push({ path: raw, reason: 'not_found' });
    else admitted.add(path);
  }
  let collected: NamedAssetReferenceRewrites<R>;
  try {
    collected = await collect([...admitted]);
  } catch (cause) {
    return { written: { ok: false, rewritten: [], cause }, skippedDocs: [] };
  }
  const rewritten: ManagedRenameRewrittenDoc[] = [];
  const skipped: AssetLinkSkippedDoc<R>[] = [];
  let written: AssetReferenceRewriteOutcome = { ok: true, rewritten };
  for (const entry of collected.pending) {
    const edit = async () => {
      const release = await reserveBrainEditDocument(
        application,
        entry.documentPath,
        writer.sessionKey,
      );
      try {
        return await application.sessionManager.withSessions(async (getSession) => {
          const opened = await openNamedAssetReferenceRewrites(
            { sessionManager: { getSession } },
            [entry],
            writer.sessionKey,
          );
          skipped.push(...opened.skipped);
          return writeAssetReferenceRewrites(application, opened, writer.attribution);
        });
      } finally {
        release();
      }
    };
    try {
      const cold =
        !application.hocuspocus.documents.has(entry.documentPath) &&
        !application.hocuspocus.loadingDocuments.has(entry.documentPath);
      const result = application.workBudget
        ? await application.workBudget.run(
            cold ? COLD_DOCUMENT_WORK_COST : WARM_DOCUMENT_WORK_COST,
            edit,
          )
        : await edit();
      rewritten.push(...result.rewritten);
      if (!result.ok) {
        written = { ...result, rewritten };
        break;
      }
    } catch (cause) {
      written = { ok: false, rewritten, cause, failedPath: entry.documentPath };
      break;
    }
  }
  if (written.rewritten.length > 0)
    application.signal(
      'files',
      directoryScopeOf(written.rewritten.map(({ documentPath }) => documentPath)),
    );
  return {
    written,
    skippedDocs: [...unadmitted, ...collected.skipped, ...skipped].sort((a, b) =>
      a.path.localeCompare(b.path),
    ),
  };
}
