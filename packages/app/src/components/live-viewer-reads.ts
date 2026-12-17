type ContentListener = (documentPaths: readonly string[] | undefined) => void;

export interface FollowLiveDocumentOptions {
  readonly documentPath: string;
  readonly requestRead: () => void;
  readonly subscribeContent: (listener: ContentListener) => () => void;
  readonly subscribeReconnect: (listener: () => void) => () => void;
}

export interface LiveDocumentFollower {
  readStarted(): void;
  readSettled(): void;
  dispose(): void;
}

export function followLiveDocument({
  documentPath,
  requestRead,
  subscribeContent,
  subscribeReconnect,
}: FollowLiveDocumentOptions): LiveDocumentFollower {
  let reading = false;
  let missed = false;
  const changed = () => {
    if (reading) missed = true;
    else requestRead();
  };
  const unsubscribeContent = subscribeContent((documentPaths) => {
    if (documentPaths === undefined || documentPaths.includes(documentPath)) changed();
  });
  const unsubscribeReconnect = subscribeReconnect(changed);
  return {
    readStarted() {
      reading = true;
      missed = false;
    },
    readSettled() {
      reading = false;
      if (missed) changed();
    },
    dispose() {
      unsubscribeContent();
      unsubscribeReconnect();
    },
  };
}
