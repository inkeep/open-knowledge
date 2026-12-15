import { useLingui } from '@lingui/react/macro';
import { beginCommentDraftSignOut } from '@/comments/comment-draft-lifecycle';
import { purgeSignedOutCommentDrafts } from '@/comments/comment-draft-sign-out';
import {
  broadcastAccountSignOut,
  broadcastAccountSignOutSettled,
  SIGN_OUT_REQUEST_TIMEOUT_MS,
} from '@/lib/account-sign-out';
import { useControlPlane } from '@/lib/brain-capabilities';
import {
  beginBrainSessionSignOut,
  cancelBrainSessionSignOut,
  finishRetainedBrainSignOut,
  leaveDocument,
  navigateAfterBrainSave,
} from '@/lib/brain-session-ended';
import { endAccountSession } from '@/lib/data/resource';
import { launcherAfterSignOut, signOutOutcome } from '@/lib/launcher-url';
import { toast } from '@/lib/toast';

export function useCloudWindowSignOut(
  principal: { readonly id: string } | null,
): (() => void) | null {
  const { t } = useLingui();
  const controlPlane = useControlPlane();
  const links = controlPlane.kind === 'cloud' ? controlPlane.links : null;
  if (links === null || principal === null) return null;
  const principalId = principal.id;

  return () => {
    if (!beginBrainSessionSignOut()) return;
    broadcastAccountSignOut();
    let settled = false;
    const announceSettled = () => {
      if (settled) return;
      settled = true;
      broadcastAccountSignOutSettled();
    };
    let signedOutRemotely = false;
    void navigateAfterBrainSave(async (): Promise<false | undefined> => {
      const browserSignOut = await fetch('/auth/sign-out', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
        signal: AbortSignal.timeout(SIGN_OUT_REQUEST_TIMEOUT_MS),
      }).catch(() => null);
      announceSettled();
      const outcome = signOutOutcome(
        browserSignOut?.ok ? await browserSignOut.json().catch(() => null) : null,
      );
      if (browserSignOut?.status !== 401 && outcome !== null) {
        toast.show({ title: t`Connection error — try again`, tone: 'error' });
        return false;
      }
      signedOutRemotely = true;
      beginCommentDraftSignOut();
      await Promise.all([endAccountSession(), purgeSignedOutCommentDrafts(principalId)]);
      await leaveDocument(() => window.location.assign(launcherAfterSignOut()));
      return finishRetainedBrainSignOut();
    }, 'sign-out').then((navigated) => {
      announceSettled();
      if (!navigated && !signedOutRemotely) cancelBrainSessionSignOut();
    });
  };
}
