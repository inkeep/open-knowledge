import { type CommentsService, commentAuthorName } from '@inkeep/openknowledge-core/comments-api';
import type { CC1Broadcaster } from '@inkeep/openknowledge-server';
import type { CommentEvent } from '@inkeep/openknowledge-server/comments-api';
import { getLogger } from '@inkeep/openknowledge-server/storage-runtime';

export interface AgentReplyAnnouncerOptions {
  readonly store: Pick<CommentsService, 'read'>;
  readonly broadcaster: Pick<CC1Broadcaster, 'emitAgentReply'>;
}

const ANNOUNCED_REPLIES_REMEMBERED = 256;

function documentTitle(docName: string | null): string | null {
  return docName?.split('/').at(-1) || docName || null;
}

export function createAgentReplyAnnouncer(
  options: AgentReplyAnnouncerOptions,
): (event: CommentEvent) => void {
  const announce = async (
    event: Extract<CommentEvent, { action: 'created' | 'replied' | 'edited' }>,
  ): Promise<'settled' | 'unread'> => {
    const found = await options.store.read({ threadId: event.thread.threadId });
    if (!found.ok) return 'unread';
    const writers = new Set(
      found.thread.messages
        .filter((message) => message.credit.actor === null)
        .map((message) => message.createdBy),
    );
    const people = new Set(
      event.recipients
        .map((recipient) => recipient.principalId)
        .filter((principalId) => writers.has(principalId)),
    );
    if (people.size === 0) return 'settled';
    const reply = found.thread.messages.find((message) => message.id === event.messageId);
    options.broadcaster.emitAgentReply(
      {
        threadId: event.thread.threadId,
        title: documentTitle(event.thread.docName),
        agentName: (reply && commentAuthorName(reply.credit)) || null,
      },
      { principalIds: people },
    );
    return 'settled';
  };

  const announced = new Set<string>();
  const announcing = new Set<string>();
  const remember = (messageId: string): void => {
    announced.add(messageId);
    if (announced.size > ANNOUNCED_REPLIES_REMEMBERED)
      for (const oldest of announced) {
        announced.delete(oldest);
        break;
      }
  };

  return (event) => {
    if (event.action !== 'replied' || event.actor.kind !== 'agent') return;
    const { messageId } = event;
    if (announced.has(messageId) || announcing.has(messageId)) return;
    announcing.add(messageId);
    announce(event)
      .then((outcome) => {
        if (outcome === 'settled') remember(messageId);
      })
      .catch((error: unknown) => {
        getLogger('agent-reply').warn({ err: error }, 'Agent reply announcement failed');
      })
      .finally(() => announcing.delete(messageId));
  };
}
