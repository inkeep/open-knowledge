import { extname } from 'node:path';
import {
  hasTextDocumentExtension,
  type RenamePathSuccess,
  textSiblingOfPage,
} from '@inkeep/openknowledge-core';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { fileRouteOfName, isDocumentName } from '@inkeep/openknowledge-core/route-admit';
import {
  recordBrainActionAuthority,
  withAssetRenameCompensation,
} from '../brain-action-authority.ts';
import {
  AssetRenameTooManyReferencesError,
  assetRenameMappings,
  collectAssetReferenceRewrites,
  openAssetReferenceRewrites,
  writeAssetReferenceRewrites,
} from '../brain-asset-reference-rewrite.ts';
import {
  admissiblePath,
  admittedAssetPath,
  admittedFolderName,
  admittedPath,
  checkDestination,
  linkedParentPath,
  linkedSourcePath,
  refuseBuiltinSkillFile,
  refuseBuiltinSkillMember,
  refuseBuiltinSkillTarget,
} from '../brain-document-name.ts';
import { reserveBrainEditDocument } from '../brain-editing.ts';
import { BrainOperationError, operationProblem } from '../brain-operation-error.ts';
import { assetRewriteFailureProblem } from '../brain-responses.ts';
import { directoryScopeOf, isTextOnlyDoc } from '../cc1-broadcast.ts';
import { type AssetRenameHalfAppliedOutcome, incrementAssetRenameHalfApplied } from '../metrics.ts';
import { classifyOperationError } from '../operation-tracing.ts';
import { overTextSibling, takenFromTextSibling } from '../page-create-over-text-sibling.ts';
import type { RenamedAssetMapping } from '../rename-mappings.ts';
import { getLogger } from '../runtime-logger.ts';
import { withLinkRenameWindow } from '../services/link-rename-window.ts';
import { checkRenamePaths } from '../services/store-file-ops.ts';
import {
  type LinkRewriteReport,
  linksNotRewrittenSentence,
} from '../services/store-rename-references.ts';
import { foldCatalogName } from '../storage/asset-naming-policy.ts';
import type { CommittedPageRewrite, DocumentMutationCondition } from '../storage/providers.ts';
import { refuseSymlinkedPaths } from '../symlinked-path-refusal.ts';
import {
  assetKindNamesDocument,
  isStoredFilePath,
  type PageWrite,
  textSiblingTakeover,
} from './context.ts';
import {
  assetRenameRefusal,
  docRenameRefusal,
  StrandedAssetRenameRefusal,
  unavailable,
} from './problems.ts';

interface MovePathInput {
  readonly documentCondition?: DocumentMutationCondition;
  readonly assertEtag?: (etag: string) => void;
  readonly assertFolder?: () => void;
  readonly captureMovedFolder?: (fromPath: string) => Promise<void>;
  readonly kind?: 'file' | 'folder' | 'asset';
  readonly fromPath: string;
  readonly toPath: string;
  readonly expectedId?: string;
}

const STRANDED = 'The file was renamed but the pages linking to it were not updated.';

const linkedDocumentIds = new WeakMap<RenamePathSuccess, ReadonlyMap<string, string>>();

export function linkedDocumentIdsOf(moved: RenamePathSuccess): ReadonlyMap<string, string> {
  return linkedDocumentIds.get(moved) ?? new Map();
}

function documentIdsOf(
  registry: Pick<PageWrite['application']['docRegistry'], 'idForPath'>,
  documentPaths: readonly DocumentPath[],
): ReadonlyMap<string, string> {
  return new Map(
    documentPaths.flatMap((documentPath) => {
      const id = registry.idForPath(documentPath);
      return id === undefined ? [] : [[documentPath, String(id)] as const];
    }),
  );
}

function withLinkedDocumentIds(
  moved: RenamePathSuccess,
  ids: ReadonlyMap<string, string>,
): RenamePathSuccess {
  linkedDocumentIds.set(moved, ids);
  return moved;
}

function textDocumentLeavingDocuments(
  application: Pick<PageWrite['application'], 'docRegistry'>,
  input: MovePathInput,
): string | undefined {
  if (input.kind === 'folder') return undefined;
  if (isDocumentName(input.toPath)) return undefined;
  const path = admissiblePath(input.fromPath);
  if (path === null || application.docRegistry.idForPath(path) === undefined) return undefined;
  return isTextOnlyDoc(path) ? path : undefined;
}

function isPagePath(path: string): boolean {
  return fileRouteOfName(path) === 'page';
}

function renamedDocumentPath(from: DocumentPath, toPath: string): DocumentPath {
  const namesItsKind = isPagePath(toPath) || hasTextDocumentExtension(toPath);
  return admittedPath(namesItsKind || !isPagePath(from) ? toPath : `${toPath}${extname(from)}`);
}

function pageRenameRefusal(fromPath: string, toPath: string): BrainOperationError {
  return operationProblem(
    400,
    'invalid-request',
    `${fromPath} is a page, so it can’t be renamed to ${toPath}, which would make it a stored file. Nothing was renamed. Choose a name with a page extension, or with a code, config, text or diagram extension to turn it into a text document.`,
  );
}

function textDocumentRenameRefusal(name: string, toPath: string): BrainOperationError {
  return operationProblem(
    400,
    'invalid-request',
    `${name} is a text document, so it can’t be renamed to ${toPath}, which would make it a stored file. Nothing was renamed. Choose a name with a code, config, text or diagram extension, or use exec mv, which stores it as a file without its history.`,
  );
}

function resolveMove(application: PageWrite['application'], requested: MovePathInput) {
  const input = {
    ...requested,
    fromPath: linkedSourcePath(application.docRegistry, requested.fromPath),
    toPath: linkedParentPath(application.docRegistry, requested.toPath),
  };
  const leaving = textDocumentLeavingDocuments(application, input);
  if (leaving !== undefined) throw textDocumentRenameRefusal(leaving, input.toPath);
  refuseBuiltinSkillMember(application.readOnlySkillNames, input.fromPath);
  refuseBuiltinSkillTarget(application.readOnlySkillNames, input.toPath);
  refuseBuiltinSkillFile(application.readOnlySkillNames, input.toPath);
  const source = sourceKindOf(application.docRegistry, input);
  const kind = source === 'folder' ? 'folder' : 'file';
  checkDestination(requested.toPath, kind);
  if (requested.toPath !== input.toPath) checkDestination(input.toPath, kind);
  return { input, source };
}

export function checkDocumentMove(
  application: PageWrite['application'],
  from: DocumentPath,
  toPath: string,
): 'unchanged' | 'storage-full' | 'move' {
  const { input } = resolveMove(application, { kind: 'file', fromPath: from, toPath });
  const to = renamedDocumentPath(from, input.toPath);
  if (to !== input.toPath) checkDestination(to);
  if (foldCatalogName(from) === foldCatalogName(to)) return 'unchanged';
  checkRenamePaths(application, { scope: 'doc', from, to });
  const sibling = application.placePageOverTextSibling && textSiblingOfPage(to);
  const refusal = application.docRegistry.checkDocumentRename?.(from, to, sibling);
  if (refusal === 'storage-full') return refusal;
  if (refusal) throw docRenameRefusal(refusal, { toPath: input.toPath, to, source: 'file' });
  return 'move';
}

export async function moveBrainPath(
  write: PageWrite,
  requested: MovePathInput,
): Promise<RenamePathSuccess> {
  const { application } = write;
  const recorded = recordBrainActionAuthority(await write.actionAccess?.require());
  const { input, source } = resolveMove(application, requested);
  if (
    source === 'asset' ||
    (input.kind === 'asset' && !assetKindNamesDocument(application.docRegistry, input.fromPath))
  )
    return moveAsset(write, input, recorded);
  const { renameDocuments } = application;
  const mutation = {
    attribution: write.attribution,
    authority: recorded.authority,
    ...(input.expectedId === undefined ? {} : { expectedId: input.expectedId }),
    ...(input.documentCondition && { documentCondition: input.documentCondition }),
  };
  if (source !== 'file') {
    for (const folder of application.docRegistry.folderGraph())
      if (folder.path.startsWith(`${input.fromPath}/`)) {
        const moved = `${input.toPath}${folder.path.slice(input.fromPath.length)}`;
        refuseBuiltinSkillFile(application.readOnlySkillNames, moved);
        refuseBuiltinSkillTarget(application.readOnlySkillNames, moved);
      }
    const from = admittedFolderName(input.fromPath);
    const to = admittedFolderName(input.toPath);
    if (!renameDocuments) throw unavailable('Rename');
    const result = await renameDocuments({
      scope: 'subtree',
      from,
      to,
      ...mutation,
      ...(input.assertFolder && { assertFolder: input.assertFolder }),
      ...(input.captureMovedFolder && { captureMovedFolder: input.captureMovedFolder }),
    });
    if (!result.ok) throw docRenameRefusal(result, { toPath: input.toPath, to, source });
    return renamePathSuccess(application, result);
  }
  const from = admittedPath(input.fromPath);
  if (
    input.kind === 'asset' &&
    !isDocumentName(input.toPath) &&
    application.docRegistry.idForPath(from) !== undefined
  )
    throw pageRenameRefusal(input.fromPath, input.toPath);
  const to = renamedDocumentPath(from, input.toPath);
  if (to !== input.toPath) checkDestination(to);
  if (!renameDocuments) throw unavailable('Rename');
  const rename = () => renameDocuments({ scope: 'doc', from, to, ...mutation });
  const takeover = textSiblingTakeover(write);
  const takeName = async () => {
    const id = application.docRegistry.idForPath(from);
    if (input.expectedId !== undefined && id !== input.expectedId) return undefined;
    if (id === undefined || !isPagePath(to)) return undefined;
    const taken = takenFromTextSibling(
      await takeover({
        kind: 'rename',
        from,
        path: to,
        ...(input.expectedId === undefined ? {} : { expectedId: id }),
        ...(input.documentCondition && { documentCondition: input.documentCondition }),
      }),
    );
    return (
      taken && {
        ok: true as const,
        renamed: [{ from, to }],
        renamedAssets: [],
        ...(taken.links === undefined ? {} : { links: taken.links }),
      }
    );
  };
  const result =
    textSiblingOfPage(to) !== from ? await overTextSibling(rename, takeName) : await rename();
  if (!result.ok) throw docRenameRefusal(result, { toPath: input.toPath, to, source });
  return renamePathSuccess(application, result);
}

function renamePathSuccess(
  application: Pick<PageWrite['application'], 'docRegistry'>,
  result: {
    readonly renamed: readonly { readonly from: DocumentPath; readonly to: DocumentPath }[];
    readonly renamedAssets?: readonly RenamedAssetMapping[];
    readonly links?: LinkRewriteReport;
  },
): RenamePathSuccess {
  const links = wireLinkReport(result.links);
  return withLinkedDocumentIds(
    {
      renamed: result.renamed.map(({ from, to }) => ({ fromPath: from, toPath: to })),
      renamedAssets: (result.renamedAssets ?? []).map(({ fromPath, toPath }) => ({
        fromPath,
        toPath,
      })),
      ...links,
    },
    documentIdsOf(application.docRegistry, [
      ...(result.links?.rewritten ?? []).map(({ documentPath }) => documentPath),
      ...(result.links?.skipped ?? []).map(({ documentPath }) => documentPath),
    ]),
  );
}

function wireLinkReport(
  links: LinkRewriteReport | undefined,
): Pick<RenamePathSuccess, 'rewrittenDocs' | 'skippedDocs' | 'linksNotRewritten'> {
  if (links === undefined) return { rewrittenDocs: [], skippedDocs: [], linksNotRewritten: null };
  return {
    rewrittenDocs: links.rewritten.map(({ documentPath, rewrites }) => ({
      path: documentPath,
      rewrites,
    })),
    skippedDocs: links.skipped.map(({ documentPath, reason }) => ({ path: documentPath, reason })),
    linksNotRewritten:
      links.notRewritten === undefined
        ? null
        : {
            reason: links.notRewritten.reason,
            detail: linksNotRewrittenSentence(links.notRewritten),
          },
  };
}

function sourceKindOf(
  registry: PageWrite['application']['docRegistry'],
  input: MovePathInput,
): 'file' | 'folder' | 'asset' | undefined {
  if (input.kind === 'folder') return 'folder';
  if (input.kind !== undefined) return 'file';
  const graph = registry.folderGraph();
  if (graph.some((folder) => folder.path === input.fromPath)) return 'folder';
  const path = admissiblePath(input.fromPath);
  if (path !== null && registry.idForPath(path) !== undefined) return 'file';
  if (isStoredFilePath(graph, input.fromPath)) return 'asset';
  admittedPath(input.fromPath);
  return undefined;
}

async function moveAsset(
  write: PageWrite,
  input: MovePathInput,
  recorded: ReturnType<typeof recordBrainActionAuthority>,
): Promise<RenamePathSuccess> {
  const { application, attribution, writerKey, requestId } = write;
  const { authority } = recorded;
  const renameAsset = application.docRegistry.renameAssetRecord;
  if (!renameAsset)
    throw operationProblem(501, 'asset-rename-unsupported', 'Asset rename is not supported.');
  const fromPath = admittedAssetPath(input.fromPath);
  const toPath = admittedAssetPath(input.toPath);
  refuseSymlinkedPaths(application.findSymlink, 'destination', [toPath]);
  application.admitContentPath?.(fromPath, 'entry');
  application.admitContentPath?.(toPath, 'entry');
  const renamedAssets = assetRenameMappings(fromPath, toPath);
  return application.sessionManager.withSessions(async (getSession) => {
    const releases: (() => void)[] = [];
    try {
      let opened: Awaited<ReturnType<typeof openAssetReferenceRewrites>>;
      try {
        const pending = await collectAssetReferenceRewrites(
          application,
          renamedAssets,
          application.renameCandidateBudget.pages,
        );
        const parts: Awaited<ReturnType<typeof openAssetReferenceRewrites>>[] = [];
        for (const entry of pending) {
          releases.push(await reserveBrainEditDocument(application, entry.documentPath, writerKey));
          parts.push(
            await openAssetReferenceRewrites(
              { sessionManager: { getSession } },
              [entry],
              writerKey,
            ),
          );
        }
        opened = {
          entries: parts.flatMap((part) => part.entries),
          sessions: parts.flatMap((part) => part.sessions),
        };
      } catch (error) {
        if (!(error instanceof AssetRenameTooManyReferencesError)) throw error;
        throw operationProblem(422, 'rename-too-many-documents', error.message);
      }
      return await withLinkRenameWindow(application.linkRenameWindows, async (window) => {
        const outcome = await renameAsset.call(application.docRegistry, {
          fromPath,
          toPath,
          attribution,
          authority,
          refuseDocumentName: true,
          ...(input.assertEtag && { assertEtag: input.assertEtag }),
          ...(input.expectedId === undefined ? {} : { expectedAssetId: input.expectedId }),
        });
        if (!outcome.ok) throw assetRenameRefusal(outcome, toPath);
        const referrers: CommittedPageRewrite[] = [];
        const written = await writeAssetReferenceRewrites(
          application,
          opened,
          attribution,
          authority,
          window && ((rewrite) => referrers.push(rewrite)),
        );
        if (written.ok) {
          const ids = documentIdsOf(
            application.docRegistry,
            written.rewritten.map(({ documentPath }) => documentPath),
          );
          await window?.settle(referrers);
          application.signal('files', directoryScopeOf([fromPath, outcome.to]));
          return withLinkedDocumentIds(
            {
              renamed: [],
              renamedAssets,
              rewrittenDocs: written.rewritten.map(({ documentPath, rewrites }) => ({
                path: documentPath,
                rewrites,
              })),
              skippedDocs: [],
              linksNotRewritten: null,
            },
            ids,
          );
        }
        try {
          const rewrittenDocs = written.rewritten.map((entry) => entry.documentPath);
          const rewrittenNames = new Set(rewrittenDocs);
          const unrewrittenDocs = opened.entries
            .map((entry) => entry.documentPath)
            .filter((documentPath) => !rewrittenNames.has(documentPath));
          const report = (
            halfApplied: AssetRenameHalfAppliedOutcome,
            assetPath: string,
            strandedDocs: readonly string[],
            detail: Record<string, unknown>,
          ) => {
            incrementAssetRenameHalfApplied(halfApplied);
            getLogger('http').error(
              {
                event: `asset.rename.${halfApplied}`,
                requestId,
                error_kind: classifyOperationError(written.cause),
                strandedDocCount: strandedDocs.length,
                ...detail,
              },
              'Asset rename did not complete; these documents link to the path the record is not at',
            );
            return { assetPath, strandedDocs };
          };
          const stranded = (extensions: Record<string, unknown>) =>
            new BrainOperationError({
              status: 500,
              type: 'urn:openknowledge:error:storage-error',
              title: STRANDED,
              options: { extensions },
            });
          let reverted: Awaited<ReturnType<typeof renameAsset>>;
          try {
            reverted = await withAssetRenameCompensation(() =>
              renameAsset.call(application.docRegistry, {
                fromPath: outcome.to,
                toPath: outcome.from,
                attribution,
                ...(input.expectedId === undefined ? {} : { expectedAssetId: input.expectedId }),
              }),
            );
          } catch (revertError) {
            throw stranded(
              report('revert-threw', outcome.to, unrewrittenDocs, {
                revert_error_kind: classifyOperationError(revertError),
              }),
            );
          }
          if (!reverted.ok)
            throw stranded(
              report('stuck', outcome.to, unrewrittenDocs, { revert: reverted.reason }),
            );
          const extensions = report('reverted', outcome.from, rewrittenDocs, {});
          if (recorded.isRefusal(written.cause))
            throw new StrandedAssetRenameRefusal(written.cause, extensions, outcome.to);
          const failure = assetRewriteFailureProblem(written.cause, 'rename-path');
          throw new BrainOperationError({
            ...failure,
            options: {
              ...failure.options,
              extensions: { ...failure.options?.extensions, ...extensions },
            },
          });
        } finally {
          await window?.settle(referrers);
        }
      });
    } finally {
      for (const release of releases.toReversed()) release();
    }
  });
}
