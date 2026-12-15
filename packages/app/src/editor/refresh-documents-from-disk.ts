import { classifyPublicApiError } from '@inkeep/openknowledge-core/public-api';
import { DOCUMENT_REFRESH_MAX_DOCS } from '@inkeep/openknowledge-core/schemas/api';
import { getBrainScopeSignal } from '@/lib/brain-scope';
import { connectLocalApi } from '@/lib/local-api-client';
import {
  currentDocumentIndex,
  owedPageListRefreshAttempt,
  pageListListedRefreshAttempt,
  pageListRefreshAttempt,
  requestPageListRefresh,
  subscribeDocumentIndex,
} from './page-list-cache';

export function refreshOpenDocuments(
  openDocNames: () => readonly string[],
): (() => void) | undefined {
  const names = openDocNames();
  if (names.length === 0) return;
  const index = currentDocumentIndex();
  const missing = new Set(names.filter((name) => index.pathOf(name) === undefined));
  void refreshDocumentsFromDisk(names.flatMap((name) => index.pathOf(name) ?? []));
  const owed = owedPageListRefreshAttempt();
  if (missing.size === 0 || (index.authoritative && owed === null)) return;

  const expected = owed ?? pageListRefreshAttempt() + 1;
  const scope = getBrainScopeSignal();
  const stop = subscribeDocumentIndex(() => {
    if (scope.aborted) return stop();
    const listed = currentDocumentIndex();
    if (!listed.authoritative) return;
    const open = new Set(openDocNames());
    const paths: string[] = [];
    for (const name of missing) {
      if (open.has(name)) {
        const path = listed.pathOf(name);
        if (path === undefined) continue;
        paths.push(path);
      }
      missing.delete(name);
    }
    if (missing.size === 0 || pageListListedRefreshAttempt() >= expected) stop();
    void refreshDocumentsFromDisk(paths);
  });
  if (owed === null) requestPageListRefresh();
  return stop;
}

function warnRefreshFailed(details: Record<string, unknown>): void {
  console.warn(JSON.stringify({ event: 'ok-document-refresh-request-failed', ...details }));
}

function failureMessage(err: unknown): string {
  return String(err instanceof Error ? err.message : err);
}

export async function refreshDocumentsFromDisk(paths: readonly string[]): Promise<void> {
  if (paths.length === 0) return;
  let api: Awaited<ReturnType<typeof connectLocalApi>>;
  try {
    api = await connectLocalApi({ validation: 'full' });
  } catch (err) {
    warnRefreshFailed({ docCount: paths.length, message: failureMessage(err) });
    return;
  }
  if (api === undefined) return;
  for (let start = 0; start < paths.length; start += DOCUMENT_REFRESH_MAX_DOCS) {
    const batch = paths.slice(start, start + DOCUMENT_REFRESH_MAX_DOCS);
    try {
      await api.documents.refresh({ paths: batch });
    } catch (err) {
      const { status } = classifyPublicApiError(err);
      warnRefreshFailed(
        status === undefined
          ? { docCount: batch.length, message: failureMessage(err) }
          : { docCount: batch.length, status },
      );
    }
  }
}
