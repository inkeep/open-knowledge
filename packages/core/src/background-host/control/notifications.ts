import { z } from 'zod';
import {
  ARRIVAL_PAGE_SIZE,
  ARRIVAL_PAGES_PER_READ,
} from '../../public-api/notification-arrivals.ts';
import { UNKNOWN_KIND } from '../../public-api/response-union.ts';
import { NotificationSchema } from '../../public-api/schemas.ts';

const ARRIVALS_PER_ROUND = ARRIVAL_PAGE_SIZE * ARRIVAL_PAGES_PER_READ;

const TopicNotificationSchema = NotificationSchema.extend({
  subject: z.union([
    NotificationSchema.shape.subject,
    z.object({ kind: z.literal(UNKNOWN_KIND), raw: z.looseObject({ kind: z.string() }) }),
  ]),
});

export const NotificationsTopicEventSchema = z.object({
  kind: z.literal('update').meta({
    description:
      'What the message is. Every message on this topic is an `update`: notifications new since the stored mark, a changed unread total, or the first round after a subscribe.',
  }),
  cloudOrigin: z.string().meta({
    description: 'The origin of the Cloud server the account is signed in to.',
  }),
  accountId: z.string().meta({
    description: 'The signed-in account the notifications belong to, as the account read names it.',
  }),
  serverTime: z.iso.datetime().nullable().meta({
    description:
      'The Cloud server’s time when it answered the round’s last read of the notification list, from that answer’s `Date` header; `null` when the answer carried no readable date.',
  }),
  items: z.array(TopicNotificationSchema).meta({
    description: `Unread notifications above the account’s stored mark, the newest notification seen before, which outlasts a restart and a time with no subscriber, so they can be older than the previous message; none on the account’s first round or when nothing is new. A round reads at most the ${ARRIVALS_PER_ROUND} newest, so the older part of a larger burst is never published. Items are newest first, as read by the public API client. For an unfamiliar subject kind, \`subject\` is \`{ kind: 'unknown', raw }\`, where \`raw\` is the original subject. When a round’s notifications do not fit one message, they are split across messages, each in exactly one. After a first round that found no unread notifications the stored mark is empty, so an old unread notification that becomes visible later, such as when access to its brain returns, is published as new: a subscriber that wants only recent activity compares each item’s \`updatedAt\` with \`serverTime\`.`,
  }),
  unread: z.number().int().nonnegative().meta({
    description:
      'The account’s unread total: how many single notifications are unread across every workspace, the `totalCount` of an unread list with no workspace filter.',
  }),
});

export type NotificationsTopicEvent = z.infer<typeof NotificationsTopicEventSchema>;
