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
  docName: string,
  scope: BrainRequestScope,
  verifyOnly = false,
): Promise<PageOutcome> {
  const path = `${docName}.md`;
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
    rememberSetupPageReceipt(accountId, brainId, path, attempt.idempotencyKey, failure.documentId);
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
    notePageCreateSettled(docName);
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
        notePageCreateSettled(docName);
        return documentId === undefined ? 'settled' : 'created';
      }
    } catch (error) {
      if (scope.signal.aborted) return 'pending';
      console.warn('[pending-brain] could not verify the page made during setup', {
        brainId,
        docName,
        error,
      });
    }
  }
  console.warn('[pending-brain] a page made during setup was not created on the server', {
    brainId,
    docName,
    error: result?.error,
  });
  notePageCreateRefused(docName, async () => {
    const outcome = await createPageOnServer(
      accountId,
      brainId,
      docName,
      scope,
      verifyOnly || committed,
    );
    if (outcome === 'created' || outcome === 'settled')
      markPendingBrainSynced(accountId, brainId, [docName]);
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
        (await pendingWritingFiles(accountId, brainId)).map(({ docName }) => docName),
      );
      if (!active()) return undefined;
      return await Promise.all(
        trying.map(async (docName): Promise<PageOutcome> => {
          if (written.has(docName)) return 'settled';
          const outcome = await createPageOnServer(accountId, brainId, docName, scope);
          if (outcome === 'pending') deferred.add(docName);
          return outcome;
        }),
      );
    } catch (error) {
      if (scope.signal.aborted) return undefined;
      for (const docName of trying) {
        deferred.add(docName);
        notePageCreateRefused(docName, async () => {
          if (!active() || !pagesMadeDuringSetup(accountId, brainId).includes(docName))
            return false;
          const outcome = (await sendPages([docName]))?.[0];
          if (!outcome || outcome === 'pending' || !active()) return false;
          notePageCreateSettled(docName);
          markPendingBrainSynced(accountId, brainId, [docName]);
          emitDocumentsChanged(['files', 'backlinks', 'graph']);
          return outcome === 'created';
        });
      }
      console.warn('[pending-brain] the pages made during setup were not created', {
        brainId,
        docNames: trying,
        error,
      });
      return [];
    }
  }

  let pages = pagesMadeDuringSetup(accountId, brainId);
  let finished = false;
  do {
    const trying = pages.filter((docName) => !triedPages.has(docName));
    if (trying.length > 0 && (await sendPages(trying)) === undefined) return false;
    for (const docName of trying) if (!deferred.has(docName)) triedPages.add(docName);
    if (scope.signal.aborted || presentedPendingBrain() !== null) return false;
    if (!canFinish()) break;
    markPendingBrainSynced(
      accountId,
      brainId,
      pages.filter((name) => !deferred.has(name)),
    );
    pages = pagesMadeDuringSetup(accountId, brainId).filter(
      (docName) => !triedPages.has(docName) && !deferred.has(docName),
    );
    finished = pages.length === 0;
  } while (!finished);
  emitDocumentsChanged(['files', 'backlinks', 'graph']);
  return finished;
}
