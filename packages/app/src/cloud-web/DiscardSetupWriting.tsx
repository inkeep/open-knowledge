import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import { useState } from 'react';
import {
  confirmationReturnFocus,
  useConfirmationRequest,
} from '@/components/confirmation/confirmation-request';
import { renderEntityName } from '@/components/entity-name';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/base-alert-dialog';
import { Button } from '@/components/ui/base-button';
import type { FailedPendingBrain } from '@/lib/pending-brain-record';
import { discardPendingWriting } from '@/lib/pending-brain-recovery';
import { renderLocalizedMessage } from '@/lib/render-localized-message';
import { toast, toastId } from '@/lib/toast';

export function DiscardSetupWriting({
  accountId,
  writing,
  size,
  variant = 'ghost-mono',
  focusAfterDiscard,
}: {
  accountId: string;
  writing: FailedPendingBrain;
  size?: 'sm';
  variant?: 'ghost' | 'ghost-mono';
  focusAfterDiscard?: () => HTMLElement | null;
}) {
  const { t } = useLingui();
  const { request, ask, close, settle } = useConfirmationRequest<string>();
  const [discarding, setDiscarding] = useState(false);
  const brainName = writing.name;
  const discard = async () => {
    if (discarding) return;
    setDiscarding(true);
    const id = toastId(`pending-writing-discard:${writing.brainId}`);
    const discarded = await discardPendingWriting(accountId, writing.brainId).then(
      () => true,
      (error: unknown) => {
        console.warn('[create-brain] the writing could not be discarded', error);
        return false;
      },
    );
    setDiscarding(false);
    if (!discarded) {
      toast.show({ id, tone: 'error', title: t`Your writing couldn't be discarded. Try again.` });
      close();
      return;
    }
    settle();
    toast.show({
      id,
      tone: 'success',
      title: renderLocalizedMessage(msg({ message: 'Discarded your writing for {brainName}.' }), {
        brainName: renderEntityName(brainName),
      }),
    });
    focusAfterDiscard?.()?.focus({ preventScroll: true });
  };
  return (
    <>
      <Button
        variant={variant}
        size={size}
        onClick={(event) => ask(writing.brainId, event.currentTarget)}
      >
        <Trans>Discard</Trans>
      </Button>
      <AlertDialog
        open={request?.open === true}
        onOpenChange={(next) => {
          if (!next && !discarding) close();
        }}
      >
        <AlertDialogContent
          finalFocus={() =>
            request === null
              ? true
              : (confirmationReturnFocus(request, null) ?? focusAfterDiscard === undefined)
          }
        >
          <AlertDialogHeader>
            <AlertDialogTitle>
              <Trans>Discard your writing for {brainName}?</Trans>
            </AlertDialogTitle>
            <AlertDialogDescription>
              <Trans>It is removed from this device and can't be recovered.</Trans>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>
              <Trans>Keep it</Trans>
            </AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              aria-disabled={discarding || undefined}
              onClick={() => void discard()}
            >
              <Trans>Discard writing</Trans>
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
