import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { callBrainApi, connectBrainApi } from '@/lib/brain-api-support';
import { publicApiCall, warnUnreadablePublicApiResponse } from '@/lib/public-api-failure';

const READ_DOCUMENT = publicApiCall((api) => api.brains.documents.content.lookup);

export async function readDocumentContent(
  documentPath: string,
  area: string,
  options: { readonly signal?: AbortSignal } = {},
): Promise<string | null> {
  const brain = await connectBrainApi('except-outputs');
  const path = storedDocumentPath(documentPath);
  const { content }: { content: unknown } = await callBrainApi(
    READ_DOCUMENT,
    brain,
    (read, brainId) => read({ brainId, path }, { signal: options.signal }),
  );
  if (typeof content === 'string') return content;
  warnUnreadablePublicApiResponse(area, READ_DOCUMENT.procedure, null, ['content']);
  return null;
}
