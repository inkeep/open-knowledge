import { Trans, useLingui } from '@lingui/react/macro';
import { MessageSquare, RotateCcw } from 'lucide-react';
import { Badge } from '@/components/ui/base-badge';
import { Button } from '@/components/ui/base-button';
import { cn } from '@/lib/utils';
import type { CommentAgentRunState } from './comment-agent-state';

export type CommentAgentStatus = 'working' | 'needs-you' | 'ready' | 'stopped' | 'done';

export function commentAgentStatus(
  state: CommentAgentRunState,
  threadResolved: boolean,
): CommentAgentStatus {
  return threadResolved ? 'done' : state;
}

const STATUS_DOT_CLASSES: Record<CommentAgentStatus, string> = {
  working: 'bg-info motion-safe:animate-pulse',
  'needs-you': 'bg-warning',
  ready: 'bg-success',
  stopped: 'bg-destructive',
  done: 'bg-muted-foreground',
};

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
    case 'done':
      return t({ message: 'Done', context: 'agent request status' });
    default: {
      const exhaustive: never = status;
      return exhaustive;
    }
  }
}

function StatusDot({ status }: { readonly status: CommentAgentStatus }) {
  return (
    <span
      aria-hidden="true"
      className={cn('inline-block size-1.5 shrink-0 rounded-full', STATUS_DOT_CLASSES[status])}
    />
  );
}

export function CommentAgentStatusLine({
  label,
  status,
  disabled,
  onRetry,
  onOpenChat,
}: {
  readonly label: string;
  readonly status: CommentAgentStatus;
  readonly disabled: boolean;
  readonly onRetry: (() => void) | null;
  readonly onOpenChat: (() => void) | null;
}) {
  const { t } = useLingui();
  const word = useStatusWord(status);
  return (
    <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 self-end text-xs text-muted-foreground">
      <span role="status" className="flex min-w-0 items-center gap-1.5">
        <StatusDot status={status} />
        <span className="min-w-0 truncate">
          <span className="font-medium text-foreground">{label}</span>
          {' · '}
          {word}
        </span>
      </span>
      {onRetry !== null && (
        <Button
          type="button"
          size="xs"
          variant="ghost"
          aria-label={t`Retry ${label}`}
          disabled={disabled}
          onClick={(event) => {
            event.stopPropagation();
            onRetry();
          }}
          className="h-5 px-1.5 text-[11px]"
        >
          <RotateCcw aria-hidden="true" />
          <Trans>Retry</Trans>
        </Button>
      )}
      {onOpenChat !== null && (
        <Button
          type="button"
          size="xs"
          variant="ghost"
          aria-label={t`Open chat with ${label}`}
          onClick={(event) => {
            event.stopPropagation();
            onOpenChat();
          }}
          className="h-5 px-1.5 text-[11px]"
        >
          <MessageSquare aria-hidden="true" />
          <Trans>Open chat</Trans>
        </Button>
      )}
    </div>
  );
}

export function CommentAgentStatusBadge({ status }: { readonly status: CommentAgentStatus }) {
  const { t } = useLingui();
  const word = useStatusWord(status);
  return (
    <Badge variant="outline" className="h-6 gap-1.5 px-2 text-[11px]">
      <StatusDot status={status} />
      <span aria-hidden="true">{word}</span>
      <span className="sr-only">{t`Latest agent request: ${word}`}</span>
    </Badge>
  );
}
