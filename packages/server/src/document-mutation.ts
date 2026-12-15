import type * as Y from 'yjs';
import { AsyncMutex } from './async-mutex.ts';

const pendingMutations = new WeakMap<Y.Doc, AsyncMutex>();

function documentMutation(document: Y.Doc): AsyncMutex {
  let gate = pendingMutations.get(document);
  if (gate === undefined) {
    gate = new AsyncMutex();
    pendingMutations.set(document, gate);
  }
  return gate;
}

export function acquireDocumentMutation(document: Y.Doc): Promise<() => void> {
  return documentMutation(document).acquire();
}

export function withDocumentMutation<T>(document: Y.Doc, mutate: () => Promise<T>): Promise<T> {
  return documentMutation(document).run(mutate);
}
