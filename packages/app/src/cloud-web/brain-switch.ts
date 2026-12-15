import { formatDocRoute, parseDocRoute } from '@inkeep/openknowledge-core/doc-route';
import { randomUUID } from '@inkeep/openknowledge-core/utils/random-uuid';
import type { HistoryLocation } from '@tanstack/react-router';
import { type MouseEvent, useSyncExternalStore } from 'react';
import { requestRepeatAnchorNavigation } from '@/editor/anchor-navigation-event';
import { hasPendingCloudUploads, stopCloudUploads } from '@/editor/image-upload/cloud-upload-queue';
import {
  forgetAutomaticSelections,
  wasAutomaticDocumentSelection,
} from '@/editor/initial-document-selection';
import {
  announceRouterNavigation,
  brainAddressOfRoute,
  currentRoute,
  notifyRouteChange,
  routeOfBrainAddress,
} from '@/lib/app-route';
import { getBrowserBrainId, getBrowserBrainName } from '@/lib/brain-capabilities';
import { getBrainScope, registerBrainScopeReset, subscribeBrainScope } from '@/lib/brain-scope';
import {
  accountSignInHref,
  hasReachedDeviceHome,
  noteDeviceHomeNavigation,
  saveBrainWorkBeforeSwitch,
} from '@/lib/brain-session-ended';
import { carryBrainSettings } from '@/lib/brain-settings-address';
import { isSameHash, newManagedHashEntry, urlNamesAnotherBrain } from '@/lib/doc-hash';
import {
  type ArrivalEvent,
  type ArrivalFocus,
  type ArrivalLatch,
  arrivalExpected,
  NO_ARRIVAL,
  takeArrival,
  transitionArrival,
} from './arrival-state';
import type { BrainAccessClassification } from './brain-access';
import {
  brainIdAt,
  type CheckedEntry,
  checkBeforeLeaving,
  classifyBrainEntry,
} from './brain-entry';
import { dismissBrainSettings, openBrainSettingsSection } from './brain-settings-navigation';
import {
  type Arrival,
  announceArrival,
  type BrainNavigationTarget,
  type BrainSwitchEvent,
  type BrainSwitchFailure,
  type BrainSwitchState,
  type BrainSwitchStatus,
  type BrainSwitchTarget,
  IDLE_BRAIN_SWITCH,
  targetBrainPath,
  transitionBrainSwitch,
  type UploadsPrompt,
} from './brain-switch-state';
import { setFilesArrival } from './files-arrival';
import { nextNavigationStay, noteNavigationStayed } from './navigation-stays';
import type { ShellRouter } from './router';
import { focusLeftOnShellPage } from './ShellPage';
import type { SharedFileTarget } from './shared-file-target';
import { leavesBrain, workspaceHomePath } from './shell-paths';
import {
  isLocalBrainPath,
  THIS_COMPUTER_HOME_PATH,
  THIS_COMPUTER_SEGMENT,
} from './this-computer-paths';

type CloudWebRouter = ShellRouter;

export type {
  Arrival,
  BrainSwitchFailure,
  BrainSwitchStatus,
  BrainSwitchTarget,
  UploadsPrompt,
} from './brain-switch-state';

export interface WorkspaceSwitchTarget {
  readonly workspace: string;
  readonly name: string;
  readonly landing: () => Promise<BrainSwitchTarget | null>;
}

export interface ShellPageTarget {
  readonly name: string;
  readonly arrivalPath: string;
  readonly focus: 'stay' | 'heading';
  readonly navigate: () => Promise<void>;
}

export interface PageThroughTarget {
  readonly name: string;
  readonly href: string;
}

interface SwitchAttempt {
  readonly lifetime: AbortController;
  readonly id: number;
  readonly addressSuperseded: () => boolean;
}

interface SettlingSwitch {
  readonly attempt: number;
  readonly entry: string;
}

interface PendingSharedFile {
  readonly brainPath: string;
  readonly destination: string;
  readonly previousRoute: string;
  readonly completion: Promise<void>;
  readonly release: () => void;
}

const pendingSharedFiles = new Map<CloudWebRouter['history'], PendingSharedFile>();
const editorRoutes = new Map<
  CloudWebRouter['history'],
  { brainPath: string; read: () => string }
>();
registerBrainScopeReset(() => {
  for (const file of pendingSharedFiles.values()) file.release();
  pendingSharedFiles.clear();
  editorRoutes.clear();
});

export function registerBrainEditorRoute(
  router: CloudWebRouter,
  brainPath: string,
  read: () => string,
): () => void {
  const binding = { brainPath, read };
  editorRoutes.set(router.history, binding);
  return () => {
    if (editorRoutes.get(router.history) === binding) editorRoutes.delete(router.history);
  };
}

// precedent #project-scope-as-one-unit app-wide: numbers switch attempts across projects, so a newer choice supersedes an older one.
let latestAttempt = { id: 0, lifetime: new AbortController() };
// precedent #project-scope-as-one-unit app-wide: the order in which navigations and notices started, which a notice reads after its lookup whatever scope is shown.
let navigationStarts = 0;
// precedent #project-scope-as-one-unit app-wide: the starts that a notice still in its lookup can be outrun by, kept only while a notice waits.
const startsWhileNoticesWait = new Set<number>();
// precedent #project-scope-as-one-unit app-wide: how many notices are in their lookup, across the scopes the window passes through.
let noticesInLookup = 0;
// precedent #project-scope-as-one-unit app-wide: focus and announcement intents for the page a switch arrives on, which outlive the scope they leave.
let arrivalIntent: ArrivalLatch = NO_ARRIVAL;
// precedent #project-scope-as-one-unit app-wide: the switch whose navigation the router is still settling, which a newer workspace switch withdraws.
let settlingSwitch: SettlingSwitch | null = null;
// precedent #project-scope-as-one-unit app-wide: a switch's markers belong to its attempt and outlive the project it leaves.
let state: BrainSwitchState = IDLE_BRAIN_SWITCH;
// precedent #project-scope-as-one-unit app-wide: watches the page a failure was shown on, held while that failure is shown.
let stopWatchingFailurePage: (() => void) | null = null;
// precedent #project-scope-as-one-unit app-wide: the brain address the scope last showed, so a reset at that same address is told apart from an arrival.
let scopePathHeard = getBrainScope().brainPath;
const listeners = new Set<() => void>();

function commit(next: BrainSwitchState): void {
  if (next.failure.kind === 'none') stopFailurePageWatch();
  if (next === state) return;
  state = next;
  for (const listener of listeners) listener();
}

function dispatch(event: BrainSwitchEvent): void {
  commit(transitionBrainSwitch(state, event));
}

function stopFailurePageWatch(): void {
  stopWatchingFailurePage?.();
  stopWatchingFailurePage = null;
}

function watchFailurePage(router: CloudWebRouter): void {
  stopFailurePageWatch();
  stopWatchingFailurePage = router.subscribe('onResolved', ({ toLocation }) =>
    dispatch({ kind: 'page-resolved', pathname: toLocation.pathname }),
  );
}

function announcedPath(current: BrainSwitchState): string | null {
  return current.announcement.kind === 'saying' ? current.announcement.status.brainPath : null;
}

function noteArrivalIntent(event: ArrivalEvent): void {
  arrivalIntent = transitionArrival(arrivalIntent, event);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function useSwitchState<T>(select: (current: BrainSwitchState) => T, server: T): T {
  return useSyncExternalStore(
    subscribe,
    () => select(state),
    () => server,
  );
}

export function useBrainSwitchFailure(): BrainSwitchFailure | null {
  return useSwitchState(
    (current) => (current.failure.kind === 'failed' ? current.failure.failure : null),
    null,
  );
}

export function useWorkspaceSwitchPending(workspace: string): boolean {
  return useSwitchState((current) => current.pendingWorkspace?.workspace === workspace, false);
}

export function useBrainSwitchStatus(): BrainSwitchStatus | null {
  return useSwitchState(
    (current) => (current.announcement.kind === 'saying' ? current.announcement.status : null),
    null,
  );
}

export function useUploadsPrompt(): UploadsPrompt | null {
  return useSwitchState((current) => current.uploadsPrompt, null);
}

export function dismissBrainSwitchFailure(): void {
  dispatch({ kind: 'failure-dismissed' });
}

function releaseMarkers(attempt: number, keepStatus = false): void {
  dispatch({ kind: 'markers-released', attempt, keepStatus });
}

function beginAttempt(router: CloudWebRouter): SwitchAttempt {
  state.uploadsPrompt?.answer('keep');
  setFilesArrival(null);
  noteNavigationStart();
  if (!hasReachedDeviceHome(latestAttempt.lifetime.signal)) latestAttempt.lifetime.abort();
  latestAttempt = { id: latestAttempt.id + 1, lifetime: new AbortController() };
  const address = router.state.location.pathname;
  const attempt = {
    ...latestAttempt,
    addressSuperseded: () => router.state.location.pathname !== address,
  };
  dispatch({ kind: 'attempt-began', attempt: attempt.id });
  return attempt;
}

async function withdrawSettlingSwitch(router: CloudWebRouter): Promise<void> {
  const settling = settlingSwitch;
  settlingSwitch = null;
  const { history } = router;
  if (settling === null || history.location.state.__TSR_key !== settling.entry) return;
  history.flush();
  const withdrawn = new Promise<void>((resolve) => {
    const stop = history.subscribe(() => {
      stop();
      resolve();
    });
  });
  history.back({ ignoreBlocker: true });
  await withdrawn;
}

function readerChangedAddress(from: HistoryLocation, to: HistoryLocation): boolean {
  const moved = to.href !== from.href || to.state.__TSR_index !== from.state.__TSR_index;
  return moved && !wasAutomaticDocumentSelection(from, to);
}

function isSuperseded(attempt: SwitchAttempt): boolean {
  return attempt.id !== latestAttempt.id || attempt.addressSuperseded();
}

export function noteBrainOpening(brainPath: string, name: string): void {
  dispatch({
    kind: 'opening-noted',
    brainPath,
    name,
    openBrain: getBrainScope().brainPath,
  });
}

export function noteArrival(arrivalPath: string, arrival: Arrival): void {
  if (arrivalIntent.announced === arrivalPath) return;
  const noted = announceArrival(state, {
    arrivalPath,
    arrival,
    expected: arrivalExpected(arrivalIntent, arrivalPath),
  });
  if (noted.announced) noteArrivalIntent({ kind: 'announced', path: arrivalPath });
  commit(noted.state);
}

export function noteWorkspaceSwitch(): void {
  noteArrivalIntent({ kind: 'workspace-shown-changed' });
}

export function requestArrivalFocus(arrivalPath: string): void {
  noteArrivalIntent({ kind: 'heading-requested', path: arrivalPath });
}

export function preserveCurrentFocus(arrivalPath: string | null): void {
  noteArrivalIntent({ kind: 'current-focus-kept', path: arrivalPath });
}

export function navigateToRemainingWorkspace(
  router: CloudWebRouter,
  remaining: readonly { readonly alias: string }[],
): void {
  const next = remaining[0];
  requestArrivalFocus(next === undefined ? '/setup' : workspaceHomePath(next.alias));
  if (next === undefined) void router.navigate({ to: '/setup', replace: true });
  else
    void router.navigate({
      to: '/$workspace',
      params: { workspace: next.alias },
      replace: true,
    });
}

export function takeArrivalFocus(brainPath: string | null): ArrivalFocus {
  const taken = takeArrival(arrivalIntent, brainPath);
  arrivalIntent = taken.latch;
  return taken.focus;
}

function leavingBrainName(): string {
  const brainPath = getBrainScope().brainPath ?? '';
  return getBrowserBrainName() ?? brainPath.slice(brainPath.lastIndexOf('/') + 1);
}

function askAboutUploads(name: string): Promise<'keep' | 'stop'> {
  return new Promise((resolve) => {
    dispatch({
      kind: 'uploads-asked',
      prompt: {
        name,
        leaving: leavingBrainName(),
        answer: (choice) => {
          dispatch({ kind: 'uploads-answered' });
          resolve(choice);
        },
      },
    });
  });
}

export interface NavigationOrder {
  readonly superseded: () => boolean;
  readonly attempt: () => SwitchAttempt;
}

// precedent #project-scope-as-one-unit app-wide: the browser history timeline spans project switches.
const traversalByHistory = new WeakMap<CloudWebRouter['history'], { count: number }>();

function watchForLaterTraversal(history: CloudWebRouter['history']): () => boolean {
  let traversal = traversalByHistory.get(history);
  if (traversal === undefined) {
    const counter = { count: 0 };
    let lastIndex: number | undefined = history.location.state.__TSR_index;
    history.subscribe(({ action, location }) => {
      const index = location.state.__TSR_index;
      if (action.type === 'REPLACE' && index !== undefined) return;
      const moved = index !== lastIndex;
      lastIndex = index;
      if (!moved || action.type === 'PUSH' || action.type === 'REPLACE') return;
      counter.count += 1;
      forgetAutomaticSelections();
    });
    traversalByHistory.set(history, counter);
    traversal = counter;
  }
  const countAtStart = traversal.count;
  return () => traversal.count !== countAtStart;
}

function noteNavigationStart(): number {
  navigationStarts += 1;
  if (noticesInLookup > 0) startsWhileNoticesWait.add(navigationStarts);
  return navigationStarts;
}

export interface NoticeArrival {
  readonly outrun: () => boolean;
  readonly leave: (opened: boolean) => void;
}

export function arriveAsNotice(router: CloudWebRouter): NoticeArrival {
  noticesInLookup += 1;
  const arrived = noteNavigationStart();
  let readerMoved = false;
  const stopWatching = router.history.subscribe(({ action }) => {
    if (action.type === 'BACK' || action.type === 'FORWARD' || action.type === 'GO')
      readerMoved = true;
  });
  return {
    outrun: () => readerMoved || [...startsWhileNoticesWait].some((start) => start > arrived),
    leave: (opened) => {
      stopWatching();
      if (!opened) startsWhileNoticesWait.delete(arrived);
      noticesInLookup -= 1;
      if (noticesInLookup === 0) startsWhileNoticesWait.clear();
    },
  };
}

export function takePlaceInNavigationOrder(router: CloudWebRouter): NavigationOrder {
  const { location, resolvedLocation } = router.state;
  const settled = resolvedLocation?.pathname === location.pathname;
  const shown = router.history.location;
  const readerTraversed = watchForLaterTraversal(router.history);
  const began = beginAttempt(router);
  return {
    superseded: () =>
      began.id !== latestAttempt.id ||
      readerTraversed() ||
      (settled && readerChangedAddress(shown, router.history.location)),
    attempt: () => {
      const address = router.state.location.pathname;
      return {
        id: began.id,
        lifetime: began.lifetime,
        addressSuperseded: () =>
          readerTraversed() ||
          (settled
            ? readerChangedAddress(shown, router.history.location)
            : router.state.location.pathname !== address),
      };
    },
  };
}

export function switchToBrain(
  router: CloudWebRouter,
  target: BrainNavigationTarget | BrainSwitchTarget,
  attempt = beginAttempt(router),
): Promise<void> {
  dispatch({ kind: 'failure-cleared' });
  return runBrainSwitch(router, target, attempt);
}

function presentsBrainEditor(router: CloudWebRouter, brainPath: string): boolean {
  return (
    getBrainScope().brainPath === brainPath &&
    router.state.matches.some(
      ({ routeId }) =>
        routeId === '/$workspace/$brain/_editor' || routeId === '/this-device/$brainId/',
    )
  );
}

function appliedEditorRoute(read: () => string, routes: readonly string[]): string {
  const applied = read();
  for (const route of routes) {
    const parsed = parseDocRoute(route);
    if (parsed !== null && isSameHash(formatDocRoute(parsed), applied)) return route;
  }
  return applied;
}

export function openSharedFile(
  router: CloudWebRouter,
  target: SharedFileTarget & { name: string; focus: 'stay' | 'heading' },
  attempt?: SwitchAttempt,
): Promise<void> {
  const brainPath = targetBrainPath(target);
  const editor = editorRoutes.get(router.history);
  if (editor?.brainPath !== brainPath || !presentsBrainEditor(router, brainPath))
    return switchToBrain(router, target, attempt);

  const destination = `#${target.hash}`;
  const pending = pendingSharedFiles.get(router.history);
  if (pending?.brainPath === brainPath && isSameHash(pending.destination, destination)) {
    if (target.focus === 'heading') requestArrivalFocus(brainPath);
    return pending.completion;
  }

  const departure = currentRoute();
  const previousRoute = appliedEditorRoute(
    editor.read,
    pending ? [departure, pending.previousRoute, pending.destination] : [departure],
  );
  pending?.release();

  const { history } = router;
  const start = history.location;
  const matchesTarget = (href: string) =>
    isSameHash(routeOfBrainAddress(brainPath, new URL(href, window.location.origin)), destination);
  let entry = matchesTarget(start.href) ? start.state.__TSR_key : undefined;
  let pushed = false;
  const stop = history.subscribe(({ action, location }) => {
    if (!pushed && action.type === 'PUSH' && matchesTarget(location.href)) {
      pushed = true;
      entry = location.state.__TSR_key;
      return;
    }
    const sameEntry =
      entry === undefined
        ? location.href === start.href && location.state.__TSR_key === start.state.__TSR_key
        : location.state.__TSR_key === entry && matchesTarget(location.href);
    if (action.type === 'PUSH' || !sameEntry) release();
  });
  const completion = Promise.withResolvers<void>();
  const file = { brainPath, destination, previousRoute, completion: completion.promise, release };
  pendingSharedFiles.set(router.history, file);
  void announceWhenSettled().then(completion.resolve, completion.reject);
  return file.completion;

  function release() {
    stop();
    if (pendingSharedFiles.get(router.history) === file) pendingSharedFiles.delete(router.history);
  }

  async function announceWhenSettled() {
    let from = previousRoute;
    try {
      if (attempt === undefined) beginAttempt(router);
      dispatch({ kind: 'failure-cleared' });
      if (target.focus === 'heading') requestArrivalFocus(brainPath);
      await navigateToSwitchTarget(router, target, target.hash);
      const resolved = router.state.resolvedLocation;
      const shown = editorRoutes.get(router.history);
      if (
        pendingSharedFiles.get(router.history) !== file ||
        shown?.brainPath !== brainPath ||
        entry === undefined ||
        history.location.state.__TSR_key !== entry ||
        resolved?.state.__TSR_key !== entry ||
        !matchesTarget(resolved.href) ||
        !isSameHash(currentRoute(), destination) ||
        !presentsBrainEditor(router, brainPath)
      )
        return;
      if (isSameHash(from, destination)) {
        from = appliedEditorRoute(shown.read, [destination]);
        if (isSameHash(from, destination)) return;
      }
    } finally {
      release();
    }
    notifyRouteChange(from);
  }
}

export function retryBrainSwitch(
  router: CloudWebRouter,
  failure: BrainSwitchFailure,
): Promise<void> {
  const attempt = beginAttempt(router);
  return runBrainSwitch(router, { ...failure.target, focus: 'heading' }, attempt, {
    refreshBrains: failure.target.refreshBrains,
    landingHome: null,
  });
}

export async function switchToWorkspace(
  router: CloudWebRouter,
  target: WorkspaceSwitchTarget,
): Promise<void> {
  await withdrawSettlingSwitch(router);
  const attempt = beginAttempt(router);
  const superseded = () => isSuperseded(attempt);
  const homePath = workspaceHomePath(target.workspace);
  dispatch({
    kind: 'workspace-switch-began',
    attempt: attempt.id,
    workspace: target.workspace,
    homePath,
    name: target.name,
  });
  try {
    const landing = await target.landing();
    if (superseded()) return;
    if (landing !== null) {
      await runBrainSwitch(router, landing, attempt, {
        refreshBrains: landing.refreshBrains,
        landingHome: homePath,
      });
      return;
    }
    const left = await leaveOpenBrain(router, target.name, superseded);
    if (left === 'stayed') return;
    noteArrivalIntent({ kind: 'focus-kept-on', path: homePath });
    await router.navigate({ to: '/$workspace', params: { workspace: target.workspace } });
  } finally {
    releaseMarkers(attempt.id, announcedPath(state) !== homePath);
  }
}

export async function openShellPage(
  router: CloudWebRouter,
  target: ShellPageTarget,
  attempt = beginAttempt(router),
): Promise<void> {
  dispatch({ kind: 'failure-cleared' });
  const source = getBrainScope().brainPath;
  const departure =
    source !== null && isLocalBrainPath(source) && target.arrivalPath === THIS_COMPUTER_HOME_PATH
      ? attempt.lifetime
      : null;
  try {
    const left = await leaveOpenBrain(
      router,
      target.name,
      () => isSuperseded(attempt),
      departure?.signal,
    );
    if (left === 'stayed' || (departure !== null && isSuperseded(attempt))) return;
    if (
      departure !== null &&
      !noteDeviceHomeNavigation(
        departure.signal,
        () =>
          attempt.id === latestAttempt.id &&
          router.state.location.pathname.replace(/\/$/, '') === THIS_COMPUTER_HOME_PATH,
      )
    )
      return;
    if (target.focus === 'heading') requestArrivalFocus(target.arrivalPath);
    else if (left === 'left')
      noteArrivalIntent({ kind: 'focus-kept-on', path: target.arrivalPath });
    await target.navigate();
  } finally {
    if (source !== null && !leavesBrain(router.state.location.pathname, source)) departure?.abort();
  }
}

export async function openPageThrough(
  router: CloudWebRouter,
  target: PageThroughTarget,
): Promise<void> {
  const attempt = beginAttempt(router);
  dispatch({ kind: 'failure-cleared' });
  const left = await leaveOpenBrain(router, target.name, () => isSuperseded(attempt));
  if (left === 'stayed') return;
  noteArrivalIntent({ kind: 'leaving-for-unknown-page', through: target.href });
  await router.navigate({ href: target.href });
}

async function leaveOpenBrain(
  router: CloudWebRouter,
  name: string,
  superseded: () => boolean,
  homeDeparture?: AbortSignal,
): Promise<'left' | 'nothing-open' | 'stayed'> {
  const open = getBrainScope().brainPath;
  if (open === null) return 'nothing-open';
  const stopUploads = hasPendingCloudUploads();
  if (stopUploads && (await askAboutUploads(name)) === 'keep') return 'stayed';
  if (superseded() || !(await saveBrainWorkBeforeSwitch({ homeDeparture })) || superseded())
    return 'stayed';
  if (stopUploads) stopUploadsOnceLeft(router, open);
  return 'left';
}

async function runBrainSwitch(
  router: CloudWebRouter,
  target: BrainNavigationTarget,
  attempt: SwitchAttempt,
  preflight?: {
    refreshBrains: BrainSwitchTarget['refreshBrains'];
    landingHome: string | null;
  },
): Promise<void> {
  const superseded = () => isSuperseded(attempt);
  const hash = target.hash?.replace(/^#/, '') || undefined;
  const route = hash === undefined ? '' : `#${hash}`;
  const brainPath = targetBrainPath(target);
  const open = getBrainScope().brainPath;
  if (open === brainPath) {
    if (target.focus === 'heading') requestArrivalFocus(brainPath);
    target.onAccepted?.();
    await navigateInOpenBrain(router, target, hash);
    return;
  }
  const refusedWithoutLeaving = (access: BrainAccessClassification): boolean => {
    if (!refusesEntry(access)) return false;
    const reason = access.kind === 'none' ? 'refused' : 'unreachable';
    dispatch({
      kind: 'switch-failed',
      failure: {
        target: { ...target, refreshBrains: () => {} },
        reason,
        shownOn: null,
        leftFrom: router.state.location.pathname,
      },
    });
    return true;
  };
  let stopUploads = hasPendingCloudUploads();
  let checked: CheckedEntry | null = null;
  let destinationReads = 0;
  const checkDestination = async (): Promise<CheckedEntry | null> => {
    if (destinationReads === DESTINATION_READS) {
      if (!superseded()) refusedWithoutLeaving({ kind: 'unavailable' });
      return null;
    }
    destinationReads += 1;
    const next = await checkBeforeLeaving(brainPath, hash ?? '', superseded);
    return superseded() ? null : next;
  };
  if (stopUploads && open !== null && target.checksBeforeLeaving) {
    let staysInOpenBrain = false;
    do {
      checked = await checkDestination();
      if (checked === null) return;
      staysInOpenBrain = await namesOpenBrain(checked.access, target.workspace, open);
      if (superseded()) return;
    } while (!checked.current());
    if (staysInOpenBrain) {
      const [, workspace = target.workspace, brain = target.brain] = open.split('/');
      if (target.focus === 'heading') requestArrivalFocus(open);
      target.onAccepted?.();
      await navigateInOpenBrain(router, { ...target, workspace, brain }, hash);
      return;
    }
    if (refusedWithoutLeaving(checked.access)) return;
    stopUploads = hasPendingCloudUploads();
  }
  if (stopUploads && (await askAboutUploads(target.name)) === 'keep') return;
  if (superseded()) return;
  const stillAdmitted = async (): Promise<boolean> => {
    while (checked !== null && !checked.current()) {
      checked = await checkDestination();
      if (checked === null || refusedWithoutLeaving(checked.access)) return false;
    }
    return true;
  };
  if (!(await stillAdmitted())) return;
  dispatch({ kind: 'project-opening', attempt: attempt.id, brainPath, name: target.name });
  let navigated = false;
  const loadThroughSignIn = () => {
    navigated = true;
    if (stopUploads) stopCloudUploads();
    const address = brainAddressOfRoute(brainPath, route);
    window.location.assign(
      accountSignInHref(
        brainPath,
        route,
        target.settingsSection === undefined
          ? address
          : carryBrainSettings(address, `?settings=${encodeURIComponent(target.settingsSection)}`),
      ),
    );
  };
  const targetOpens = async (
    { landingHome, refreshBrains }: NonNullable<typeof preflight>,
    known: BrainAccessClassification | null,
  ): Promise<boolean> => {
    const fail = async (reason: BrainSwitchFailure['reason']) => {
      dispatch({
        kind: 'switch-failed',
        failure: {
          target: { ...target, refreshBrains },
          reason,
          shownOn: landingHome,
          leftFrom: router.state.location.pathname,
        },
      });
      if (landingHome === null) return;
      watchFailurePage(router);
      if (stopUploads && open !== null) stopUploadsOnceLeft(router, open);
      noteArrivalIntent({ kind: 'focus-kept-on', path: landingHome });
      await router.navigate({ to: '/$workspace', params: { workspace: target.workspace } });
    };
    const access = known ?? (await classifyBrainEntry(brainPath, hash ?? '', () => !superseded()));
    if (superseded()) return false;
    if (access.kind === 'signed-out') {
      loadThroughSignIn();
      return false;
    }
    if (access.kind === 'none' || access.kind === 'unavailable') {
      await fail(access.kind === 'none' ? 'refused' : 'unreachable');
      return false;
    }
    const preloaded = await preloadSwitchTarget(router, target, hash);
    if (superseded()) return false;
    if (preloaded?.some((match) => match.status === 'error')) {
      await fail('unreachable');
      return false;
    }
    return true;
  };
  try {
    if (open !== null && !(await saveBrainWorkBeforeSwitch())) return;
    if (superseded()) return;
    if (preflight && !(await targetOpens(preflight, checked?.access ?? null))) return;
    if (!(await stillAdmitted())) return;
    noteArrivalIntent({
      kind: 'focus-kept-on',
      path: target.focus === 'heading' ? null : brainPath,
    });
    if (target.focus === 'files')
      setFilesArrival({ brainPath, from: target.returnFocusTo ?? null });
    if (target.focus === 'heading') requestArrivalFocus(brainPath);
    navigated = true;
    const shownEntry = router.history.location.state.__TSR_key;
    let pushedEntry: string | undefined;
    const ownPageChange = `${PAGE_LOAD}:${attempt.id}`;
    const stopWatching = router.history.subscribe(({ action }) => {
      if (pushedEntry !== undefined || action.type !== 'PUSH') return;
      if (router.history.location.state.switchAttempt !== ownPageChange) return;
      pushedEntry = router.history.location.state.__TSR_key;
      if (pushedEntry !== undefined && pushedEntry !== shownEntry)
        settlingSwitch = { attempt: attempt.id, entry: pushedEntry };
      if (stopUploads) stopCloudUploads();
    });
    const cancelled = Promise.withResolvers<void>();
    const stopCheckingDeparture = router.history.block({
      blockerFn: async ({ nextLocation, action }) => {
        if (action !== 'PUSH' || pushedEntry !== undefined) return false;
        if (nextLocation.state.switchAttempt !== ownPageChange) return false;
        if (superseded()) {
          cancelled.resolve();
          return true;
        }
        if (checked === null || checked.current()) return false;
        if (await stillAdmitted()) {
          checked?.enter();
          return false;
        }
        if (!superseded()) noteNavigationStayed();
        cancelled.resolve();
        return true;
      },
      enableBeforeUnload: false,
    });
    checked?.enter();
    const stay = nextNavigationStay(() => pushedEntry === undefined);
    void stay.stayed.then(() => {
      stopWatching();
      checked?.retire();
    });
    const navigation = navigateToSwitchTarget(router, target, hash, ownPageChange);
    try {
      await Promise.race([navigation, cancelled.promise]);
    } finally {
      stopWatching();
      stopCheckingDeparture();
      stay.stop();
    }
    const arrived =
      pushedEntry !== undefined && router.history.location.state.__TSR_key === pushedEntry;
    if (!arrived) checked?.retire();
    if (arrived && attempt.id === latestAttempt.id) target.onAccepted?.();
  } finally {
    if (settlingSwitch?.attempt === attempt.id) settlingSwitch = null;
    releaseMarkers(attempt.id, navigated);
  }
}

const DESTINATION_READS = 3;

const PAGE_LOAD = randomUUID();

function stopUploadsOnceLeft(router: CloudWebRouter, source: string): void {
  const stay = nextNavigationStay(() => true);
  const stopWatching = router.history.subscribe(() => {
    stop();
    if (leavesBrain(router.history.location.pathname, source)) stopCloudUploads();
  });
  const stop = () => {
    stopWatching();
    stay.stop();
  };
  void stay.stayed.then(stop);
}

async function namesOpenBrain(
  access: BrainAccessClassification,
  workspace: string,
  open: string,
): Promise<boolean> {
  if (access.kind !== 'member' || access.brain.id !== getBrowserBrainId()) return false;
  if (`/${workspace}/${access.brain.alias}` === open) return true;
  return (await brainIdAt(open).catch(() => null)) === access.brain.id;
}

function refusesEntry(access: BrainAccessClassification): boolean {
  return access.kind === 'none' || access.kind === 'unavailable' || access.kind === 'offline';
}

function isSameRoute(shown: string, route: string): boolean {
  if (shown === route) return true;
  return !shown.includes('?') && !route.includes('?') && isSameHash(shown, route);
}

async function navigateInOpenBrain(
  router: CloudWebRouter,
  target: BrainNavigationTarget,
  hash: string | undefined,
): Promise<void> {
  const previousRoute = currentRoute();
  const brainPath = targetBrainPath(target);
  const inBrain = () => !urlNamesAnotherBrain(brainPath);
  if (
    target.settingsSection !== undefined &&
    inBrain() &&
    (hash === undefined || isSameRoute(previousRoute, `#${hash}`))
  ) {
    await openBrainSettingsSection(router, target.settingsSection);
    if (hash?.startsWith('/')) requestRepeatAnchorNavigation();
    return;
  }
  if (target.keepsShownPage === true && inBrain() && presentsBrainEditor(router, brainPath)) {
    await dismissBrainSettings(router);
    return;
  }
  if (hash?.startsWith('/') && isSameRoute(previousRoute, `#${hash}`) && inBrain()) {
    await dismissBrainSettings(router);
    requestRepeatAnchorNavigation();
    return;
  }
  const stopFollowing = router.history.subscribe(() => {
    stopFollowing();
    queueMicrotask(() => {
      if (inBrain()) announceRouterNavigation(previousRoute);
    });
  });
  try {
    await navigateToSwitchTarget(router, target, hash);
  } finally {
    stopFollowing();
  }
}

function navigateToSwitchTarget(
  router: CloudWebRouter,
  target: BrainNavigationTarget,
  hash: string | undefined,
  switchAttempt?: string,
): Promise<void> {
  const { workspace, brain, settingsSection } = target;
  const marker = (shown: { readonly switchAttempt?: string }) => ({
    switchAttempt: switchAttempt ?? shown.switchAttempt,
  });
  if (workspace === THIS_COMPUTER_SEGMENT)
    return router.navigate({
      to: '/this-device/$brainId/',
      params: { brainId: brain },
      ...(settingsSection === undefined ? {} : { search: { settings: settingsSection } }),
      hash,
      state: marker,
    });
  const href = brainAddressOfRoute(targetBrainPath(target), hash === undefined ? '' : `#${hash}`);
  if (settingsSection === undefined)
    return router.navigate({
      href,
      state: (shown) => ({ ...newManagedHashEntry(shown), ...marker(shown) }),
    });
  return router.navigate({
    href: carryBrainSettings(href, `?settings=${encodeURIComponent(settingsSection)}`),
    state: (shown) => ({ ...marker(shown), brainSettingsOpenedHere: false }),
  });
}

export function openBrainSettingsFor(
  router: CloudWebRouter,
  brain: Pick<BrainSwitchTarget, 'workspace' | 'brain' | 'name' | 'refreshBrains'>,
  section: string,
): Promise<void> {
  const brainPath = targetBrainPath({ ...brain, focus: 'heading' });
  const shown = router.state.location.pathname;
  if (shown === brainPath || shown.startsWith(`${brainPath}/`))
    return openBrainSettingsSection(router, section);
  return switchToBrain(router, { ...brain, focus: 'heading', settingsSection: section });
}

export async function openBrainSettingsById(
  router: CloudWebRouter,
  brainId: string,
  section: string,
  lookup: {
    readonly find: () => Promise<Parameters<typeof openBrainSettingsFor>[1] | undefined>;
    readonly notFound: () => Promise<void>;
  },
): Promise<void> {
  const open = getBrainScope().brainPath;
  if (open !== null && getBrowserBrainId() === brainId && !urlNamesAnotherBrain(open))
    return openBrainSettingsSection(router, section);
  const attempt = beginAttempt(router);
  const brain = await lookup.find();
  if (isSuperseded(attempt)) return;
  return brain === undefined ? lookup.notFound() : openBrainSettingsFor(router, brain, section);
}

function preloadSwitchTarget(
  router: CloudWebRouter,
  target: BrainNavigationTarget,
  hash: string | undefined,
) {
  const { workspace, brain, settingsSection } = target;
  if (workspace === THIS_COMPUTER_SEGMENT)
    return router.preloadRoute({
      to: '/this-device/$brainId/',
      params: { brainId: brain },
      hash,
    });
  if (settingsSection === undefined)
    return router.preloadRoute({
      to: '/$workspace/$brain/',
      params: { workspace, brain },
      hash,
    });
  return router.preloadRoute({
    to: '/$workspace/$brain/',
    params: { workspace, brain },
    search: { settings: settingsSection },
    hash,
  });
}

export function resetBrainSwitchForTests(): void {
  setFilesArrival(null);
  noteArrivalIntent({ kind: 'reset' });
  settlingSwitch = null;
  dispatch({ kind: 'reset' });
}

export type ClickModifiers = Pick<
  MouseEvent,
  'button' | 'metaKey' | 'altKey' | 'ctrlKey' | 'shiftKey'
>;

export function isPlainActivation(event: ClickModifiers): boolean {
  return event.button === 0 && !event.metaKey && !event.altKey && !event.ctrlKey && !event.shiftKey;
}

subscribeBrainScope(() => {
  const shown = getBrainScope().brainPath;
  const resetInPlace = shown !== null && shown === scopePathHeard;
  scopePathHeard = shown;
  noteArrivalIntent({ kind: 'scope-moved' });
  if (resetInPlace && typeof document !== 'undefined' && !focusLeftOnShellPage())
    noteArrivalIntent({ kind: 'focus-kept-on', path: shown });
  state.uploadsPrompt?.answer('keep');
  dispatch({ kind: 'scope-moved', shown: getBrainScope().brainPath });
});
