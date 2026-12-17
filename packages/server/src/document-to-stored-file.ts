import { textSiblingOfPage } from '@inkeep/openknowledge-core';
import { documentSourceBytes } from '@inkeep/openknowledge-core/cloud-constants';
import { type DocumentPath, storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { commitStagedChanges } from './bash/commit-staged.ts';
import { type StagedChanges, textDigest } from './bash/crdt-fs.ts';
import { documentAt } from './brain-create-route.ts';
import { CommittedChangeError } from './brain-operation-error.ts';
import type { SettleReceivedEdits } from './received-edits.ts';
import { getLogger } from './runtime-logger.ts';
import type { LinkRewriteReport } from './services/store-rename-references.ts';
import type { DocId } from './storage/doc-id.ts';
import {
  type CollaborationPersistence,
  type DocumentMutationCondition,
  StaleStagedWriteError,
} from './storage/providers.ts';
import {
  type StoredFileCaller,
  type StoredFileWriteDeps,
  stagedFileChanges,
  stagedStoredFile,
} from './stored-files.ts';

const log = getLogger('document-to-stored-file');

export interface PageOverTextSiblingDeps extends StoredFileWriteDeps {
  readonly persistence: Pick<CollaborationPersistence, 'readStoredHead'>;
  readonly settleReceivedEdits: SettleReceivedEdits;
}

export type PageOverTextSibling =
  | { readonly kind: 'create'; readonly path: DocumentPath; readonly content: string }
  | {
      readonly kind: 'rename';
      readonly from: DocumentPath;
      readonly path: DocumentPath;
      readonly expectedId?: DocId;
      readonly documentCondition?: DocumentMutationCondition;
    };

export type PageOverTextSiblingResult =
  | { readonly ok: true; readonly id: DocId; readonly links: LinkRewriteReport | undefined }
  | { readonly ok: false; readonly reason: 'not-found' | 'changed' | 'busy' | 'refused' };

function withPage(page: PageOverTextSibling, sibling: StagedChanges): StagedChanges {
  if (page.kind === 'rename') {
    const move = {
      from: page.from,
      to: page.path,
      ...(page.expectedId === undefined ? {} : { expectedId: page.expectedId }),
    };
    return {
      ...sibling,
      catalog: { ...sibling.catalog, renamedDocs: [move] },
      movedDocs: [move],
    };
  }
  const bytes = documentSourceBytes(page.content);
  return {
    ...sibling,
    documents: [
      {
        path: page.path,
        text: page.content,
        bytes,
        digest: textDigest(page.content),
        documentPath: undefined,
        baseVersion: undefined,
      },
    ],
    stagedBytes: sibling.stagedBytes + bytes,
  };
}

export async function placePageOverTextSibling(
  deps: PageOverTextSiblingDeps,
  page: PageOverTextSibling,
  caller: StoredFileCaller,
): Promise<PageOverTextSiblingResult> {
  const sibling = textSiblingOfPage(page.path);
  if (sibling === undefined || !documentAt(deps.docRegistry)(sibling))
    return { ok: false, reason: 'not-found' };
  const textPath = storedDocumentPath(sibling);
  await deps.settleReceivedEdits(textPath);
  const head = await deps.persistence.readStoredHead(textPath);
  if (!head.ok) return { ok: false, reason: 'not-found' };
  const file = {
    ...(await stagedStoredFile(deps.docRegistry, textPath, new TextEncoder().encode(head.content))),
    replacesDocument: textPath,
  };
  const exec = deps.exec();
  try {
    const outcome = await exec.queue.enter(() =>
      commitStagedChanges(exec.commit, {
        changes: withPage(page, stagedFileChanges(file, [{ path: textPath }])),
        ...(page.kind === 'rename' &&
          page.documentCondition && { documentCondition: page.documentCondition }),
        attribution: caller.attribution,
        ...(caller.actionAccess === undefined ? {} : { actionAccess: caller.actionAccess }),
        command: `${page.kind === 'create' ? 'create' : 'move a page to'} ${page.path}, storing the document ${textPath} as a file`,
        ...(head.version === undefined
          ? {}
          : { expectedHeads: [{ name: textPath, version: head.version }] }),
      }),
    );
    if (outcome === undefined) {
      log.info(
        { documentPath: textPath },
        'a page did not take a text document’s name because exec was busy',
      );
      return { ok: false, reason: 'busy' };
    }
    if (outcome.kind === 'committed') {
      const lineage = outcome.docIds.get(page.path);
      if (lineage === undefined)
        throw new CommittedChangeError(new Error('Missing committed page identity'), 'answer', {});
      return { ok: true, id: lineage.id, links: outcome.links };
    }
    const refusal = outcome.kind === 'refused' ? outcome.refusal : undefined;
    log.info(
      { documentPath: textPath, outcome: outcome.kind, refusal: refusal?.code },
      'a page did not take a text document’s name because the commit was refused',
    );
    if (refusal?.retryable !== true) return { ok: false, reason: 'refused' };
    return { ok: false, reason: refusal.code === 'brain-changed' ? 'changed' : 'busy' };
  } catch (error) {
    if (!(error instanceof StaleStagedWriteError)) throw error;
    log.info(
      { documentPath: textPath },
      'a page did not take a text document’s name because the document changed meanwhile',
    );
    return { ok: false, reason: 'changed' };
  }
}
