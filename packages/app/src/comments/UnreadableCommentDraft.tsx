import { Trans } from '@lingui/react/macro';
import { type RefObject, useState } from 'react';
import { Button } from '@/components/ui/base-button';

export function UnreadableCommentDraft({
  onSetAside,
  inputRef,
}: {
  onSetAside: (beforeDismiss: () => void) => Promise<void>;
  inputRef: RefObject<{ focus(): void } | null>;
}) {
  const [status, setStatus] = useState<'idle' | 'pending' | 'failed'>('idle');
  async function setAside(button: HTMLElement) {
    const input = inputRef.current;
    setStatus('pending');
    try {
      await onSetAside(() => {
        if (button.ownerDocument.activeElement === button && inputRef.current === input)
          input?.focus();
      });
    } catch {
      setStatus('failed');
    }
  }
  return (
    <div className="flex flex-col items-start gap-1">
      <p role="alert" className="text-xs text-destructive">
        {status === 'failed' ? (
          <Trans>Couldn’t set the draft aside. Try again.</Trans>
        ) : (
          <Trans>
            This version can’t read a saved draft. Set it aside to continue writing. The draft will
            stay on this device.
          </Trans>
        )}
      </p>
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={status === 'pending'}
        focusableWhenDisabled
        onClick={(event) => void setAside(event.currentTarget)}
      >
        <Trans>Set draft aside</Trans>
      </Button>
    </div>
  );
}
