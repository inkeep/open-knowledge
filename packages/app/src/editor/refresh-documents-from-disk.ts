import { classifyPublicApiError } from '@inkeep/openknowledge-core/public-api';
import { DOCUMENT_REFRESH_MAX_DOCS } from '@inkeep/openknowledge-core/schemas/api';
import { connectLocalApi } from '@/lib/local-api-client';

function warnRefreshFailed(details: Record<string, unknown>): void {
  console.warn(JSON.stringify({ event: 'ok-document-refresh-request-failed', ...details }));
}

function failureMessage(err: unknown): string {
  return String(err instanceof Error ? err.message : err);
}

export async function refreshDocumentsFromDisk(docNames: readonly string[]): Promise<void> {
  if (docNames.length === 0) return;
  let api: Awaited<ReturnType<typeof connectLocalApi>>;
  try {
    api = await connectLocalApi({ validation: 'full' });
  } catch (err) {
    warnRefreshFailed({ docCount: docNames.length, message: failureMessage(err) });
    return;
  }
  if (api === undefined) return;
  for (let start = 0; start < docNames.length; start += DOCUMENT_REFRESH_MAX_DOCS) {
    const batch = docNames.slice(start, start + DOCUMENT_REFRESH_MAX_DOCS);
    try {
      await api.documents.refresh({ docNames: batch });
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
