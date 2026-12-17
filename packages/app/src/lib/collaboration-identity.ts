import './desktop-bridge-types';
import { subscribeAccountSignOut } from './account-sign-out';
import { isAppUpdateRequired, subscribeAppUpdateRequired } from './app-update-required';
import { brainAdmissionAllowed, subscribeBrainAdmission } from './brain-admission';
import {
  getBrowserBrainId,
  getBrowserBrainPrincipal,
  subscribeBrowserBrain,
} from './brain-capabilities';
import { getBrainScope, subscribeShownBrain } from './brain-scope';
import {
  beginBrainSessionSignOut,
  brainSessionCollaborationAllowed,
  reportAccountSignOutMessage,
  subscribeBrainSession,
} from './brain-session-ended';
import type { CollaborationSession } from './collaboration-session';

export function watchCollaborationSignOut(): () => void {
  return subscribeAccountSignOut((waitUntilSettled) => {
    if (!brainSessionCollaborationAllowed()) return;
    beginBrainSessionSignOut();
    reportAccountSignOutMessage(getBrainScope().brainPath ?? '', waitUntilSettled);
  });
}

export function bindCollaborationIdentity(
  session: CollaborationSession,
  desktop: object | undefined = typeof window === 'undefined' ? undefined : window.okDesktop,
  admission: 'project' | 'file' = 'project',
): () => void {
  const principalId = getBrowserBrainPrincipal()?.id ?? null;
  const brainId = getBrowserBrainId();
  let disposed = false;
  const apply = () => {
    if (disposed) return;
    if (
      (admission === 'file' || brainAdmissionAllowed()) &&
      brainSessionCollaborationAllowed() &&
      !isAppUpdateRequired() &&
      getBrowserBrainId() === brainId &&
      (getBrowserBrainPrincipal()?.id ?? null) === principalId
    ) {
      session.restoreIdentity();
    } else {
      session.withdrawIdentity();
    }
  };
  const unsubscribeBrain = subscribeBrowserBrain(apply);
  const unsubscribeSession = subscribeBrainSession(apply);
  const unsubscribeShownBrain = subscribeShownBrain(apply);
  const unsubscribeAdmission = subscribeBrainAdmission(apply);
  const unsubscribeUpdateRequired = subscribeAppUpdateRequired(apply);
  const unsubscribeSignOut =
    desktop === undefined && brainId !== null ? watchCollaborationSignOut() : undefined;
  apply();
  return () => {
    disposed = true;
    unsubscribeBrain();
    unsubscribeSession();
    unsubscribeShownBrain();
    unsubscribeAdmission();
    unsubscribeUpdateRequired();
    unsubscribeSignOut?.();
  };
}
