import { subscribeToDocumentsChanged } from '@/lib/documents-events';
import { subscribeServerContentChanges } from '@/lib/server-content-changes';
import { followLiveDocument, type LiveDocumentFollower } from './live-viewer-reads';

export function followServerDocument(docName: string, onChange: () => void): LiveDocumentFollower {
  return followLiveDocument({
    docName,
    requestRead: onChange,
    subscribeContent: subscribeServerContentChanges,
    subscribeReconnect: (listener) =>
      subscribeToDocumentsChanged((_channels, scope) => {
        if (scope?.reconnect === true) listener();
      }),
  });
}
