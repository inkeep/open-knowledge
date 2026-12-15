import {
  isThreadSavedLogFailureReason,
  type ThreadSavedLogFailureReason,
  type ThreadSavedLogIssue,
} from '@inkeep/openknowledge-core/acp/thread-protocol';
import { useLingui } from '@lingui/react/macro';
import { TriangleAlert } from 'lucide-react';
import type { ReactNode } from 'react';
import { formatSentAt } from '@/components/acp/sent-at';
import { useActivityClock } from '@/lib/acp/activity-clock';

export function ThreadSavedLogNotice({
  issue,
}: {
  issue: ThreadSavedLogIssue | undefined;
}): ReactNode {
  const { i18n, t } = useLingui();
  const now = useActivityClock();

  const causeOf = (reason: ThreadSavedLogFailureReason): string => {
    switch (reason) {
      case 'disk-full':
        return t`The disk ran out of space.`;
      case 'not-writable':
        return t`OpenKnowledge couldn't write to its chat history folder.`;
      case 'write-failed':
        return t`Writing to the chat history failed.`;
      default:
        return reason satisfies never;
    }
  };

  const nextStepOf = (reason: ThreadSavedLogFailureReason): string => {
    switch (reason) {
      case 'disk-full':
        return t`To keep saving, free up disk space and start a new chat.`;
      case 'not-writable':
        return t`To keep saving, make the chat history folder writable and start a new chat.`;
      case 'write-failed':
        return t`To keep saving, start a new chat. The OpenKnowledge log has the details.`;
      default:
        return reason satisfies never;
    }
  };

  const describe = (saved: ThreadSavedLogIssue): { title: string; lines: string[] } => {
    const reason = isThreadSavedLogFailureReason(saved.reason) ? saved.reason : 'write-failed';
    const since = formatSentAt(saved.since, now, i18n.locale);
    if (saved.state === 'incomplete') {
      return {
        title: t`Part of this chat wasn't saved`,
        lines: [causeOf(reason), t`Some messages after ${since} are missing from its history.`],
      };
    }
    return {
      title: t`This chat isn't being saved`,
      lines: [
        causeOf(reason),
        t`Messages since ${since} won't be kept after OpenKnowledge restarts, even if you fix this.`,
        nextStepOf(reason),
      ],
    };
  };

  const notice = issue === undefined ? null : describe(issue);
  return (
    <div role="status" aria-live="polite" data-testid="agent-thread-saved-log-region">
      {notice !== null ? (
        <div
          className="flex items-start gap-2 border-warning/30 border-t bg-warning/5 px-3 py-1.5 text-warning text-xs"
          data-testid="agent-thread-saved-log"
        >
          <TriangleAlert aria-hidden="true" className="mt-0.5 size-3.5 shrink-0" />
          <div className="flex-1">
            <p className="font-medium" data-testid="agent-thread-saved-log-title">
              {notice.title}
            </p>
            <p data-testid="agent-thread-saved-log-detail">{notice.lines.join(' ')}</p>
          </div>
        </div>
      ) : null}
    </div>
  );
}
