import { Trans } from '@lingui/react/macro';
import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { HeaderBanner } from '@/components/HeaderBanner';
import { NoticeActionControl } from '@/components/notice-card';
import { type BrainBootstrap, presentBrainBootstrap } from '@/lib/api-config';
import {
  brainAdmissionAllowed,
  pauseBrainAdmission,
  recheckBrainAccess,
  releaseBrainAdmission,
} from '@/lib/brain-admission';
import {
  getBrowserBrainPrincipal,
  isDesktopPage,
  setBrowserBrainEntryAccess,
  setBrowserBrainId,
  useBrowserBrainId,
} from '@/lib/brain-capabilities';
import { enterBrain, getBrainScope, setBrainDataPath, switchBrainScope } from '@/lib/brain-scope';
import { saveBrainWorkBeforeSwitch, useAccountSessionEnded } from '@/lib/brain-session-ended';
import { startEarlyCollaboration } from '@/lib/cloud-startup';
import { watchCollaborationSignOut } from '@/lib/collaboration-identity';
import type { CloudBrainRef } from '@/lib/data/clients/clients';
import { configuredClients } from '@/lib/data/clients/installed-clients';
import { useRecordFirstOpen } from '@/lib/data/opened-brains';
import { queryClient, refreshReads } from '@/lib/data/query-client';
import { resourceFamilyKey } from '@/lib/data/resource';
import { offlineRouteEntry } from '@/lib/offline-routes';
import { pageAccountId } from '@/lib/page-account';
import { presentPendingBrain } from '@/lib/pending-brain-presentation';
import { documentAccess, shareBrain } from '@/lib/share/share-reads';
import { BrainSkeleton } from './BrainSkeleton';
import { type BrainAccessClassification, brainAccessPermissions } from './brain-access';
import { startBrainData } from './brain-entry';
import {
  type AccessChangeNotice,
  accessChangeNotice,
  accessIdentity,
  accessPresentation,
  accessSubject,
  answeredCloudBrain,
  refusesSavedBrain,
  shownAccessAfter,
} from './brain-entry-state';
import { presentedBrainAccessAt, setPresentedBrainAccess } from './file-access';

function enteredBrain(
  access: BrainAccessClassification,
  brainPath: string,
): { readonly brain: CloudBrainRef; readonly name: string } | null {
  switch (access.kind) {
    case 'setting-up':
      return null;
    case 'offline':
      return isDesktopPage() ? null : offlineRouteEntry(brainPath, configuredClients().cloudServer);
    default:
      return answeredCloudBrain(access, configuredClients().cloudServer);
  }
}

function presentedBootstrap(
  access: BrainAccessClassification,
  brainId: string,
): BrainBootstrap | null {
  switch (access.kind) {
    case 'pending':
      return {
        kind: 'pending',
        projectId: brainId,
        workspaceId: access.record.workspaceId,
        projectName: access.record.name,
        principal: access.principal,
      };
    case 'saved':
      return {
        kind: 'saved',
        projectId: brainId,
        config: access.config,
        principal: access.principal,
      };
    default:
      return null;
  }
}

interface BoundaryProps {
  access: BrainAccessClassification;
  brainPath: string;
  children: (access: BrainAccessClassification) => ReactNode;
}

function PresentedAccess({
  access,
  brainPath,
  admitted,
  children,
}: Omit<BoundaryProps, 'children'> & { children: ReactNode; admitted: boolean }) {
  const brainId = useBrowserBrainId();
  useLayoutEffect(() => {
    const subject = accessSubject(access);
    if (subject !== null && brainId !== subject.brainId) return;
    setPresentedBrainAccess(brainPath, access);
    setBrowserBrainEntryAccess(brainAccessPermissions(access));
    if (subject !== null) presentPendingBrain(access.kind === 'pending' ? subject.brainId : null);
    if (subject !== null)
      presentBrainBootstrap(subject.brainId, presentedBootstrap(access, subject.brainId));
    if ((access.kind === 'pending' || access.kind === 'saved') && brainAdmissionAllowed())
      pauseBrainAdmission();
    else if (admitted && accessPresentation(access).admitsCollaboration) releaseBrainAdmission();
  });
  return children;
}

function shownPrincipalAt(brainPath: string): string | null {
  const shown = presentedBrainAccessAt(brainPath);
  return shown === null ? null : (accessSubject(shown)?.principalId ?? null);
}

export function BrainAccessBoundary(props: BoundaryProps) {
  const principalId =
    accessSubject(props.access)?.principalId ??
    pageAccountId() ??
    shownPrincipalAt(props.brainPath);
  return <BrainEntryBoundary key={JSON.stringify([props.brainPath, principalId])} {...props} />;
}

function BrainEntryBoundary({ access, brainPath, children }: BoundaryProps) {
  const [shown, setShown] = useState<BrainAccessClassification | null>(null);
  const [resetting, setResetting] = useState(false);
  const [saveAttempt, setSaveAttempt] = useState(0);
  const candidate = shownAccessAfter(shown, access);
  const nextIdentity = accessIdentity(candidate);
  const shownIdentity = shown === null ? null : accessIdentity(shown);
  useEffect(() => {
    if (candidate.kind === 'member' && !isDesktopPage()) return watchCollaborationSignOut();
  }, [candidate.kind]);
  useEffect(() => {
    void saveAttempt;
    if (shownIdentity === nextIdentity) {
      if (shown !== candidate) setShown(candidate);
      return;
    }
    let current = true;
    if (shown !== null) {
      pauseBrainAdmission();
      void saveBrainWorkBeforeSwitch({
        retry: () => {
          setSaveAttempt((attempt) => attempt + 1);
        },
        unsent: refusesSavedBrain(shown, candidate) ? 'refused' : 'kept',
      }).then((saved) => {
        if (current && saved) {
          setShown(null);
          setResetting(true);
        }
      });
    } else {
      const previousPrincipal = getBrowserBrainPrincipal();
      const subject = accessSubject(candidate);
      const principalChanged =
        previousPrincipal !== null &&
        subject !== null &&
        previousPrincipal.id !== subject.principalId;
      if (resetting || principalChanged) switchBrainScope(getBrainScope());
      if (subject !== null) {
        setBrainDataPath(subject.brainId);
        setBrowserBrainId(subject.brainId);
      }
      const entered = enteredBrain(candidate, brainPath);
      if (entered !== null) enterBrain(entered);
      if (candidate.kind === 'member' && candidate.brain.status === 'ready' && !isDesktopPage()) {
        startBrainData(candidate.brain.id, candidate.principalId);
        if (entered !== null) startEarlyCollaboration(entered.brain);
      }
      setShown(candidate);
      setResetting(false);
    }
    return () => {
      current = false;
    };
  }, [candidate, nextIdentity, shown, shownIdentity, resetting, saveAttempt, brainPath]);
  const presented = shownIdentity === nextIdentity ? candidate : shown;
  useRecordFirstOpen(
    presented?.kind === 'member' ? enteredBrain(presented, brainPath)?.brain : undefined,
  );
  const previous = useRef<BrainAccessClassification | null>(null);
  const [notice, setNotice] = useState<AccessChangeNotice>(null);
  useLayoutEffect(() => {
    if (presented === null) return;
    const last = previous.current;
    setNotice((current) => accessChangeNotice(current, last, presented));
    const permissionReads = [resourceFamilyKey(shareBrain), resourceFamilyKey(documentAccess)];
    if (last?.kind === 'pending' && presented.kind === 'member')
      for (const queryKey of permissionReads) void queryClient.resetQueries({ queryKey });
    if (
      last?.kind === 'member' &&
      presented.kind === 'member' &&
      JSON.stringify(last.brain) !== JSON.stringify(presented.brain)
    )
      refreshReads(queryClient, permissionReads);
    previous.current = presented;
  }, [presented]);
  const [retryPending, setRetryPending] = useState(false);
  const contentRef = useRef<HTMLDivElement>(null);
  const accountSessionEnded = useAccountSessionEnded();
  const unverified = !accountSessionEnded && access.kind === 'unavailable' && candidate !== access;
  const [unverifiedDismissed, setUnverifiedDismissed] = useState(false);
  if (!unverified && unverifiedDismissed) setUnverifiedDismissed(false);
  return (
    <div ref={contentRef} tabIndex={-1} className="flex min-h-0 flex-1 flex-col outline-none">
      {notice !== null && (
        <HeaderBanner
          severity="info"
          testId="access-changed-notice"
          onDismiss={() => setNotice(null)}
        >
          {notice === 'file' ? (
            <Trans>Your brain access changed. You can view this shared file.</Trans>
          ) : (
            <Trans>Your brain access changed. You can view this brain.</Trans>
          )}
        </HeaderBanner>
      )}
      {unverified && !unverifiedDismissed && (
        <HeaderBanner
          severity="info"
          testId="access-unverified-notice"
          onDismiss={() => setUnverifiedDismissed(true)}
          actions={
            <NoticeActionControl
              variant="outline"
              focusableWhenDisabled={false}
              action={{
                kind: 'retry',
                busy: retryPending,
                onSelect: async () => {
                  setRetryPending(true);
                  await recheckBrainAccess().finally(() => {
                    setRetryPending(false);
                    contentRef.current?.focus();
                  });
                },
              }}
            />
          }
        >
          <Trans>Access could not be checked. You can keep working.</Trans>
        </HeaderBanner>
      )}
      {presented === null ? (
        <BrainSkeleton />
      ) : (
        <PresentedAccess
          access={presented}
          brainPath={brainPath}
          admitted={shownIdentity === nextIdentity}
        >
          {children(presented)}
        </PresentedAccess>
      )}
    </div>
  );
}
