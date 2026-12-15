import { hashKey } from '@tanstack/react-query';
import { subscribeAccountSignOut } from '@/lib/account-sign-out';
import { getShownBrain, shownOnThisComputer, subscribeShownBrain } from '@/lib/brain-scope';
import {
  brainSessionCollaborationAllowed,
  subscribeBrainSession,
  waitUntilAccountSignOutSettles,
} from '@/lib/brain-session-ended';
import type { SessionAnswer } from '@/lib/data/clients/clients';
import { queryClient } from '@/lib/data/query-client';
import { SIGNED_IN_SESSION_KEY } from '@/lib/data/query-roots';
import { sentryConfigured, setSentrySignedIn } from '@/sentry';
import { frontendTelemetryConfigured, setFrontendTelemetrySignedIn } from '@/telemetry';
import { posthogConfigured, setPostHogAccount, setPostHogCapturePaused } from './posthog';
import { pathOnThisComputer } from './this-computer-paths';

function windowOnThisComputer(): boolean {
  return shownOnThisComputer(getShownBrain()) || pathOnThisComputer(window.location.pathname);
}

export function watchAccountTelemetry(): () => void {
  if (!posthogConfigured && !frontendTelemetryConfigured && !sentryConfigured) return () => {};
  const queryHash = hashKey(SIGNED_IN_SESSION_KEY);
  let pendingSignOuts = 0;
  let verificationAllowed = brainSessionCollaborationAllowed();
  let verifiedAccountId: string | null = null;

  const pauseCapture = () => {
    setSentrySignedIn(false);
    setFrontendTelemetrySignedIn(false);
    setPostHogCapturePaused(true);
  };
  const resumeCapture = () => {
    if (verifiedAccountId === null || !brainSessionCollaborationAllowed()) return;
    if (windowOnThisComputer()) {
      pauseCapture();
      return;
    }
    setSentrySignedIn(true);
    setFrontendTelemetrySignedIn(true);
    void setPostHogAccount(verifiedAccountId);
    setPostHogCapturePaused(false);
  };
  const stopCapture = () => {
    verificationAllowed = false;
    verifiedAccountId = null;
    setSentrySignedIn(false);
    setFrontendTelemetrySignedIn(false);
    void setPostHogAccount(null);
  };
  const captureVerifiedAccount = () => {
    if (!verificationAllowed || pendingSignOuts > 0 || !brainSessionCollaborationAllowed()) return;
    const session = queryClient.getQueryState<SessionAnswer>(SIGNED_IN_SESSION_KEY);
    if (session?.status === 'success' && session.data?.status === 'signed-in') {
      verifiedAccountId = session.data.account.accountId;
      resumeCapture();
    }
  };
  const followSessionAnswer = () => {
    if (queryClient.getQueryData<SessionAnswer>(SIGNED_IN_SESSION_KEY)?.status === 'signed-out')
      stopCapture();
    else captureVerifiedAccount();
  };
  const stopWatchingQuery = queryClient.getQueryCache().subscribe((event) => {
    if (event.query.queryHash !== queryHash) return;
    if (event.type === 'removed') {
      stopCapture();
      return;
    }
    if (event.type !== 'updated') return;
    if (event.action.type === 'setState' && event.query.state.data === undefined) stopCapture();
    if (event.action.type === 'fetch')
      verificationAllowed = pendingSignOuts === 0 && brainSessionCollaborationAllowed();
    if (event.action.type === 'success' && !event.action.manual) followSessionAnswer();
    if (event.action.type === 'error') stopCapture();
  });
  const stopWatchingSession = subscribeBrainSession(() => {
    if (!brainSessionCollaborationAllowed()) stopCapture();
  });
  const stopWatchingShownBrain = subscribeShownBrain(resumeCapture);
  const stopWatchingSignOut = subscribeAccountSignOut((waitUntilSettled) => {
    pendingSignOuts += 1;
    stopCapture();
    void waitUntilAccountSignOutSettles(waitUntilSettled).then(() => {
      pendingSignOuts -= 1;
    });
  });
  captureVerifiedAccount();
  return () => {
    stopWatchingQuery();
    stopWatchingSession();
    stopWatchingShownBrain();
    stopWatchingSignOut();
    stopCapture();
  };
}
