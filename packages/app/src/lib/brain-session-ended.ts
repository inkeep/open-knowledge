import { t } from '@lingui/core/macro';
import { useSyncExternalStore } from 'react';
import { cloudPageHref } from '@/cloud-web/this-computer-paths';
import { flushCommentDrafts } from '@/comments/comment-draft-lifecycle';
import {
  currentRecoveryFailure,
  editsAreBeingKept,
  editsBeingKeptSettled,
  subscribeRecoveryFailure,
} from '@/editor/recovery-failure';
import { toast, toastId } from '@/lib/toast';
import { SIGN_OUT_REQUEST_TIMEOUT_MS } from './account-sign-out';
import { brainAddressOfRoute, currentRoute } from './app-route';
import { isDesktopPage } from './brain-capabilities';
import {
  getBrainScopeSignal,
  getShownBrain,
  registerBrainScopeReset,
  shownOnThisComputer,
  subscribeBrainScope,
  useShownBrain,
} from './brain-scope';
import { configuredClients } from './data/clients/installed-clients';
import { endAccountSession } from './data/resource';
import {
  beginDeviceReplayNotice,
  DeviceReplayPending,
  type DeviceSaveFailure,
  deviceSaveFailedMessage,
  noteDeviceSaveFailed,
  noteDeviceSaveRetrying,
  noteDeviceSaveSucceeded,
} from './device-save-failure';
import {
  beginPageAccountSignOut,
  cancelPageAccountSignOut,
  endPageAccountSession,
  hasAccountSessionEnded,
  notePageAccountChanged,
  pageAccountChangeNoted,
  pageAccountSigningOut,
  useAccountSessionEnded,
} from './page-account';
import { syncDotShowsAccountProblems } from './sync-dot-shown-status';

export {
  hasAccountSessionEnded,
  subscribeAccountSession,
  useAccountSessionEnded,
} from './page-account';

let state = {
  ended: false,
  accountChanged: false,
  saving: false,
  saved: false,
  presented: false,
  loginUrl: null as string | null,
};
let sessionRevision = 0;
// precedent #project-scope-as-one-unit app-wide: counts mounted presenters, which unmount with their project.
let presenters = 0;
const listeners = new Set<() => void>();
const restoreListeners = new Set<() => void>();
type UnsentBrainWork = 'kept' | 'refused';

// precedent #project-scope-as-one-unit app-wide: the departing editor checks its attempt's destination as the brain unmounts.
const deviceHomeArrivals = new WeakMap<
  AbortSignal,
  | { scope: AbortSignal; settle: () => Promise<void>; authorize: () => void }
  | { hasArrived: () => boolean }
>();

export function checkBeforeDeviceHome(
  departure: AbortSignal,
  settle: () => Promise<void>,
  authorize: () => void,
): void {
  const editor = recovery;
  deviceHomeArrivals.set(departure, {
    scope: getBrainScopeSignal(),
    settle,
    authorize: () => {
      if (editor !== recovery) throw new Error('Page changed during navigation save');
      authorize();
    },
  });
}

export function noteDeviceHomeNavigation(
  departure: AbortSignal,
  hasArrived: () => boolean,
): boolean {
  const saved = deviceHomeArrivals.get(departure);
  if (departure.aborted || (saved && 'scope' in saved && saved.scope.aborted)) return false;
  try {
    if (saved && 'authorize' in saved) saved.authorize();
  } catch (error) {
    reportSwitchSaveError(error, departure.aborted, { kind: 'save-only', leaving: undefined });
    return false;
  }
  deviceHomeArrivals.set(departure, { hasArrived });
  return true;
}

function settleBeforeDeviceHome(departure: AbortSignal | undefined): Promise<void> | undefined {
  const saved = departure === undefined ? undefined : deviceHomeArrivals.get(departure);
  return saved !== undefined && 'settle' in saved ? saved.settle() : undefined;
}

export function hasReachedDeviceHome(departure: AbortSignal): boolean {
  const arrival = deviceHomeArrivals.get(departure);
  return arrival !== undefined && 'hasArrived' in arrival && arrival.hasArrived();
}

interface BrainSessionRecovery {
  save: (unsent: UnsentBrainWork, homeDeparture?: AbortSignal) => Promise<void>;
  resume: () => void;
}
// precedent #project-scope-as-one-unit app-wide: set by the mounted project and cleared when it unmounts.
let recovery: BrainSessionRecovery | null = null;
export type AccountSessionAnswer = 'alive' | 'ended' | 'deactivated' | 'unknown';
type AccountSessionRecheck = () => Promise<AccountSessionAnswer>;
// precedent #project-scope-as-one-unit app-wide: how this host handles an ended account, set once at load.
let accountSessionRecheck: AccountSessionRecheck | null = null;

const BRAIN_SAVE_TIMEOUT_MS = 10_000;
const ACCOUNT_SIGN_OUT_SETTLES_WITHIN_MS = BRAIN_SAVE_TIMEOUT_MS + SIGN_OUT_REQUEST_TIMEOUT_MS;

function update(next: typeof state): void {
  state = next;
  for (const listener of listeners) listener();
}

export function subscribeBrainSession(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function accountSessionEndedForShownBrain(): boolean {
  return hasAccountSessionEnded() && !shownOnThisComputer(getShownBrain());
}

export function useAccountSessionEndedForShownBrain(): boolean {
  const ended = useAccountSessionEnded();
  const shown = useShownBrain();
  return ended && !shownOnThisComputer(shown);
}

export function brainSessionCollaborationAllowed(): boolean {
  if (state.ended) return false;
  return (
    shownOnThisComputer(getShownBrain()) || (!pageAccountSigningOut() && !hasAccountSessionEnded())
  );
}

export function keepPageWhenAccountSessionEnds(recheck: AccountSessionRecheck): void {
  accountSessionRecheck = recheck;
}

export function noteAccountSessionEnded(): void {
  if (!endPageAccountSession()) return;
  for (const listener of listeners) listener();
}

export function brainSessionSigningOut(): boolean {
  return pageAccountSigningOut();
}

export function brainSessionLeaving(): boolean {
  return state.saving && state.saved;
}

export function beginBrainSessionSignOut(): boolean {
  if (!beginPageAccountSignOut()) return false;
  sessionRevision++;
  update({ ...state, ended: true });
  return true;
}

export function cancelBrainSessionSignOut(): void {
  if (!cancelPageAccountSignOut()) return;
  if (!state.accountChanged && state.ended) reportBrainSessionRestored();
  else update(state);
}

export function registerBrainSessionRecovery(next: BrainSessionRecovery): () => void {
  recovery = next;
  return () => {
    if (recovery === next) recovery = null;
  };
}

export function acquireBrainNavigationPresentation(): () => void {
  presenters += 1;
  if (presenters === 1) update({ ...state, presented: true });
  let registered = true;
  return () => {
    if (!registered) return;
    registered = false;
    presenters -= 1;
    if (presenters === 0) update({ ...state, presented: false });
  };
}

export function registerBrainSessionRestore(restore: () => void): () => void {
  restoreListeners.add(restore);
  return () => {
    restoreListeners.delete(restore);
  };
}

function keepUnkeptEdits(settled: AbortSignal): Promise<void> {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  if (settled.aborted) {
    reject(new Error('Project recovery save settled before unkept edits were kept'));
    return promise;
  }
  currentRecoveryFailure()?.keepAgain?.();
  const unsubscribe = subscribeRecoveryFailure(check);
  settled.addEventListener('abort', stop);
  function stop(): void {
    unsubscribe();
    settled.removeEventListener('abort', stop);
    reject(new Error('Project recovery save settled before unkept edits were kept'));
  }
  function check(): void {
    const failure = currentRecoveryFailure();
    if (failure?.retrying === true) return;
    unsubscribe();
    settled.removeEventListener('abort', stop);
    if (failure === null) resolve();
    else reject(new Error('Unsent edits are not kept on this device'));
  }
  check();
  return promise;
}

async function keepBrainWork(
  settled: AbortSignal,
  homeDeparture: AbortSignal | undefined,
  stopIfOver: () => void,
): Promise<void> {
  stopIfOver();
  do {
    await editsBeingKeptSettled();
    stopIfOver();
    await keepUnkeptEdits(settled);
    stopIfOver();
    await settleBeforeDeviceHome(homeDeparture);
    stopIfOver();
  } while (
    homeDeparture !== undefined &&
    (editsAreBeingKept() || currentRecoveryFailure() !== null)
  );
}

async function saveBrainWork(
  unsent: UnsentBrainWork = 'kept',
  homeDeparture?: AbortSignal,
): Promise<void> {
  const settled = new AbortController();
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const editor = recovery;
    const scope = getBrainScopeSignal();
    const stopIfOver = () => {
      settled.signal.throwIfAborted();
      if (homeDeparture === undefined) return;
      homeDeparture.throwIfAborted();
      scope.throwIfAborted();
      if (editor !== recovery) throw new Error('Page changed during navigation save');
    };
    const save =
      homeDeparture === undefined
        ? Promise.all([editor?.save(unsent), flushCommentDrafts()])
        : flushCommentDrafts().then(() => {
            settled.signal.throwIfAborted();
            if (editor !== recovery) throw new Error('Page changed during navigation save');
            return editor?.save(unsent, homeDeparture);
          });
    await Promise.race([
      save.then(() => keepBrainWork(settled.signal, homeDeparture, stopIfOver)),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(
          () => reject(new Error('Project recovery save timed out')),
          BRAIN_SAVE_TIMEOUT_MS,
        );
      }),
    ]);
    if (homeDeparture !== undefined && editor !== recovery)
      throw new Error('Page changed during navigation save');
  } finally {
    clearTimeout(timeout);
    settled.abort();
  }
}

const BRAIN_SAVE_ERROR_TOAST_ID = toastId('project-admission-save-failed');

function closeBrainSaveNotice(): void {
  toast.clear(BRAIN_SAVE_ERROR_TOAST_ID);
}

registerBrainScopeReset(closeBrainSaveNotice);

function dismissBrainSaveFailure(): void {
  noteDeviceSaveSucceeded();
  closeBrainSaveNotice();
}

export type LeavingAction = 'reload' | 'sign-in' | 'sign-out';

type BrainSaveRetry =
  | { readonly kind: 'caller'; readonly retry: () => void }
  | {
      readonly kind: 'save-only';
      readonly leaving: LeavingAction | undefined;
      readonly requested?: boolean;
    };

function savedAgainMessage(leaving: LeavingAction | undefined): string {
  switch (leaving) {
    case 'reload':
      return t`Your edits are saved. Reload again to continue.`;
    case 'sign-in':
      return t`Your edits are saved. Sign in again to continue.`;
    case 'sign-out':
      return t`Your edits are saved. Sign out again to continue.`;
    case undefined:
      return t`Your edits are saved. Try leaving again to continue.`;
  }
}

function reportBrainSaveFailed(retry: BrainSaveRetry, error: unknown): void {
  if (error instanceof DeviceReplayPending) {
    showPendingReplay(error, retry);
    return;
  }
  const tryAgain =
    retry.kind === 'caller' ? retry.retry : () => void saveBrainWorkAgain(retry.leaving);
  showBrainSaveFailure(
    noteDeviceSaveFailed(tryAgain),
    retry.kind === 'save-only' ? 'keep' : 'close',
  );
}

function showBrainSaveFailure(failure: DeviceSaveFailure, completion: 'keep' | 'close'): void {
  toast.show({
    id: BRAIN_SAVE_ERROR_TOAST_ID,
    title: t(deviceSaveFailedMessage()),
    tone: 'error',
    lifetime: { kind: 'until-closed' },
    actions: {
      main: {
        kind: 'retry',
        label: failure.retrying ? t`Saving` : t`Try again`,
        busy: failure.retrying,
        onSelect: failure.retry,
        completion,
      },
    },
  });
}

function showPendingReplay(pending: DeviceReplayPending, retry: BrainSaveRetry): void {
  let requested = retry.kind === 'save-only' && retry.requested === true;
  const signal = beginDeviceReplayNotice();
  let checking = false;
  const check = async () => {
    if (checking || signal.aborted) return;
    checking = true;
    try {
      await saveBrainWork();
      if (signal.aborted) return;
      dismissBrainSaveFailure();
      if (requested && retry.kind === 'save-only') showSavedAgain(retry.leaving);
    } catch (error) {
      reportSwitchSaveError(
        error,
        signal.aborted,
        retry.kind === 'save-only' ? { ...retry, requested } : retry,
      );
    } finally {
      checking = false;
    }
  };
  const unsubscribe = pending.subscribe(() => void check());
  signal.addEventListener('abort', unsubscribe, { once: true });
  toast.show({
    id: BRAIN_SAVE_ERROR_TOAST_ID,
    title: t`Waiting to sync`,
    tone: 'info',
    lifetime: { kind: 'until-closed' },
    onDismiss: () => {
      if (!signal.aborted) noteDeviceSaveSucceeded();
    },
    actions: {
      main: {
        kind: 'retry',
        label: t`Try again`,
        onSelect: () => {
          if (signal.aborted) return;
          if (retry.kind === 'caller') retry.retry();
          else {
            requested = true;
            void check();
          }
        },
        completion: 'keep',
      },
    },
  });
}

function reportSwitchSaveError(error: unknown, stale: boolean, retry: BrainSaveRetry): void {
  if (!(error instanceof DeviceReplayPending))
    console.warn(
      '[brain-session] the open brain could not be saved on this device before a switch',
      {
        errorName: error instanceof Error ? error.name : typeof error,
      },
    );
  if (!stale) reportBrainSaveFailed(retry, error);
}

async function saveBrainWorkAgain(leaving: LeavingAction | undefined): Promise<void> {
  const failure = noteDeviceSaveRetrying();
  if (failure === null) return;
  const whileShown = getBrainScopeSignal();
  showBrainSaveFailure(failure, 'keep');
  try {
    await saveBrainWork();
  } catch (error) {
    if (!(error instanceof DeviceReplayPending))
      console.warn('[brain-session] the open brain could not be saved on this device again', {
        errorName: error instanceof Error ? error.name : typeof error,
      });
    if (!whileShown.aborted)
      reportBrainSaveFailed({ kind: 'save-only', leaving, requested: true }, error);
    return;
  }
  if (whileShown.aborted) return;
  noteDeviceSaveSucceeded();
  showSavedAgain(leaving);
}

function showSavedAgain(leaving: LeavingAction | undefined): void {
  toast.show({
    title: savedAgainMessage(leaving),
    tone: 'success',
    id: BRAIN_SAVE_ERROR_TOAST_ID,
    lifetime: { kind: 'until-closed' },
  });
}

export async function navigateAfterBrainSave(
  navigate: () => undefined | false | Promise<undefined | false>,
  leaving?: LeavingAction,
): Promise<boolean> {
  if (state.saving) return false;
  update({ ...state, saving: true, saved: false });
  let step: 'save' | 'leave' = 'save';
  try {
    await saveBrainWork();
    step = 'leave';
    dismissBrainSaveFailure();
    update({ ...state, saved: true });
    if ((await navigate()) === false) {
      update({ ...state, saving: false });
      return false;
    }
    return true;
  } catch (error) {
    if (!(error instanceof DeviceReplayPending))
      console.warn('[brain-session] saving the open brain and leaving did not finish', {
        errorName: error instanceof Error ? error.name : typeof error,
        failedStep: step,
      });
    if (state.loginUrl === null) reportBrainSaveFailed({ kind: 'save-only', leaving }, error);
    else if (syncDotShowsAccountProblems())
      reportBrainSaveFailed({ kind: 'caller', retry: retryBrainLogin }, error);
    update({ ...state, saving: false, saved: false });
    return false;
  }
}

export function leaveDocument(go: () => void): Promise<false> {
  const { promise, resolve } = Promise.withResolvers<false>();
  const noteUnload = (event: BeforeUnloadEvent) => {
    window.removeEventListener('beforeunload', noteUnload);
    if (event.defaultPrevented) resolve(false);
  };
  window.addEventListener('beforeunload', noteUnload);
  go();
  return promise;
}

export function leaveDocumentAfterBrainSave(go: () => void, leaving?: LeavingAction): void {
  void navigateAfterBrainSave(() => leaveDocument(go), leaving);
}

export async function saveBrainWorkBeforeSwitch({
  retry,
  unsent = 'kept',
  homeDeparture,
}: {
  readonly retry?: () => void;
  readonly unsent?: UnsentBrainWork;
  readonly homeDeparture?: AbortSignal;
} = {}): Promise<boolean> {
  const homeScope = homeDeparture === undefined ? undefined : getBrainScopeSignal();
  try {
    await saveBrainWork(unsent, homeDeparture);
    if (homeScope?.aborted || homeDeparture?.aborted) return false;
    dismissBrainSaveFailure();
    return true;
  } catch (error) {
    if (homeDeparture?.aborted && error === homeDeparture.reason) return false;
    reportSwitchSaveError(
      error,
      homeScope?.aborted === true || homeDeparture?.aborted === true,
      retry === undefined ? { kind: 'save-only', leaving: undefined } : { kind: 'caller', retry },
    );
    return false;
  }
}

export function brainAccountChangePending(): boolean {
  return state.accountChanged;
}

export type AccountChangeSource =
  | 'signed-in-account'
  | 'account-request'
  | 'project-account'
  | 'project-config'
  | 'project-request'
  | 'collaboration'
  | 'project-list';

function raiseAccountChange(source: AccountChangeSource | undefined, pageAccountChanged: boolean) {
  if (state.accountChanged) return;
  console.warn('[brain-session] another account answered, so the page asks for a reload', {
    source,
    pageAccountChanged,
  });
  sessionRevision++;
  update({ ...state, ended: true, accountChanged: true });
  endAccountSession();
}

export function reportBrainAccountChanged(source?: AccountChangeSource): void {
  raiseAccountChange(source, false);
}

export function reportPageAccountChanged(source?: AccountChangeSource): void {
  notePageAccountChanged();
  raiseAccountChange(source, true);
}

export function reportBrainSessionRestored(): void {
  if (
    pageAccountSigningOut() ||
    hasAccountSessionEnded() ||
    pageAccountChangeNoted() ||
    !state.ended ||
    state.loginUrl !== null
  )
    return;
  sessionRevision++;
  if (!state.saving) {
    recovery?.resume();
    for (const restore of restoreListeners) restore();
  }
  update({ ...state, ended: false, accountChanged: false });
}

function finishSavedAccountSessionEnd(): undefined {
  update({ ...state, saving: false, saved: false, loginUrl: null });
  noteAccountSessionEnded();
}

export function finishRetainedBrainSignOut(): false | undefined {
  if (accountSessionRecheck === null) {
    noteAccountSessionEnded();
    return false;
  }
  return finishSavedAccountSessionEnd();
}

export function retryBrainLogin(): void {
  const loginUrl = state.loginUrl;
  if (loginUrl === null) return;
  const recheck = accountSessionRecheck;
  if (recheck === null) {
    leaveDocumentAfterBrainSave(() => window.location.assign(loginUrl), 'sign-in');
    return;
  }
  const answer = recheck();
  void navigateAfterBrainSave(finishSavedAccountSessionEnd, 'sign-in').then(async (saved) => {
    if (saved && (await answer) === 'deactivated') window.location.reload();
  });
}

export function accountSignInHref(
  brainPath: string,
  route = currentRoute(),
  address = brainAddressOfRoute(brainPath, route),
): string {
  if (isDesktopPage()) return cloudPageHref(configuredClients().cloudServer, address);
  const url = new URL('/login', window.location.origin);
  url.searchParams.set('next', address);
  return url.href;
}

export function reportBrainSessionEnded(brainPath: string): void {
  if (state.loginUrl !== null) return;
  sessionRevision++;
  update({ ...state, ended: true, loginUrl: accountSignInHref(brainPath) });
  endAccountSession();
  retryBrainLogin();
}

export function reportAccountSignOutMessage(
  brainPath: string,
  waitUntilSettled: (withinMs: number) => Promise<void>,
): void {
  const recheck = accountSessionRecheck;
  if (recheck === null) {
    reportBrainSessionEnded(brainPath);
    return;
  }
  void waitUntilAccountSignOutSettles(waitUntilSettled)
    .then(recheck)
    .then((answer) => {
      if (answer === 'ended') reportBrainSessionEnded(brainPath);
      else cancelBrainSessionSignOut();
    });
}

export function waitUntilAccountSignOutSettles(
  waitUntilSettled: (withinMs: number) => Promise<void>,
): Promise<void> {
  return waitUntilSettled(ACCOUNT_SIGN_OUT_SETTLES_WITHIN_MS);
}

export function useBrainSessionEnded(): boolean {
  return useSyncExternalStore(
    subscribeBrainSession,
    () => state.ended,
    () => false,
  );
}

export function getBrainSessionRevision(): number {
  return sessionRevision;
}

export function hasBrainSessionEnded(): boolean {
  return state.ended;
}

export function useBrainNavigationState(): typeof state {
  return useSyncExternalStore(
    subscribeBrainSession,
    () => state,
    () => state,
  );
}

registerBrainScopeReset(() => {
  sessionRevision++;
  update({
    ended: false,
    accountChanged: false,
    saving: false,
    saved: false,
    presented: presenters > 0,
    loginUrl: null,
  });
});

subscribeBrainScope(() => {
  if (pageAccountChangeNoted()) update({ ...state, ended: true, accountChanged: true });
});
