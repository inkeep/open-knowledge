import type { BrainDocumentShare } from './brain-document-shares';

export function sharedDocument(
  brainId: string,
  id: string,
  name: string,
): BrainDocumentShare['document'] {
  return {
    kind: 'document',
    brainId,
    id,
    path: `${name}.md`,
    title: name,
    documentType: 'markdown',
    size: 83,
    version: '1.3',
    executable: false,
    createdAt: '2026-10-01T00:00:00.000Z',
    updatedAt: '2026-10-02T00:00:00.000Z',
  };
}
