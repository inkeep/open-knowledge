import { Trans } from '@lingui/react/macro';
import { Lock } from 'lucide-react';
import type { ReactNode } from 'react';
import { Button } from '@/components/ui/base-button';
import { cn } from '@/lib/utils';

function MediaNotice({
  role,
  className,
  children,
}: {
  role?: 'alert';
  className?: string;
  children: ReactNode;
}) {
  return (
    <div
      role={role}
      className={cn(
        'flex items-center gap-3 rounded-lg border bg-muted/40 px-3 py-2 text-sm text-muted-foreground',
        className,
      )}
    >
      {children}
    </div>
  );
}

interface MediaUnavailableProps {
  onRetry: () => void;
  className?: string;
}

export function MediaUnavailable({ onRetry, className }: MediaUnavailableProps) {
  return (
    <MediaNotice role="alert" className={className}>
      <span>
        <Trans>Couldn't load this media.</Trans>
      </span>
      <Button variant="outline" size="sm" onClick={onRetry}>
        <Trans>Retry</Trans>
      </Button>
    </MediaNotice>
  );
}

export function MediaNotShared({ className }: { className?: string }) {
  return (
    <MediaNotice className={cn('gap-2', className)}>
      <Lock className="size-4 shrink-0" aria-hidden="true" />
      <span>
        <Trans>Not shared with you</Trans>
      </span>
    </MediaNotice>
  );
}
