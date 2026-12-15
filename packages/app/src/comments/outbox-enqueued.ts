import type { CommentDraftScope, QueuedCommentOperation } from './comment-draft-repository';

export interface CommentOutboxEnqueued extends QueuedCommentOperation {
  readonly scope: CommentDraftScope;
}

type CommentOutboxEnqueuedListener = (enqueued: CommentOutboxEnqueued) => void;

const listeners = new Set<CommentOutboxEnqueuedListener>();

export function subscribeCommentOutboxEnqueued(
  listener: CommentOutboxEnqueuedListener,
): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function announceCommentOutboxEnqueued(enqueued: CommentOutboxEnqueued): void {
  for (const listener of listeners) listener(enqueued);
}
