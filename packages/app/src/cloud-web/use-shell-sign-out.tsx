import { useLingui } from '@lingui/react/macro';
import { type RegisteredRouter, useRouter } from '@tanstack/react-router';
import { type ReactNode, useRef } from 'react';
import { beginCommentDraftSignOut } from '@/comments/comment-draft-lifecycle';
import { purgeSignedOutCommentDrafts } from '@/comments/comment-draft-sign-out';
import { useSignOutPendingUploads } from '@/components/cloud/SignOutPendingUploadsDialog';
import { type SignOutOutcome, useSignOut } from '@/components/launcher/use-sign-out';
import { type ToastId, toast } from '@/lib/toast';
import { useDesktopSignOut } from './desktop-window/desktop-sign-out';
import { accountBridge } from './desktop-window/window-bridge';
import { useSignOutWritingConfirmation } from './use-sign-out-writing-confirmation';

export interface ShellSignOut {
  readonly busy: boolean;
  readonly requestSignOut: () => void;
  readonly dialogs: ReactNode;
  readonly dismissFailure: () => void;
}

export function useShellSignOut(
  accountId: string,
  signOutOnTheWeb: (() => void) | null,
): ShellSignOut {
  const { t } = useLingui();
  const leaveSignedOut = async () => {
    beginCommentDraftSignOut();
    await purgeSignedOutCommentDrafts(accountId);
  };
  const webSignOut = useSignOut(async (href) => {
    await leaveSignedOut();
    window.location.assign(href);
  });
  const desktopSignOut = useDesktopSignOut(leaveSignedOut);
  const router: RegisteredRouter | null = useRouter({ warn: false });
  const desktopWindow = router?.options.context?.windowKind !== undefined;
  const pendingUploads = useSignOutPendingUploads(
    desktopWindow ? () => accountBridge().signOutPending() : null,
  );

  const shownFailure = useRef<ToastId | null>(null);
  const dismissFailure = () => {
    if (shownFailure.current === null) return;
    toast.clear(shownFailure.current);
    shownFailure.current = null;
  };
  const signOutFromShell = async (signOut: () => Promise<SignOutOutcome | 'needs-you'>) => {
    if ((await signOut()) !== 'refused') return;
    dismissFailure();
    shownFailure.current = toast.show({
      title: t`You couldn't be signed out. Try again.`,
      tone: 'error',
      lifetime: { kind: 'until-closed' },
      actions: {
        main: {
          kind: 'retry',
          label: t`Try again`,
          onSelect: () => void signOutFromShell(signOut),
        },
      },
    });
  };
  const signOutAction = desktopWindow
    ? () =>
        pendingUploads.confirm(
          (pending) => void signOutFromShell(() => desktopSignOut.signOut(pending)),
        )
    : (signOutOnTheWeb ?? (() => void signOutFromShell(webSignOut.signOut)));
  const writingConfirmation = useSignOutWritingConfirmation(signOutAction);

  return {
    busy: desktopWindow ? desktopSignOut.busy : webSignOut.busy,
    requestSignOut: writingConfirmation.requestSignOut,
    dialogs: (
      <>
        {writingConfirmation.dialog}
        {pendingUploads.dialog}
      </>
    ),
    dismissFailure,
  };
}
