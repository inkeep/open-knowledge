type ServerContentListener = (documentPaths: readonly string[] | undefined) => void;

const listeners = new Set<ServerContentListener>();

export function noteServerContentChanged(documentPaths: readonly string[] | undefined): void {
  for (const listener of listeners) listener(documentPaths);
}

export function subscribeServerContentChanges(listener: ServerContentListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
