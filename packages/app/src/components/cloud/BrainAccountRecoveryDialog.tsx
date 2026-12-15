import { Trans } from '@lingui/react/macro';
import {
  type MouseEvent,
  type ReactElement,
  type RefObject,
  useEffect,
  useRef,
  useState,
} from 'react';
import { Button } from '@/components/ui/base-button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/base-dialog';
import { Spinner } from '@/components/ui/spinner';
import {
  leaveDocumentAfterBrainSave,
  retryBrainLogin,
  useBrainNavigationState,
} from '@/lib/brain-session-ended';
import { useSyncDotShowsAccountProblems } from '@/lib/sync-dot-shown-status';
import { ABOVE_APP_LAYERS } from './above-app-layers';
import { type RecoveryDialogView, recoveryDialogView } from './recovery-dialog-state';

const SAVING_DIALOG_DELAY_MS = 500;

export function BrainAccountRecoveryDialog({
  settingsPage = false,
}: {
  settingsPage?: boolean;
}): ReactElement | null {
  const navigation = useBrainNavigationState();
  const dialogRef = useRef<HTMLDivElement>(null);
  const { saving, presented } = navigation;
  const [slowSave, setSlowSave] = useState(false);
  useEffect(() => {
    if (!saving) {
      setSlowSave(false);
      return;
    }
    const timer = setTimeout(() => setSlowSave(true), SAVING_DIALOG_DELAY_MS);
    return () => clearTimeout(timer);
  }, [saving]);
  const accountOnSyncDot = useSyncDotShowsAccountProblems();
  const view = recoveryDialogView({ navigation, slowSave, accountOnSyncDot });
  const shown = view.kind !== 'hidden' && view.kind !== 'blocking';
  const [wasShown, setWasShown] = useState(false);
  const [raised, setRaised] = useState(false);
  if (shown !== wasShown) {
    setWasShown(shown);
    if (shown) setRaised(presented);
  }
  if (raised && !presented) setRaised(false);
  const desktop = window.okDesktop !== undefined;
  switch (view.kind) {
    case 'hidden':
      return null;
    case 'blocking':
      return (
        <div
          aria-busy="true"
          className="fixed inset-0 z-50 cursor-progress"
          data-testid="project-saving-blocker"
        />
      );
    case 'saving':
    case 'finishing':
    case 'save-failed':
    case 'sign-in':
    case 'account-changed':
      return (
        <Dialog open onOpenChange={() => undefined}>
          <DialogContent
            ref={dialogRef}
            showCloseButton={false}
            className={raised ? ABOVE_APP_LAYERS : undefined}
            overlayClassName={raised ? ABOVE_APP_LAYERS : undefined}
          >
            <DialogHeader>
              <DialogTitle>
                <RecoveryTitle kind={view.kind} />
              </DialogTitle>
              <DialogDescription>
                <RecoveryDescription
                  kind={view.kind}
                  desktop={desktop}
                  settingsPage={settingsPage}
                />
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <RecoveryAction kind={view.kind} dialogRef={dialogRef} />
            </DialogFooter>
          </DialogContent>
        </Dialog>
      );
  }
}

type RecoveryDialogKind = Exclude<RecoveryDialogView['kind'], 'hidden' | 'blocking'>;

function RecoveryTitle({ kind }: { kind: RecoveryDialogKind }): ReactElement {
  switch (kind) {
    case 'finishing':
      return <Trans>Finishing up</Trans>;
    case 'saving':
      return <Trans>Saving your edits</Trans>;
    case 'save-failed':
      return <Trans>Couldn't save your edits</Trans>;
    case 'sign-in':
      return <Trans>You're signed out</Trans>;
    case 'account-changed':
      return <Trans>Your account changed</Trans>;
  }
}

function RecoveryDescription({
  kind,
  desktop,
  settingsPage,
}: {
  kind: RecoveryDialogKind;
  desktop: boolean;
  settingsPage: boolean;
}): ReactElement {
  switch (kind) {
    case 'finishing':
    case 'sign-in':
      return <Trans>Your edits are saved on this device.</Trans>;
    case 'saving':
      return desktop ? (
        <Trans>Keep this window open while your edits are saved on this device.</Trans>
      ) : (
        <Trans>Keep this tab open while your edits are saved on this device.</Trans>
      );
    case 'save-failed':
      return desktop ? (
        <Trans>
          Your edits could not be saved on this device. Try again before closing this window, or
          your unsaved edits will be lost.
        </Trans>
      ) : (
        <Trans>
          Your edits could not be saved on this device. Keep this tab open and try again.
        </Trans>
      );
    case 'account-changed':
      return settingsPage ? (
        <Trans>Reload to continue with the signed-in account.</Trans>
      ) : (
        <Trans>
          Reload to continue with the signed-in account. Your pending edits will stay saved for the
          original account.
        </Trans>
      );
  }
}

function RecoveryAction({
  kind,
  dialogRef,
}: {
  kind: RecoveryDialogKind;
  dialogRef: RefObject<HTMLDivElement | null>;
}): ReactElement {
  function activate(event: MouseEvent<HTMLButtonElement>): void {
    const button = event.currentTarget;
    if (button.ownerDocument.activeElement === button) {
      dialogRef.current?.focus({ preventScroll: true });
    }
    if (kind === 'account-changed') {
      leaveDocumentAfterBrainSave(() => window.location.reload(), 'reload');
    } else {
      retryBrainLogin();
    }
  }

  switch (kind) {
    case 'saving':
    case 'finishing':
      return <Spinner />;
    case 'save-failed':
      return (
        <Button autoFocus onClick={activate}>
          <Trans>Try again</Trans>
        </Button>
      );
    case 'sign-in':
      return (
        <Button autoFocus onClick={activate}>
          <Trans>Sign in again</Trans>
        </Button>
      );
    case 'account-changed':
      return (
        <Button autoFocus onClick={activate}>
          <Trans>Reload</Trans>
        </Button>
      );
  }
}
