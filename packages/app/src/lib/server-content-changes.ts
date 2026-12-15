type ServerContentListener = (docNames: readonly string[] | undefined) => void;

const listeners = new Set<ServerContentListener>();

export function noteServerContentChanged(docNames: readonly string[] | undefined): void {
  for (const listener of listeners) listener(docNames);
}

export function subscribeServerContentChanges(listener: ServerContentListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
