import { subscribeToDocumentsChanged } from '@/lib/documents-events';
import { subscribeServerContentChanges } from '@/lib/server-content-changes';
import { followLiveDocument, type LiveDocumentFollower } from './live-viewer-reads';

export function followServerDocument(
  documentPath: string,
  onChange: () => void,
): LiveDocumentFollower {
  return followLiveDocument({
    documentPath,
    requestRead: onChange,
    subscribeContent: subscribeServerContentChanges,
    subscribeReconnect: (listener) =>
      subscribeToDocumentsChanged((_channels, scope) => {
        if (scope?.reconnect === true) listener();
      }),
  });
}
