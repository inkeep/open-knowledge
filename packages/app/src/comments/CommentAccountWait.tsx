import { useLingui } from '@lingui/react/macro';
import { useId } from 'react';
import type { WriteHoldNotice } from '@/components/BrainOpenStatus';

export function useCommentAccountWait(waitingOn: 'account' | null): WriteHoldNotice | null {
  const { t } = useLingui();
  const reasonId = useId();
  return waitingOn === 'account'
    ? {
        reason: t`Waiting for your account to load before saving this text on this device.`,
        reasonId,
      }
    : null;
}

export function CommentAccountWait({ wait }: { wait: WriteHoldNotice | null }) {
  if (wait === null) return null;
  return (
    <p id={wait.reasonId} role="status" className="text-xs text-muted-foreground">
      {wait.reason}
    </p>
  );
}
