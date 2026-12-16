import { Trans, useLingui } from '@lingui/react/macro';
import { MessageSquare, RotateCcw } from 'lucide-react';
import { NamedAgentIcon } from '@/components/icons/AgentIcon';
import { Button } from '@/components/ui/base-button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/base-tooltip';
import { cn } from '@/lib/utils';
import type { CommentAgentRunState } from './comment-agent-state';
import { CommentHoverToolbar } from './comment-message-parts';

export type CommentAgentStatus = 'working' | 'needs-you' | 'ready' | 'stopped';

export function commentAgentStatus(
  state: CommentAgentRunState,
  threadResolved: boolean,
): CommentAgentStatus | null {
  return threadResolved ? null : state;
}

function useStatusWord(status: CommentAgentStatus): string {
  const { t } = useLingui();
  switch (status) {
    case 'working':
      return t`Working`;
    case 'needs-you':
      return t`Needs approval`;
    case 'ready':
      return t`Ready`;
    case 'stopped':
      return t`Stopped`;
    default: {
      const exhaustive: never = status;
      return exhaustive;
    }
  }
}

export function CommentAgentStatusLine({
  label,
  agentName,
  status,
  disabled,
  onRetry,
  onOpenChat,
}: {
  readonly label: string;
  readonly agentName: string;
  readonly status: CommentAgentStatus;
  readonly disabled: boolean;
  readonly onRetry: (() => void) | null;
  readonly onOpenChat: (() => void) | null;
}) {
  const { t } = useLingui();
  const word = useStatusWord(status);
  const asksForYou = status === 'needs-you';
  const finished = status === 'ready';
  return (
    <div
      className={finished ? 'sr-only' : 'group/comment-agent relative flex min-w-0 flex-col gap-1'}
    >
      <div className="flex min-w-0 items-start gap-2">
        {onOpenChat !== null && !asksForYou && !finished && (
          <CommentHoverToolbar on="agent">
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost"
                    aria-label={t`Open chat with ${label}`}
                    onClick={(event) => {
                      event.stopPropagation();
                      onOpenChat();
                    }}
                  />
                }
              >
                <MessageSquare aria-hidden="true" />
              </TooltipTrigger>
              <TooltipContent>
                <Trans>Open chat</Trans>
              </TooltipContent>
            </Tooltip>
          </CommentHoverToolbar>
        )}
        <span role="status" className="sr-only">
          {label} · {word}
        </span>
        <div aria-hidden="true" className="flex min-w-0 flex-1 flex-col gap-1">
          <div className="flex min-h-6 min-w-0 items-center gap-2">
            <span className="flex size-5.5 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground">
              <NamedAgentIcon agentName={agentName} width={14} height={14} />
            </span>
            <span className="min-w-0 truncate font-medium text-1sm text-foreground">{label}</span>
          </div>
          <span
            className={cn(
              'text-1sm text-muted-foreground',
              status === 'working' && 'motion-safe:shimmer-subtle',
            )}
          >
            {word}
          </span>
        </div>
      </div>
      {(onRetry !== null || (asksForYou && onOpenChat !== null)) && (
        <div className="flex flex-wrap gap-1.5">
          {onRetry !== null && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              aria-label={t`Retry ${label}`}
              disabled={disabled}
              onClick={(event) => {
                event.stopPropagation();
                onRetry();
              }}
            >
              <RotateCcw aria-hidden="true" />
              <Trans>Retry</Trans>
            </Button>
          )}
          {asksForYou && onOpenChat !== null && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              aria-label={t`Open chat with ${label}`}
              onClick={(event) => {
                event.stopPropagation();
                onOpenChat();
              }}
            >
              <MessageSquare aria-hidden="true" />
              <Trans>Open chat</Trans>
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
