import { connectBrainApi } from '@/lib/brain-api-support';
import { createPageRequest } from '@/lib/create-page-request';
import { emitDocumentsChanged } from '@/lib/documents-events';
import { newPageCreateAnswer } from '@/lib/new-page-create';
import { notePageCreateRefused, notePageCreateSettled } from '@/lib/page-create-refusals';
import { presentedPendingBrain } from '@/lib/pending-brain-presentation';
import {
  markPendingBrainSynced,
  pagesMadeDuringSetup,
  preparePendingBrainWrite,
  recordUnappliedBrainWrite,
  rememberSetupPageReceipt,
} from '@/lib/pending-brain-record';
import { pendingWritingFiles } from '@/lib/pending-brain-recovery';
import type { BrainRequestScope } from '@/lib/public-api-client';

type PageOutcome = 'created' | 'settled' | 'pending';

async function createPageOnServer(
  accountId: string,
  brainId: string,
  path: string,
  scope: BrainRequestScope,
  verifyOnly = false,
): Promise<PageOutcome> {
  const attempt = preparePendingBrainWrite(accountId, brainId, path, verifyOnly);
  const result =
    attempt !== undefined && attempt.status !== 'verify'
      ? await createPageRequest({ path }, scope, {
          madeDuringSetup: true,
          recovering: attempt.status === 'resuming',
          callerManagedKey: attempt.idempotencyKey,
        })
      : null;
  const failure = result && !result.ok ? newPageCreateAnswer(result) : undefined;
  if (attempt && failure?.kind === 'committed' && failure.documentId !== undefined)
    rememberSetupPageReceipt(accountId, brainId, path, attempt.idempotencyKey, {
      documentId: failure.documentId,
    });
  if (attempt && failure) {
    if (failure.kind === 'unanswered' && typeof failure.cause === 'number') {
      recordUnappliedBrainWrite(accountId, brainId, path, attempt.idempotencyKey, 'reuse-key');
    } else if (
      failure.kind === 'refused' ||
      failure.kind === 'name-taken' ||
      (failure.kind === 'unanswered' && failure.cause === 'not-sent')
    ) {
      recordUnappliedBrainWrite(accountId, brainId, path, attempt.idempotencyKey, 'new-key');
    }
  }
  if (scope.signal.aborted) return 'pending';
  if (result?.ok) {
    notePageCreateSettled(path);
    return 'created';
  }
  const committed = failure?.kind === 'committed' && attempt?.status === 'new';
  if (attempt && (result === null || committed || failure?.kind === 'name-taken')) {
    try {
      const { api } = await connectBrainApi('full', { scope });
      const { documentId } = attempt;
      const current =
        documentId === undefined
          ? await api.brains.documents.lookup({ brainId, path }, { signal: scope.signal })
          : await api.brains.documents.get({ brainId, documentId }, { signal: scope.signal });
      if (scope.signal.aborted) return 'pending';
      const matches = documentId === undefined ? current.path === path : current.id === documentId;
      if (matches && current.documentType === 'markdown') {
        notePageCreateSettled(path);
        return documentId === undefined ? 'settled' : 'created';
      }
    } catch (error) {
      if (scope.signal.aborted) return 'pending';
      console.warn('[pending-brain] could not verify the page made during setup', {
        brainId,
        path,
        error,
      });
    }
  }
  console.warn('[pending-brain] a page made during setup was not created on the server', {
    brainId,
    path,
    error: result?.error,
  });
  notePageCreateRefused(path, async () => {
    const outcome = await createPageOnServer(
      accountId,
      brainId,
      path,
      scope,
      verifyOnly || committed,
    );
    if (outcome === 'created' || outcome === 'settled')
      markPendingBrainSynced(accountId, brainId, [path]);
    return outcome === 'created';
  });
  return 'pending';
}

export async function createPagesMadeDuringSetup(
  accountId: string,
  brainId: string,
  scope: BrainRequestScope,
  settlement: { readonly triedPages: Set<string>; readonly canFinish: () => boolean },
): Promise<boolean> {
  const { triedPages, canFinish } = settlement;
  const deferred = new Set<string>();

  const active = () => !scope.signal.aborted && presentedPendingBrain() === null && canFinish();
  async function sendPages(trying: readonly string[]): Promise<PageOutcome[] | undefined> {
    try {
      const written = new Set(
        (await pendingWritingFiles(accountId, brainId)).map(({ documentPath }) => documentPath),
      );
      if (!active()) return undefined;
      return await Promise.all(
        trying.map(async (documentPath): Promise<PageOutcome> => {
          if (written.has(documentPath)) return 'settled';
          const outcome = await createPageOnServer(accountId, brainId, documentPath, scope);
          if (outcome === 'pending') deferred.add(documentPath);
          return outcome;
        }),
      );
    } catch (error) {
      if (scope.signal.aborted) return undefined;
      for (const documentPath of trying) {
        deferred.add(documentPath);
        notePageCreateRefused(documentPath, async () => {
          if (!active() || !pagesMadeDuringSetup(accountId, brainId).includes(documentPath))
            return false;
          const outcome = (await sendPages([documentPath]))?.[0];
          if (!outcome || outcome === 'pending' || !active()) return false;
          notePageCreateSettled(documentPath);
          markPendingBrainSynced(accountId, brainId, [documentPath]);
          emitDocumentsChanged(['files', 'backlinks', 'graph']);
          return outcome === 'created';
        });
      }
      console.warn('[pending-brain] the pages made during setup were not created', {
        brainId,
        documentPaths: trying,
        error,
      });
      return [];
    }
  }

  let pages = pagesMadeDuringSetup(accountId, brainId);
  let finished = false;
  do {
    const trying = pages.filter((documentPath) => !triedPages.has(documentPath));
    if (trying.length > 0 && (await sendPages(trying)) === undefined) return false;
    for (const documentPath of trying)
      if (!deferred.has(documentPath)) triedPages.add(documentPath);
    if (scope.signal.aborted || presentedPendingBrain() !== null) return false;
    if (!canFinish()) break;
    markPendingBrainSynced(
      accountId,
      brainId,
      pages.filter((name) => !deferred.has(name)),
    );
    pages = pagesMadeDuringSetup(accountId, brainId).filter(
      (documentPath) => !triedPages.has(documentPath) && !deferred.has(documentPath),
    );
    finished = pages.length === 0;
  } while (!finished);
  emitDocumentsChanged(['files', 'backlinks', 'graph']);
  return finished;
}
