import { useEffect, useState, useSyncExternalStore } from 'react';
import { useDocumentContext } from '@/editor/DocumentContext';
import { docSavesRefused, subscribeDocSavesRefused } from '@/editor/document-save-notices';
import type { ProviderPool } from '@/editor/provider-pool';
import { recoveryCopyOffers, subscribeRecoveryCopyOffers } from '@/editor/recovery-copy-offers';
import { useRecoveryFailure } from '@/editor/recovery-failure';
import { useAppUpdateRequired } from '@/lib/app-update-required';
import { brainSyncPausedForAccess, subscribeBrainAdmission } from '@/lib/brain-admission';
import {
  getBrowserBrainEditAccess,
  getBrowserBrainPrincipal,
  resolveStorageNamespace,
  subscribeBrowserBrain,
  useBrowserBrainId,
} from '@/lib/brain-capabilities';
import { registerBrainScopeReset } from '@/lib/brain-scope';
import {
  useAccountSessionEndedForShownBrain,
  useBrainNavigationState,
  useBrainSessionEnded,
} from '@/lib/brain-session-ended';
import { docRefusedForStorage, subscribeBrainStorage } from '@/lib/brain-storage-store';
import {
  type BrowserNetwork,
  type CloudConnection,
  createCloudConnectionMonitor,
  useCloudConnection,
} from '@/lib/cloud-connection';
import { isCloudBrain } from '@/lib/cloud-connection-copy';
import { useCloudConvertRunning } from '@/lib/cloud-convert-running';
import type { CollaborationSession } from '@/lib/collaboration-session';
import { useDeviceSaveFailure } from '@/lib/device-save-failure';
import type { HeldNewPage, HeldNewPages } from '@/lib/held-new-pages';
import { useImportAgainState } from '@/lib/import-again';
import { pageCreateRefusals, subscribePageCreateRefusals } from '@/lib/page-create-refusals';
import { usePresentedPendingBrain } from '@/lib/pending-brain-presentation';
import { readPendingBrains, subscribePendingBrains } from '@/lib/pending-brain-record';
import { useRelaunchInFlight } from '@/lib/relaunch-store';
import { noteStuckSaveEnded } from '@/lib/stuck-save-retry';
import { publishShownSyncStatus } from '@/lib/sync-dot-shown-status';
import {
  firstUnconfirmedAt,
  initialSyncStatus,
  type ShownSyncStatus,
  type SyncAccountProblem,
  type SyncDotEvent,
  type SyncDotModel,
  type SyncFacts,
  type SyncProblem,
  stepSyncStatus,
  syncStatusWakeAt,
} from '@/lib/sync-status';
import { stuckSaveLogLine } from '@/lib/sync-stuck-log';

const PENDING_REFRESH_MS = 250;
const STUCK_PAGES_LOGGED = 20;
const NO_PENDING: readonly string[] = [];
const NO_HELD_PAGES: HeldNewPages = { awaiting: [], created: [] };
const UNTRACKED: BrainSyncStatus = {
  issues: [],
  account: null,
  showsAccountProblems: false,
};

interface BrainSyncStatus {
  readonly issues: readonly ShownSyncStatus[];
  readonly account: SyncAccountProblem | null;
  readonly showsAccountProblems: boolean;
}

const LOCAL_SERVER_NETWORK: BrowserNetwork = {
  isOnline: () => true,
  subscribe: () => () => {},
};

function samePages(current: readonly string[], next: readonly string[]): boolean {
  return current.length === next.length && current.every((page, index) => page === next[index]);
}

function sameHeldPages(current: readonly HeldNewPage[], next: readonly HeldNewPage[]): boolean {
  return JSON.stringify(current) === JSON.stringify(next);
}

function sameHolds(current: HeldNewPages, next: HeldNewPages): boolean {
  return (
    sameHeldPages(current.awaiting, next.awaiting) && sameHeldPages(current.created, next.created)
  );
}

function sameProblems(current: readonly SyncProblem[], next: readonly SyncProblem[]): boolean {
  return JSON.stringify(current) === JSON.stringify(next);
}

function sameFacts(current: SyncFacts, next: SyncFacts): boolean {
  return (
    current.brain === next.brain &&
    current.connection === next.connection &&
    current.settingUp === next.settingUp &&
    current.setupFailed === next.setupFailed &&
    current.movingToCloud === next.movingToCloud &&
    samePages(current.keptPages, next.keptPages) &&
    current.recoveryFailed === next.recoveryFailed &&
    current.account === next.account &&
    current.accessPaused === next.accessPaused &&
    current.pending === next.pending &&
    samePages(current.unreadable, next.unreadable) &&
    sameHeldPages(current.creating, next.creating) &&
    sameHeldPages(current.created, next.created) &&
    sameProblems(current.problems, next.problems)
  );
}

function samePendingPages(current: readonly string[], next: readonly string[]): boolean {
  return samePages(current, next) && !next.some(lacksCurrentWait);
}

function lacksCurrentWait(name: string): boolean {
  if (sharedModel === null) return false;
  const wait = sharedModel.waits.get(name);
  return wait === undefined || wait.discarded;
}

function uncommittedPages(pool: ProviderPool): readonly string[] {
  return pool.documentPathsUncommitted();
}

function unreadablePages(pool: ProviderPool): readonly string[] {
  return pool.documentPathsOnlyUnreadable();
}

function heldNewPages(pool: ProviderPool): HeldNewPages {
  return pool.heldNewPages();
}

function usePoolRead<T>(
  pool: ProviderPool | null,
  read: (pool: ProviderPool) => T,
  same: (current: T, next: T) => boolean,
  none: T,
): T | null {
  const [value, setValue] = useState<T | null>(null);
  useEffect(() => {
    if (pool === null) {
      setValue(none);
      return;
    }
    let timer: ReturnType<typeof setTimeout> | null = null;
    const refresh = () => {
      if (timer !== null) return;
      timer = setTimeout(() => {
        timer = null;
        const next = read(pool);
        setValue((current) => (current !== null && same(current, next) ? current : next));
      }, PENDING_REFRESH_MS);
    };
    setValue(read(pool));
    const stopUnsynced = pool.addUnsyncedWorkListener(refresh);
    const stopCommitted = pool.addCommitListener(refresh);
    return () => {
      stopUnsynced();
      stopCommitted();
      if (timer !== null) clearTimeout(timer);
    };
  }, [pool, read, same, none]);
  return value;
}

let sharedModel: SyncDotModel | null = null;
const modelListeners = new Set<() => void>();

function readSharedModel(): SyncDotModel | null {
  return sharedModel;
}

function subscribeSharedModel(listener: () => void): () => void {
  modelListeners.add(listener);
  return () => {
    modelListeners.delete(listener);
  };
}

type StuckStatus = Extract<ShownSyncStatus, { kind: 'stuck' | 'access-paused-unsaved' }>;

let stuckShownAt: number | null = null;

function stuckIssue(model: SyncDotModel | null): StuckStatus | undefined {
  return model?.issues.find(
    (issue): issue is StuckStatus =>
      issue.kind === 'stuck' || issue.kind === 'access-paused-unsaved',
  );
}

function logStuckChange(next: SyncDotModel | null): void {
  const stuck = stuckIssue(next);
  if (stuck !== undefined && next !== null && stuckShownAt === null) {
    const now = Date.now();
    stuckShownAt = now;
    console.warn(
      stuckSaveLogLine(
        {
          event: 'ok-sync-save-stuck',
          projectKind: next.facts.brain,
          connection: next.facts.connection,
          waitedInWindowMs: now - (firstUnconfirmedAt(next) ?? now),
          pageCount: stuck.pages.length,
        },
        committedPool?.uncommittedDiagnostics(stuck.pages.slice(0, STUCK_PAGES_LOGGED)) ?? [],
      ),
    );
    return;
  }
  if (stuck === undefined && stuckShownAt !== null) {
    console.info(
      JSON.stringify({
        event: 'ok-sync-save-stuck-ended',
        stuckMs: Date.now() - stuckShownAt,
        shown: next?.status.kind ?? 'closed',
      }),
    );
    stuckShownAt = null;
    noteStuckSaveEnded();
  }
}

function updateSharedModel(next: (current: SyncDotModel | null) => SyncDotModel | null) {
  const updated = next(sharedModel);
  if (updated === sharedModel) return;
  sharedModel = updated;
  logStuckChange(updated);
  publishShownSyncStatus(updated?.status.kind ?? null);
  for (const listener of modelListeners) listener();
}

let committedPool: ProviderPool | null = null;
let stopCommitTracking: () => void = () => {};

function trackCommits(pool: ProviderPool): void {
  if (pool === committedPool) return;
  stopCommitTracking();
  committedPool = pool;
  const record = (event: SyncDotEvent) =>
    updateSharedModel((current) =>
      current === null ? current : stepSyncStatus(current, event, Date.now()),
    );
  const stopCommits = pool.addCommitListener((documentPath) =>
    record({ kind: 'committed', documentPath }),
  );
  pool.setOnDraftChange(({ fromDocumentPath, toDocumentPath }) =>
    record(
      toDocumentPath === null
        ? { kind: 'discarded', documentPath: fromDocumentPath }
        : { kind: 'renamed', from: fromDocumentPath, to: toDocumentPath },
    ),
  );
  stopCommitTracking = () => {
    stopCommits();
    pool.setOnDraftChange(null);
  };
}

registerBrainScopeReset(() => {
  stopCommitTracking();
  stopCommitTracking = () => {};
  committedPool = null;
  updateSharedModel(() => null);
});

function useLocalServerConnection(session: CollaborationSession | null): CloudConnection {
  const [monitor, setMonitor] = useState<ReturnType<typeof createCloudConnectionMonitor> | null>(
    null,
  );
  useEffect(() => {
    if (session === null) return;
    const next = createCloudConnectionMonitor(LOCAL_SERVER_NETWORK);
    const unbind = next.bindSocket(session.websocket, () => session.closedOnPurpose);
    setMonitor(next);
    return () => {
      unbind();
      next.dispose();
      setMonitor(null);
    };
  }, [session]);
  const subscribe = monitor?.subscribe ?? noSubscription;
  const read = monitor?.current ?? connecting;
  return useSyncExternalStore(subscribe, read, read);
}

function noSubscription(): () => void {
  return () => {};
}

function connecting(): CloudConnection {
  return 'connecting';
}

function readAccountId(): string | null {
  return getBrowserBrainPrincipal()?.id ?? null;
}

function usePendingBrainSetup(): { readonly settingUp: boolean; readonly failed: boolean } {
  const brainId = useBrowserBrainId();
  const accountId = useSyncExternalStore(subscribeBrowserBrain, readAccountId, readAccountId);
  const presented = usePresentedPendingBrain();
  const readRecords = () => (accountId === null ? null : readPendingBrains(accountId));
  const records = useSyncExternalStore(subscribePendingBrains, readRecords, readRecords);
  const record = records?.find((pending) => pending.brainId === brainId);
  return {
    settingUp:
      brainId !== null &&
      (presented === brainId || record?.phase === 'accepted' || record?.phase === 'ready'),
    failed: record?.phase === 'failed',
  };
}

function useMovingToCloud(): boolean {
  const converting = useCloudConvertRunning();
  const relaunching = useRelaunchInFlight();
  const sessionEnded = useBrainSessionEnded();
  const importAgain = useImportAgainState();
  return (
    converting &&
    !relaunching &&
    !sessionEnded &&
    importAgain !== 'running' &&
    importAgain !== 'starting'
  );
}

function useSyncProblems(cloud: boolean): {
  readonly problems: readonly SyncProblem[];
  readonly keptPages: readonly string[];
  readonly account: SyncAccountProblem | null;
} {
  const updateRequired = useAppUpdateRequired();
  const deviceSaveFailure = useDeviceSaveFailure();
  const accountEnded = useAccountSessionEndedForShownBrain();
  const navigation = useBrainNavigationState();
  const storageRefused = useSyncExternalStore(
    subscribeBrainStorage,
    docRefusedForStorage,
    docRefusedForStorage,
  );
  const savesRefused = useSyncExternalStore(
    subscribeDocSavesRefused,
    docSavesRefused,
    docSavesRefused,
  );
  const createRefused = useSyncExternalStore(
    subscribePageCreateRefusals,
    pageCreateRefusals,
    pageCreateRefusals,
  );
  const recoveries = useSyncExternalStore(
    subscribeRecoveryCopyOffers,
    recoveryCopyOffers,
    recoveryCopyOffers,
  );
  const editAccess = useSyncExternalStore(
    subscribeBrowserBrain,
    getBrowserBrainEditAccess,
    getBrowserBrainEditAccess,
  );
  const namespace = resolveStorageNamespace();
  const shownRecoveries = recoveries.filter((recovery) => recovery.namespace === namespace);
  const refusedPages = [
    ...new Set(
      shownRecoveries
        .filter((recovery) => recovery.refused)
        .map((recovery) => recovery.documentPath),
    ),
  ];
  const keptPages = [
    ...new Set(
      shownRecoveries
        .filter((recovery) => !recovery.refused)
        .map((recovery) => recovery.documentPath),
    ),
  ];
  const problems: SyncProblem[] = [];
  if (updateRequired) problems.push({ kind: 'update-required' });
  if (deviceSaveFailure !== null) problems.push({ kind: 'device-save-failed' });
  if (refusedPages.length > 0)
    problems.push({
      kind: cloud && editAccess.kind === 'view-only' ? 'no-edit-access' : 'save-refused',
      documentPaths: refusedPages,
    });
  if (storageRefused !== null || savesRefused !== null)
    problems.push({ kind: 'storage-full', documentPath: savesRefused ?? storageRefused });
  for (const { documentPath, detail, keptIn, attempt } of createRefused)
    problems.push({ kind: 'create-failed', documentPath, detail, keptIn, attempt });
  const account: SyncAccountProblem | null = !cloud
    ? null
    : navigation.accountChanged
      ? 'other-account'
      : accountEnded || navigation.loginUrl !== null
        ? 'signed-out'
        : null;
  return { problems, keptPages, account };
}

export function useBrainSyncStatus(): BrainSyncStatus {
  const { collaborationSession, providerPool, readOnlyDocument } = useDocumentContext();
  const tracked = readOnlyDocument === undefined;
  const cloud = isCloudBrain();
  const cloudConnection = useCloudConnection();
  const localConnection = useLocalServerConnection(
    tracked && !cloud ? (collaborationSession ?? null) : null,
  );
  const pool = tracked ? (providerPool ?? null) : null;
  const pending = usePoolRead(pool, uncommittedPages, samePendingPages, NO_PENDING);
  const unreadable = usePoolRead(pool, unreadablePages, samePages, NO_PENDING);
  const held = usePoolRead(pool, heldNewPages, sameHolds, NO_HELD_PAGES);
  const setup = usePendingBrainSetup();
  const { problems, keptPages, account } = useSyncProblems(cloud);
  const movingToCloud = useMovingToCloud();
  const recoveryFailed = useRecoveryFailure() !== null;
  const accessPaused = useSyncExternalStore(
    subscribeBrainAdmission,
    brainSyncPausedForAccess,
    brainSyncPausedForAccess,
  );
  const facts: SyncFacts | null =
    pending === null || unreadable === null || held === null
      ? null
      : {
          brain: cloud ? 'cloud' : 'local',
          connection: cloud ? cloudConnection : localConnection,
          pending,
          unreadable,
          creating: held.awaiting,
          created: held.created,
          settingUp: cloud && setup.settingUp,
          setupFailed: cloud && setup.failed,
          movingToCloud,
          keptPages,
          recoveryFailed,
          problems,
          account,
          accessPaused: cloud && accessPaused,
        };
  const model = useSyncExternalStore(subscribeSharedModel, readSharedModel, readSharedModel);

  useEffect(() => {
    if (!tracked || facts === null) return;
    updateSharedModel((current) => {
      if (current === null) return initialSyncStatus(facts, Date.now());
      if (sameFacts(current.facts, facts)) return current;
      return stepSyncStatus(current, { kind: 'facts', facts }, Date.now());
    });
  });

  useEffect(() => {
    if (pool !== null) trackCommits(pool);
  }, [pool]);

  useEffect(() => {
    if (model === null) return;
    const wakeAt = syncStatusWakeAt(model);
    if (wakeAt === null) return;
    const timer = setTimeout(
      () =>
        updateSharedModel((current) =>
          current === null ? current : stepSyncStatus(current, { kind: 'tick' }, Date.now()),
        ),
      Math.max(0, wakeAt - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [model]);

  if (!tracked || model === null) return UNTRACKED;
  return {
    issues: model.issues,
    account: model.facts.account,
    showsAccountProblems: cloud,
  };
}
