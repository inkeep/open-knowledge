import { Trans, useLingui } from '@lingui/react/macro';
import { useState } from 'react';
import { renderEntityNameList } from '@/components/entity-name';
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
import { signedInAccountUnacknowledgedWritingNames } from '@/lib/pending-brain-record';

export function useSignOutWritingConfirmation(signOutAction: () => void) {
  const { i18n } = useLingui();
  const [confirmingSignOut, setConfirmingSignOut] = useState(false);
  const [writingBrains, setWritingBrains] = useState<readonly string[]>([]);
  const requestSignOut = () => {
    const names = signedInAccountUnacknowledgedWritingNames();
    if (names.length === 0) {
      signOutAction();
      return;
    }
    setWritingBrains(names);
    setConfirmingSignOut(true);
  };
  const brains = renderEntityNameList(writingBrains, i18n.locale);
  return {
    requestSignOut,
    dialog: (
      <AlertDialog open={confirmingSignOut} onOpenChange={setConfirmingSignOut}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <Trans>Sign out before your writing reaches {brains}?</Trans>
            </AlertDialogTitle>
            <AlertDialogDescription>
              <Trans>
                Writing that hasn't reached a brain yet stays on this device, and is added the next
                time you sign in here and open the brain you wrote it in.
              </Trans>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>
              <Trans>Stay signed in</Trans>
            </AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                setConfirmingSignOut(false);
                signOutAction();
              }}
            >
              <Trans>Sign out</Trans>
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    ),
  };
}
