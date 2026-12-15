import type { SignInAnswer } from '@inkeep/openknowledge-core/shell-bridge';
import { useSyncExternalStore } from 'react';
import { cloudSignInFailedNotice } from '@/lib/background-host-status';
import { leaveDocumentAfterBrainSave } from '@/lib/brain-session-ended';
import { cloudAccountDeletedCopy } from '@/lib/cloud-connection-copy';
import { clients } from '@/lib/data/clients/installed-clients';
import { listedLocalBrains } from '@/lib/data/this-computer-brains';
import { toast } from '@/lib/toast';
import type { AccountSignInAction } from '../this-mac-home-inputs';
import {
  showBackgroundProcessMessage,
  tryBackgroundProcessAgain,
  useBackgroundProcessStatus,
} from './background-process-message';
import { backgroundProcessRunning } from './background-process-status';
import { cloudBrainSearch } from './brain-arrival';
import { type SignInLanding, signInLanding } from './sign-in-landing';
import { noteTerminalAccountForNextPage } from './terminal-account-notice';
import { accountBridge } from './window-bridge';
import { desktopWindowRouter } from './window-router';

interface SignInWait {
  readonly signInId: string;
  browserWaiting: boolean;
  stopWatching: () => void;
}

// precedent #project-scope-as-one-unit app-wide: this window's one sign-in wait, which a brain switch leaves running.
let waitingFor: SignInWait | null = null;
const listeners = new Set<() => void>();

function setWait(next: SignInWait | null): void {
  waitingFor?.stopWatching();
  waitingFor = next;
  for (const listener of listeners) listener();
}

function watchForBrowser(wait: SignInWait): void {
  const backgroundProcess = clients().thisComputer?.backgroundProcess;
  if (backgroundProcess === undefined) return;
  const update = () => {
    if (waitingFor !== wait || wait.browserWaiting) return;
    if (!backgroundProcessRunning(backgroundProcess.current())) return;
    wait.browserWaiting = true;
    for (const listener of listeners) listener();
  };
  wait.stopWatching = backgroundProcess.subscribe(update);
  update();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function signInWaiting(): boolean {
  return waitingFor !== null;
}

export function browserSignInWaiting(): boolean {
  return waitingFor?.browserWaiting ?? false;
}

function leaveForLanding(landing: SignInLanding): void {
  switch (landing.kind) {
    case 'stay':
      window.location.reload();
      return;
    case 'where-a-new-window-opens':
      window.location.assign('/');
      return;
    case 'cloud-brain':
      window.location.replace(
        desktopWindowRouter().buildLocation({
          to: '/cloud_brain/$brainId',
          params: { brainId: landing.brain.brainId },
          search: cloudBrainSearch(landing.brain, undefined),
        }).href,
      );
      return;
    default:
      landing satisfies never;
  }
}

function landAfterSignIn(): void {
  const { state } = desktopWindowRouter();
  const landing = signInLanding(
    listedLocalBrains(),
    state.location.state.thisMacArrival,
    state.matches.some(
      ({ routeId }) =>
        routeId === '/cloud_brain/$brainId' ||
        routeId === '/cloud_page' ||
        routeId.startsWith('/$workspace/'),
    ),
  );
  leaveDocumentAfterBrainSave(() => leaveForLanding(landing));
}

function settleSignIn(answer: SignInAnswer): void {
  switch (answer.kind) {
    case 'signed-in':
      if (answer.replacedOtherTerminalAccount) noteTerminalAccountForNextPage();
      landAfterSignIn();
      return;
    case 'refused':
      toast.show({ title: cloudAccountDeletedCopy(), tone: 'error' });
      return;
    case 'failed':
      toast.show({ title: cloudSignInFailedNotice(), tone: 'error' });
      return;
    case 'background-process-needs-you':
      showBackgroundProcessMessage();
      return;
    case 'not-signed-in':
    case 'stopped-waiting':
      return;
  }
}

export function startSignIn(): void {
  if (waitingFor !== null) return;
  const wait: SignInWait = {
    signInId: crypto.randomUUID(),
    browserWaiting: false,
    stopWatching: () => {},
  };
  setWait(wait);
  watchForBrowser(wait);
  accountBridge()
    .signIn({ signInId: wait.signInId })
    .then(
      (answer) => {
        if (waitingFor === wait) setWait(null);
        settleSignIn(answer);
      },
      (error: unknown) => {
        if (waitingFor === wait) setWait(null);
        console.warn('[desktop-sign-in] the sign-in request failed', error);
        toast.show({ title: cloudSignInFailedNotice(), tone: 'error' });
      },
    );
}

export function stopWaitingForSignIn(): void {
  const wait = waitingFor;
  if (wait === null) return;
  setWait(null);
  void accountBridge().stopWaitingForSignIn({ signInId: wait.signInId });
}

export function useAccountSignInAction(): AccountSignInAction {
  const waiting = useSyncExternalStore(subscribe, signInWaiting, signInWaiting);
  const browserWaiting = useSyncExternalStore(
    subscribe,
    browserSignInWaiting,
    browserSignInWaiting,
  );
  const unavailable =
    useBackgroundProcessStatus() === 'could-not-start'
      ? { tryAgain: tryBackgroundProcessAgain }
      : null;
  return {
    waiting,
    browserWaiting,
    start: startSignIn,
    stopWaiting: stopWaitingForSignIn,
    unavailable,
  };
}
