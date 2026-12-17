import type {
  CloudFolderState,
  CloudFolderStateEvent,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { type RelayRequest, relayMethod } from '@inkeep/openknowledge-core/server';
import type { DaemonEvent } from '../index.ts';
import {
  type AssetRootKind,
  type AssetRootViewDeps,
  assetRootViews,
  type FolderBindingManager,
  type StagingFolderResult,
} from './folder-bindings.ts';
import { readFolderMessage, writeFolderMessage } from './folder-messages.ts';
import { REVIEW_RELAY_METHODS } from './folder-review.ts';

export const RELAYED_FOLDER_METHODS = [
  'bind',
  'suggestFolder',
  'bindPrepared',
  'change',
  'bindingTarget',
  'unbind',
  'turnOff',
  'remove',
  'pauseForSignOut',
  'openFolder',
  'resumeForBrain',
  'retryDoc',
  'recheckUpload',
  'repairDoc',
  'resolveDoc',
  'conflictContent',
  'history',
  'repairFolder',
  'retryFolder',
  'markSeen',
  'dismissActivity',
  'retryAsset',
  'ensureStaging',
  'endUploadsForSignOut',
  'localCopy',
  'localCopies',
  'uploadNow',
  'removeLinks',
  'leaseLinks',
  'releaseLinks',
  'reconcile',
  'rescan',
  'safetyStatus',
  'reconnectRoot',
  'confirmRootReplacement',
  'reenableFolder',
  'retiredFolders',
  'gitCoverage',
  'confirmGitCoverage',
  'branchProposal',
  'preflightFolder',
  ...REVIEW_RELAY_METHODS,
] as const satisfies readonly (keyof FolderBindingManager)[];

export const RELAYED_FOLDER_QUERIES = [
  'syncedLocation',
] as const satisfies readonly (keyof FolderBindingManager)[];

export type FolderRelayEvent =
  | { readonly kind: 'state'; readonly projectUrl: string; readonly state: CloudFolderState | null }
  | {
      readonly kind: 'daemon';
      readonly projectUrl: string;
      readonly event: DaemonEvent;
      readonly root?: AssetRootKind;
    };

export interface RemoteFolderBindingManager extends FolderBindingManager {
  refresh(): Promise<void>;
  boundFolders(): readonly string[];
}

export type RemoteAssetRootDeps = Omit<AssetRootViewDeps, 'boundFolder'>;

export function createRemoteFolderBindingManager(options: {
  readonly request: RelayRequest;
  readonly roots: RemoteAssetRootDeps;
  readonly subscribe: (listener: (event: FolderRelayEvent) => void) => () => void;
  readonly onError?: (method: string, error: unknown) => void;
}): RemoteFolderBindingManager {
  const request: RelayRequest = async (kind, params) =>
    readFolderMessage(await options.request(kind, writeFolderMessage(params)));
  const call = relayMethod(request, 'folder');
  const ask = relayMethod(request, 'folder-query');
  const states = new Map<string, CloudFolderState | null>();
  const stateListeners = new Set<(event: CloudFolderStateEvent) => void>();
  const daemonListeners = new Set<
    (brainUrl: string, event: DaemonEvent, root: AssetRootKind) => void
  >();
  const unsubscribe = options.subscribe((event) => {
    if (event.kind === 'state') {
      states.set(event.projectUrl, event.state);
      for (const listener of stateListeners)
        listener({ projectUrl: event.projectUrl, state: event.state });
      return;
    }
    for (const listener of daemonListeners)
      listener(event.projectUrl, event.event, event.root ?? 'folder');
  });
  type Relayed = (typeof RELAYED_FOLDER_METHODS)[number];
  const relay =
    <K extends Relayed>(method: K) =>
    (...args: Parameters<FolderBindingManager[K]>) =>
      call(method, ...args) as ReturnType<FolderBindingManager[K]>;
  type Queried = (typeof RELAYED_FOLDER_QUERIES)[number];
  const query =
    <K extends Queried>(method: K) =>
    (...args: Parameters<FolderBindingManager[K]>) =>
      ask(method, ...args) as ReturnType<FolderBindingManager[K]>;
  const fireAndForget =
    <K extends Relayed>(method: K) =>
    (...args: Parameters<FolderBindingManager[K]>) => {
      void call(method, ...args).catch((error: unknown) => options.onError?.(method, error));
    };
  const boundFolder = (brainUrl: string): string | null => {
    const running = states.get(brainUrl)?.folder;
    if (running) return running;
    const bound = options.roots.loadBindings().filter((b) => b.projectUrl === brainUrl);
    const principal = options.roots.currentPrincipal(brainUrl);
    if (principal === null) return bound.length === 1 ? (bound[0]?.folder ?? null) : null;
    return (
      bound.find((b) => b.principalId === principal)?.folder ??
      bound.find((b) => b.principalId === null)?.folder ??
      null
    );
  };
  const roots = assetRootViews({ ...options.roots, boundFolder });
  const startStaging = fireAndForget('ensureStaging');
  const ensureStaging = (brainUrl: string): StagingFolderResult => {
    const prepared = roots.prepareStaging(brainUrl);
    if (!prepared.ok) return prepared;
    startStaging(brainUrl);
    return { ok: true, folder: prepared.folder };
  };
  return {
    bind: relay('bind'),
    preflightFolder: relay('preflightFolder'),
    suggestFolder: relay('suggestFolder'),
    bindPrepared: relay('bindPrepared'),
    change: relay('change'),
    bindingTarget: relay('bindingTarget'),
    unbind: relay('unbind'),
    turnOff: relay('turnOff'),
    remove: relay('remove'),
    pauseForSignOut: relay('pauseForSignOut'),
    openFolder: relay('openFolder'),
    resumeForBrain: relay('resumeForBrain'),
    retryDoc: relay('retryDoc'),
    recheckUpload: relay('recheckUpload'),
    repairDoc: relay('repairDoc'),
    resolveDoc: relay('resolveDoc'),
    conflictContent: relay('conflictContent'),
    history: relay('history'),
    repairFolder: relay('repairFolder'),
    retryFolder: relay('retryFolder'),
    markSeen: relay('markSeen'),
    dismissActivity: relay('dismissActivity'),
    retryAsset: relay('retryAsset'),
    ensureStaging,
    writeRoot: (brainUrl: string) => roots.writeRoot(brainUrl, ensureStaging),
    assetRoots: roots.assetRoots,
    accountRoots: roots.accountRoots,
    ownedRoots: roots.ownedRoots,
    endUploadsForSignOut: relay('endUploadsForSignOut'),
    localCopy: relay('localCopy'),
    localCopies: relay('localCopies'),
    syncedLocation: query('syncedLocation'),
    uploadNow: relay('uploadNow'),
    removeLinks: relay('removeLinks'),
    leaseLinks: fireAndForget('leaseLinks'),
    releaseLinks: fireAndForget('releaseLinks'),
    reconcile: relay('reconcile'),
    rescan: relay('rescan'),
    safetyStatus: relay('safetyStatus'),
    reconnectRoot: relay('reconnectRoot'),
    confirmRootReplacement: relay('confirmRootReplacement'),
    reenableFolder: relay('reenableFolder'),
    retiredFolders: relay('retiredFolders'),
    gitCoverage: relay('gitCoverage'),
    confirmGitCoverage: relay('confirmGitCoverage'),
    branchProposal: relay('branchProposal'),
    reviewStatus: relay('reviewStatus'),
    reviewPage: relay('reviewPage'),
    reviewRefresh: relay('reviewRefresh'),
    reviewKeepPaused: relay('reviewKeepPaused'),
    reviewResume: relay('reviewResume'),
    reviewApprove: relay('reviewApprove'),
    reviewReject: relay('reviewReject'),
    reviewItemContent: relay('reviewItemContent'),
    stageConflictChoice: relay('stageConflictChoice'),
    unstageConflictChoice: relay('unstageConflictChoice'),
    getState: (brainUrl: string) => states.get(brainUrl) ?? null,
    onState(listener: (event: CloudFolderStateEvent) => void) {
      stateListeners.add(listener);
      return () => {
        stateListeners.delete(listener);
      };
    },
    onDaemonEvent(listener: (brainUrl: string, event: DaemonEvent, root: AssetRootKind) => void) {
      daemonListeners.add(listener);
      return () => {
        daemonListeners.delete(listener);
      };
    },
    stopAll: async () => undefined,
    dispose: () => {
      unsubscribe();
      stateListeners.clear();
      daemonListeners.clear();
    },
    async refresh() {
      const before = new Map(states);
      const listed = (await request('folder-states', {})) as
        | { projectUrl: string; state: CloudFolderState | null }[]
        | null;
      const unchanged = (brainUrl: string) => states.get(brainUrl) === before.get(brainUrl);
      const kept = new Set<string>();
      for (const entry of listed ?? []) {
        kept.add(entry.projectUrl);
        if (!unchanged(entry.projectUrl)) continue;
        states.set(entry.projectUrl, entry.state);
        if (entry.state === null) continue;
        for (const listener of stateListeners)
          listener({ projectUrl: entry.projectUrl, state: entry.state });
      }
      for (const [brainUrl, state] of before) {
        if (state === null || kept.has(brainUrl) || !unchanged(brainUrl)) continue;
        states.set(brainUrl, null);
        for (const listener of stateListeners) listener({ projectUrl: brainUrl, state: null });
      }
    },
    boundFolders: () =>
      [...states.values()].flatMap((state) => (state?.folder ? [state.folder] : [])),
  };
}
