import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { HistoryStore } from './providers.ts';

export async function newestListedVersion(
  historyStore: Pick<HistoryStore, 'listHistory'>,
  documentPath: DocumentPath,
): Promise<string> {
  const [newest] = (await historyStore.listHistory({ doc: documentPath, limit: 1, offset: 0 }))
    .entries;
  if (newest === undefined) throw new Error(`${documentPath} lists no versions`);
  return newest.version;
}
