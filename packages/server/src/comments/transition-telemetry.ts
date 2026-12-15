import type {
  CommentOperation,
  CommentOperationResult,
  ThreadStatusEvent,
  ThreadStatusState,
} from '@inkeep/openknowledge-core/comments-api';
import { trace } from '@opentelemetry/api';
import { getLogger } from '../runtime-logger.ts';
import type { CommentsInvalidationAudience } from './authorization.ts';

type Transition<Trigger extends string, From extends string, To extends string> = {
  readonly trigger: Trigger;
  readonly from: From;
  readonly to: To;
  readonly durationMs: number;
};

export type CommentsSignalAudience =
  | 'principal'
  | 'everyone'
  | 'commenters'
  | 'last-known-commenters'
  | 'trusted-commenters';

type InvalidationTrigger = CommentsInvalidationAudience['kind'];

type InvalidationTransition =
  | (Transition<InvalidationTrigger, 'resolving', 'signalled'> & {
      readonly audience: CommentsSignalAudience;
    })
  | (Transition<InvalidationTrigger, 'resolving', 'dropped'> & { readonly audience: 'none' })
  | (Transition<InvalidationTrigger, 'signalled', 'topped-up'> & {
      readonly audience: 'newcomers';
    })
  | (Transition<InvalidationTrigger, 'signalled', 'settled'> & {
      readonly audience: 'commenters' | 'last-known-commenters';
    });

export interface CommentsTransitions {
  readonly thread_status: Transition<ThreadStatusEvent, ThreadStatusState, ThreadStatusState>;
  readonly operation: Transition<
    CommentOperation['kind'],
    'requested',
    CommentOperationResult['state']
  >;
  readonly invalidation: InvalidationTransition;
}

const log = getLogger('comments.transitions');

export function reportCommentsTransition<Machine extends keyof CommentsTransitions>(
  machine: Machine,
  transition: CommentsTransitions[Machine],
): void {
  const event = `comments.${machine}.transition`;
  trace.getActiveSpan()?.addEvent(event, { ...transition });
  log.info(
    { event, ...transition },
    `Comment ${machine} ${transition.from} -> ${transition.to} on ${transition.trigger}`,
  );
}
