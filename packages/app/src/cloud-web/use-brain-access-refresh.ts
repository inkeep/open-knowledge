import { useRouter } from '@tanstack/react-router';
import { useEffect } from 'react';
import { recheckBrainAccess, registerBrainAccessRecheck } from '@/lib/brain-admission';
import {
  type BrainAccess,
  getBrowserBrainPrincipal,
  isDesktopPage,
} from '@/lib/brain-capabilities';
import { refreshBrowserBrainAccess } from '@/lib/brain-principal';
import { brainSessionCollaborationAllowed } from '@/lib/brain-session-ended';
import { subscribeToReturn } from '@/lib/return-refresh';
import { recheckStorageNoticeOnReturn } from '@/lib/workspace-storage-refusal';
import { forgetBrainEntryAnswers } from './brain-entry';

export function useBrainAccessRefresh(): void {
  const router = useRouter();
  useEffect(() => {
    let principalRead: Promise<BrainAccess> | undefined;
    const stopRecheck = registerBrainAccessRecheck(async () => {
      forgetBrainEntryAnswers();
      const entry = router.invalidate({ sync: true });
      principalRead = getBrowserBrainPrincipal() === null ? undefined : refreshBrowserBrainAccess();
      await Promise.all([entry, principalRead]);
    });
    const onOnline = () => {
      void recheckBrainAccess();
    };
    window.addEventListener('online', onOnline);
    const stopReturns = subscribeToReturn(() => {
      const previousRead = principalRead;
      void recheckBrainAccess('passive');
      if (!isDesktopPage() && brainSessionCollaborationAllowed()) {
        recheckStorageNoticeOnReturn(principalRead === previousRead ? undefined : principalRead);
      }
    });
    return () => {
      stopRecheck();
      stopReturns();
      window.removeEventListener('online', onOnline);
    };
  }, [router]);
}
