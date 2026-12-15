import type { CloudSignOutPendingChoice } from '@inkeep/openknowledge-core/desktop-bridge';
import { useRef, useState } from 'react';
import type { SignOutOutcome } from '@/components/launcher/use-sign-out';
import { leaveDocument, navigateAfterBrainSave } from '@/lib/brain-session-ended';
import { endAccountSession } from '@/lib/data/resource';
import { showBackgroundProcessMessage } from './background-process-message';
import { noteKeptFilesForNextPage, showKeptFilesNotice } from './kept-files-notice';
import { accountBridge } from './window-bridge';

type DesktopSignOutOutcome = SignOutOutcome | 'needs-you';

export function useDesktopSignOut(beforeLeaving: () => Promise<void>) {
  const [busy, setBusy] = useState(false);
  const attemptInFlight = useRef(false);
  const signOut = async (pending: CloudSignOutPendingChoice): Promise<DesktopSignOutOutcome> => {
    if (attemptInFlight.current) return 'busy';
    attemptInFlight.current = true;
    setBusy(true);
    const { promise, resolve } = Promise.withResolvers<DesktopSignOutOutcome>();
    let outcome: DesktopSignOutOutcome = 'busy';
    void navigateAfterBrainSave(async () => {
      const answer = await accountBridge()
        .signOut({ pending })
        .catch((error: unknown) => {
          console.warn('[desktop-sign-out] the sign-out request failed', error);
          return null;
        });
      if (answer?.kind !== 'signed-out') {
        outcome = 'refused';
        if (answer?.kind === 'background-process-needs-you') {
          showBackgroundProcessMessage();
          if (answer.uploadsKept) showKeptFilesNotice();
          outcome = 'needs-you';
        }
        return false;
      }
      outcome = 'leaving';
      await Promise.all([beforeLeaving(), endAccountSession()]);
      if (answer.uploadsKept) noteKeptFilesForNextPage();
      const unloading = leaveDocument(() => window.location.assign('/'));
      resolve(outcome);
      return unloading;
    }, 'sign-out').then(() => {
      if (outcome !== 'leaving') {
        attemptInFlight.current = false;
        setBusy(false);
      }
      resolve(outcome);
    });
    return promise;
  };
  return { busy, signOut };
}
