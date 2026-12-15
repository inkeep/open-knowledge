import type { Hocuspocus } from '@hocuspocus/server';
import {
  ASSET_RENAME_REFERENCE_CEILING,
  LINK_CANDIDATE_PAGE_CAP,
  type RewriteAssetLinksSkipReason,
} from '@inkeep/openknowledge-core';
import { assetReferenceNeedles, mentionAssetReferences } from './asset-reference-candidates.ts';
import type { BrainActionAuthority } from './brain-action-authority.ts';
import type { BrainApplication } from './brain-application.ts';
import { admissibleName } from './brain-document-name.ts';
import { reserveBrainEditDocument } from './brain-editing.ts';
import { COLD_DOCUMENT_WORK_COST, WARM_DOCUMENT_WORK_COST } from './brain-work-budget.ts';
import { composeAndWriteRawBody } from './bridge-intake.ts';
import {
  type DocumentKindFacts,
  directoryScopeOf,
  isLinkSourceExcludedDoc,
} from './cc1-broadcast.ts';
import {
  assetPathsBeforeMoves,
  createAssetMoveRewriteContext,
  removeAssetCover,
  removeAssetReferences,
  rewriteAssetLinksForMoves,
} from './managed-rename-rewrite.ts';
import type { ManagedRenameRewrittenDoc, RenamedAssetMapping } from './rename-mappings.ts';
import { foldCatalogName } from './storage/asset-naming-policy.ts';
import {
  type DocumentCorpusReadService,
  LinkCandidatesOverCapError,
} from './storage/document-corpus-read-service.ts';
import type {
  AgentWriteAttribution,
  CommittedPageRewrite,
  DocName,
  DocRegistry,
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
  readonly docName: string;
  readonly reason: R | 'not_found';
};

interface LinkEdit<R extends UnlinkedReason = UnlinkedReason> {
  apply(markdown: string, docName: string): LinkEditResult;
  unlinked(markdown: string, docName: string): R;
}

interface PendingRewrite<R extends UnlinkedReason = UnlinkedReason> extends LinkEditResult {
  readonly docName: string;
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
    apply: (markdown, docName) =>
      rewriteAssetLinksForMoves(markdown, { from: docName, to: docName }, forward),
    unlinked: (markdown, docName) =>
      rewriteAssetLinksForMoves(markdown, { from: docName, to: docName }, reverse).rewrites > 0
        ? 'already_linked'
        : 'not_linked',
  };
}

function removalEdit(assetPaths: readonly string[]): LinkEdit<'not_linked'> {
  return {
    apply(markdown, docName) {
      const body = removeAssetReferences(markdown, docName, assetPaths);
      const cover = removeAssetCover(body.markdown, assetPaths);
      return { markdown: cover.markdown, rewrites: body.rewrites + cover.rewrites };
    },
    unlinked: () => 'not_linked',
  };
}

function pendingEdit<R extends UnlinkedReason>(
  markdown: string,
  docName: string,
  edit: LinkEdit<R>,
): PendingRewrite<R> {
  return { ...edit.apply(markdown, docName), docName, edit };
}

type FileCatalog = Pick<DocRegistry, 'folderGraph' | 'catalogSnapshot'>;

export function fileTargetsOf(registry: FileCatalog): readonly string[] {
  return [
    ...storeFolderGraphTargets(registry.folderGraph()).files,
    ...catalogTextDocumentNames(registry),
  ];
}

interface AssetReferenceCandidateSources {
  readonly docExtensions: DocumentKindFacts;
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
  const needles = assetReferenceNeedles(fromPaths);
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
      .filter((head) => !isLinkSourceExcludedDoc(application.docExtensions, head.name))
      .map((head) => [head.name, head.content]),
  );
  for (const [name, document] of application.hocuspocus.documents) {
    if (isLinkSourceExcludedDoc(application.docExtensions, name)) continue;
    const live = document.getText('source').toString();
    if (needles.some((needle) => live.includes(needle))) candidates.set(name, live);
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
  readonly candidates: readonly DocName[];
  rewrite(content: string, name: DocName): LinkEditResult;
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
    candidates: pending.map(({ docName }) => docName),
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
  docNames: readonly string[],
): Promise<NamedAssetReferenceRewrites<R>> {
  const pending: PendingRewrite<R>[] = [];
  const skipped: AssetLinkSkippedDoc<R>[] = [];
  for (const docName of [...new Set(docNames)].sort((a, b) => a.localeCompare(b))) {
    const read = await application.documentReadService.readDoc(docName);
    if (!read.ok) {
      skipped.push({ docName, reason: 'not_found' });
      continue;
    }
    const rewritten = pendingEdit(read.content, docName, edit);
    if (rewritten.rewrites === 0)
      skipped.push({ docName, reason: edit.unlinked(read.content, docName) });
    else pending.push(rewritten);
  }
  return { pending, skipped };
}

export function collectNamedAssetReferenceRewrites(
  application: Pick<BrainApplication, 'documentReadService'> & {
    readonly docRegistry: FileCatalog;
  },
  renamedAsset: RenamedAssetMapping,
  docNames: readonly string[],
): Promise<NamedAssetReferenceRewrites> {
  const current = storeFolderGraphTargets(application.docRegistry.folderGraph()).files;
  const from = foldCatalogName(renamedAsset.fromPath);
  const before = assetPathsBeforeMoves(
    new Map([[renamedAsset.fromPath, renamedAsset.toPath]]),
    [...current, ...catalogTextDocumentNames(application.docRegistry)],
    current.some((path) => foldCatalogName(path) === from) ? 'before-commit' : 'after-commit',
  );
  return collectNamedLinkEdits(application, renameEdit([renamedAsset], before), docNames);
}

export function collectNamedAssetLinkRemovals(
  application: Pick<BrainApplication, 'documentReadService'>,
  assetPaths: readonly string[],
  docNames: readonly string[],
): Promise<NamedAssetReferenceRewrites<'not_linked'>> {
  return collectNamedLinkEdits(application, removalEdit(assetPaths), docNames);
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
    pending.map((entry) => application.sessionManager.getSession(entry.docName, sessionKey)),
  );
  return sessions.map((session, index): OpenedRewrite<R> => {
    const { docName, edit } = pending[index];
    const markdown = session.dc.document.getText('source').toString();
    const live = pendingEdit(markdown, docName, edit);
    return live.rewrites === 0
      ? { kind: 'skipped', skip: { docName, reason: edit.unlinked(markdown, docName) } }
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
      readonly failedDocName?: string;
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
        entry.docName,
        attribution,
        (document) => {
          const live = entry.edit.apply(document.getText('source').toString(), entry.docName);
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
      return { ok: false, rewritten, cause, failedDocName: entry.docName };
    }
    if (rewrites > 0) rewritten.push({ docName: entry.docName, rewrites });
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
    | 'docExtensions'
  >,
  writer: { readonly attribution: AgentWriteAttribution; readonly sessionKey: string },
  rawDocNames: readonly string[],
  collect: (docNames: readonly string[]) => Promise<NamedAssetReferenceRewrites<R>>,
): Promise<NamedAssetLinkEdits<R>> {
  const unadmitted: AssetLinkSkippedDoc<R>[] = [];
  const requested = new Map<string, string[]>();
  for (const raw of new Set(rawDocNames)) {
    const docName = admissibleName(application.docExtensions, raw);
    if (docName === null) unadmitted.push({ docName: raw, reason: 'not_found' });
    else requested.set(docName, [...(requested.get(docName) ?? []), raw]);
  }
  const asRequested = <T extends { readonly docName: string }>(entries: readonly T[]): T[] =>
    entries.flatMap((entry) =>
      (requested.get(entry.docName) ?? [entry.docName]).map((docName) => ({ ...entry, docName })),
    );
  let collected: NamedAssetReferenceRewrites<R>;
  try {
    collected = await collect([...requested.keys()]);
  } catch (cause) {
    return { written: { ok: false, rewritten: [], cause }, skippedDocs: [] };
  }
  const rewritten: ManagedRenameRewrittenDoc[] = [];
  const skipped: AssetLinkSkippedDoc<R>[] = [];
  let written: AssetReferenceRewriteOutcome = { ok: true, rewritten };
  for (const entry of collected.pending) {
    const edit = async () => {
      const release = await reserveBrainEditDocument(application, entry.docName, writer.sessionKey);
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
        !application.hocuspocus.documents.has(entry.docName) &&
        !application.hocuspocus.loadingDocuments.has(entry.docName);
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
      written = { ok: false, rewritten, cause, failedDocName: entry.docName };
      break;
    }
  }
  if (written.rewritten.length > 0)
    application.signal('files', directoryScopeOf(written.rewritten.map(({ docName }) => docName)));
  return {
    written: {
      ...written,
      rewritten: asRequested(written.rewritten),
      ...(!written.ok && written.failedDocName !== undefined
        ? { failedDocName: requested.get(written.failedDocName)?.[0] ?? written.failedDocName }
        : {}),
    },
    skippedDocs: [...unadmitted, ...asRequested([...collected.skipped, ...skipped])].sort((a, b) =>
      a.docName.localeCompare(b.docName),
    ),
  };
}
