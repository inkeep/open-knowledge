import type { CommentThread } from '@inkeep/openknowledge-core/comments-api';

export function storedThread(thread: CommentThread): unknown {
  const { id: threadId, messages, ...rest } = thread;
  return {
    ...rest,
    threadId,
    messages: Array.isArray(messages)
      ? messages.map(({ id: messageId, ...message }) => ({ ...message, messageId }))
      : messages,
  };
}
