import { existsSync } from 'node:fs';
import { parseCloudPageLink } from '@inkeep/openknowledge-core';
import type { createRemoteAccountAuth } from '@inkeep/openknowledge-core/cloud-auth';
import type {
  OkDesktopWindowKind,
  OkSettingsSection,
} from '@inkeep/openknowledge-core/desktop-bridge';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  type BrainIdentity,
  type CloudServer,
  type DeviceBrainId,
  parseCloudServer,
} from '@inkeep/openknowledge-core/names';
import {
  AccountRequestSchema,
  type AccountResult,
  LandingRequestSchema,
  type LandingResult,
  type WindowTarget,
  type WindowView,
} from '@inkeep/openknowledge-core/shell-bridge';
import type { FolderOwnerLookup } from '@inkeep/openknowledge-local-brain';
import type { AppWindowSender, HandedTarget } from '../app-windows/registry.ts';
import type { SignOutUploads } from '../cloud/sign-out-uploads.ts';
import type { SyncedItemResolution } from '../cloud/synced-item-resolver.ts';
import type { PersistedWindowBounds, RecentBrain } from '../state-store.ts';
import type { AppLink } from '../url-scheme.ts';
import {
  type AccountSignOutOutcome,
  type AccountStatus,
  type BackgroundProcessStateSource,
  createAccountRelay,
} from './account-relay.ts';
import {
  type AppLinkDeps,
  classifyHandedFile,
  createAppLinkRouter,
  type LoneFileOpening,
  type MarkdownFileOpening,
} from './app-links.ts';
import {
  createLandingCore,
  type LandingState,
  type SavedLoneFile,
  type SavedNoteWindow,
  type WindowPlacementRequest,
} from './landing.ts';
import { trackRecentBrains } from './recent-brains.ts';

export interface LandingAppWindow<Id> {
  readonly id: Id;
  readonly kind: OkDesktopWindowKind;
}

export interface LandingRegistry<Id> {
  byWebContents(webContentsId: number): LandingAppWindow<Id> | undefined;
  windowOf(event: AppWindowSender): LandingAppWindow<Id> | undefined;
  windows(): readonly LandingAppWindow<Id>[];
  takeStartTarget(id: Id): WindowTarget | null;
  queuedStartTarget(id: Id): WindowTarget | null;
  handTarget(id: Id, target: WindowTarget, delivery: number): HandedTarget;
  onClosed(listener: (window: LandingAppWindow<Id>) => void): () => void;
}

export interface LandingMainWindows<Id> {
  open(target: WindowTarget | null, placement: WindowPlacementRequest): Id;
  boundsOf(id: Id): PersistedWindowBounds | null;
  bringToFront(id: Id): void;
  focused(): LandingAppWindow<Id> | undefined;
}

export interface LandingIpc {
  handle(
    channel: string,
    listener: (event: AppWindowSender, raw: unknown) => Promise<unknown>,
  ): void;
  removeHandler(channel: string): void;
}

export interface LandingInstallDeps<Id> {
  readonly ipc: LandingIpc;
  readonly registry: LandingRegistry<Id>;
  readonly mainWindows: LandingMainWindows<Id>;
  readonly loneFiles: {
    open(path: string, placement: WindowPlacementRequest): Promise<LoneFileOpening>;
    saved(): readonly SavedLoneFile[];
  };
  readonly noteWindows: {
    saved(): readonly SavedNoteWindow[];
    restore(notes: readonly SavedNoteWindow[]): void;
  };
  readonly views: {
    window(id: Id): { readonly view: WindowView } | undefined;
    windows(): readonly { readonly window: Id; readonly view: WindowView }[];
    onChange(listener: () => void): () => void;
  };
  readonly startBrainByFolder: (window: Id, brain: DeviceBrainId, folder: string) => void;
  readonly locateBrainFolder: (brain: BrainIdentity) => Promise<string | null>;
  readonly lookupFolderOwner: (folder: string) => Promise<FolderOwnerLookup>;
  readonly locateSyncedDocument: (
    brainUrl: string,
    path: DocumentPath,
  ) => Promise<SyncedItemResolution>;
  readonly state: LandingState;
  readonly account: {
    readonly cloudOrigin: () => string | null;
    readonly frontDoor: Pick<
      ReturnType<typeof createRemoteAccountAuth>,
      'signIn' | 'accountStatus'
    >;
    readonly signOutOrigin: (origin: string) => Promise<AccountSignOutOutcome>;
    readonly backgroundProcess: BackgroundProcessStateSource;
    readonly signOutUploads: Pick<SignOutUploads, 'pending' | 'settle'>;
  };
  readonly links: {
    readonly refuseCloudLink: (server: CloudServer, configured: CloudServer | null) => void;
    readonly judgeBrainFile: AppLinkDeps<Id>['judgeBrainFile'];
    readonly refuseFile: AppLinkDeps<Id>['refuseFile'];
    readonly signInAgents: () => boolean;
    readonly reportBug: (window: Id) => void;
    readonly signIn: (window: Id) => void;
    readonly revealApp: () => void;
  };
  readonly onRecentsChanged: () => void;
  readonly now: () => Date;
  readonly logger: { warn(record: Record<string, unknown>, message: string): void };
}

export interface ClickedLink {
  readonly url: string;
  readonly webContentsId: number;
  readonly newWindow: boolean;
}

export interface HandedLink {
  readonly url: string;
  readonly webContentsId: number;
}

export interface LandingStart {
  readonly waitForLaunchLinks: () => Promise<void>;
  readonly drainQueuedLinks: () => void;
}

export interface Landing<Id> {
  start(input: LandingStart): Promise<void>;
  routeLink(link: AppLink): void;
  awaitLinkAnswer(answer: Promise<boolean>): void;
  hasPendingLinkAnswer(): boolean;
  followCloudPageLink(clicked: ClickedLink): boolean;
  followWindowRuleLink(handed: HandedLink): boolean;
  openMarkdownFile(path: string): Promise<MarkdownFileOpening>;
  land(target: WindowTarget): void;
  landIn(window: Id, target: WindowTarget): void;
  openNewWindow(): void;
  openSettings(sender?: { readonly id: number }, section?: OkSettingsSection): void;
  recentBrains(): readonly RecentBrain[];
  openRecentBrain(brain: BrainIdentity): void;
  clearRecentBrains(): void;
  accountChanged(origin: string, signedIn: boolean): void;
  signedIn(server: CloudServer): Promise<AccountStatus>;
  forgetBrain(brain: BrainIdentity): void;
  saveWindows(): void;
  dispose(): void;
}

export class NotAnAppWindowError extends Error {
  constructor(channel: string) {
    super(`${channel} answers only a registered window's own page.`);
    this.name = 'NotAnAppWindowError';
  }
}

const LANDING_CHANNEL = 'ok:landing:dispatch';
const ACCOUNT_CHANNEL = 'ok:account:dispatch';

type DispatchHandler<Result> = (event: AppWindowSender, raw: unknown) => Promise<Result>;

export function installLanding<Id>(deps: LandingInstallDeps<Id>): Landing<Id> {
  const mainWindowIds = (): Id[] =>
    deps.registry
      .windows()
      .filter((window) => window.kind === 'main')
      .map((window) => window.id);

  const core = createLandingCore<Id>({
    windows: {
      mainWindows: mainWindowIds,
      openMain: (target, placement) => deps.mainWindows.open(target, placement),
      handTarget: (id, target, delivery) => deps.registry.handTarget(id, target, delivery),
      bringToFront: (id) => deps.mainWindows.bringToFront(id),
      boundsOf: (id) => deps.mainWindows.boundsOf(id),
    },
    others: {
      loneFiles: () => deps.loneFiles.saved(),
      openLoneFile: async (path, placement) => {
        await deps.loneFiles.open(path, placement);
      },
      noteWindows: () => deps.noteWindows.saved(),
      restoreNoteWindows: (notes) => deps.noteWindows.restore(notes),
    },
    views: deps.views,
    state: deps.state,
  });

  const stopViews = deps.views.onChange(() => core.viewsChanged());

  const relay = createAccountRelay<Id>({
    cloudOrigin: deps.account.cloudOrigin,
    ensureSignedIn: (origin, signal) =>
      deps.account.frontDoor.signIn(origin, { interactive: true, signal }),
    signOut: deps.account.signOutOrigin,
    accountStatus: (origin) => deps.account.frontDoor.accountStatus(origin),
    backgroundProcess: deps.account.backgroundProcess,
    uploads: deps.account.signOutUploads,
    bringToFront: (window) => deps.mainWindows.bringToFront(window),
    logger: deps.logger,
  });

  const recents = trackRecentBrains<Id>({
    views: deps.views,
    state: deps.state,
    now: deps.now,
    onRecentsChanged: deps.onRecentsChanged,
  });

  const forgetBrain = (brain: BrainIdentity): void => {
    core.forgetBrain(brain);
    deps.onRecentsChanged();
  };

  const accountSignedOut = (origin: string): void => {
    const server = parseCloudServer(origin);
    if (server !== undefined) recents.accountSignedOut(server);
  };

  const mainId = (window: LandingAppWindow<Id> | undefined) =>
    window?.kind === 'main' ? window.id : null;
  const holdsQueuedDestination = (window: Id): boolean => {
    const queued = deps.registry.queuedStartTarget(window);
    return queued !== null && queued.kind !== 'settings';
  };
  const openSettings = (sender?: { readonly id: number }, section?: OkSettingsSection) => {
    const target: WindowTarget =
      section === undefined ? { kind: 'settings' } : { kind: 'settings', section };
    const asker = sender === undefined ? null : mainId(deps.registry.byWebContents(sender.id));
    const window =
      asker ??
      mainId(deps.mainWindows.focused()) ??
      deps.views.windows()[0]?.window ??
      mainWindowIds().at(-1);
    if (
      window === undefined ||
      holdsQueuedDestination(window) ||
      core.handOver(window, target) === 'gone'
    ) {
      deps.mainWindows.bringToFront(core.openWindowAt(target));
      return;
    }
    deps.mainWindows.bringToFront(window);
  };

  const cloudServer = (): CloudServer | null => {
    const origin = deps.account.cloudOrigin();
    return origin === null ? null : (parseCloudServer(origin) ?? null);
  };

  const visibleBrain = (brain: BrainIdentity) =>
    brain.host === 'device' || brain.server === cloudServer();
  const visibleRecents = () => recents.list().filter(({ brain }) => visibleBrain(brain));
  const targetServer = (target: WindowTarget): CloudServer | null => {
    switch (target.kind) {
      case 'brain':
        return target.brain.host === 'cloud' ? target.brain.server : null;
      case 'home':
        return target.place.host === 'cloud' ? target.place.account.server : null;
      case 'notice':
        return target.account.server;
      case 'cloud-page':
        return target.server;
      case 'this-mac-home':
        return target.arrival.kind === 'folder-needs-sign-in' ? target.arrival.brain.server : null;
      case 'settings':
        return null;
    }
  };
  const allowTarget = (target: WindowTarget) => {
    const server = targetServer(target);
    const configured = cloudServer();
    if (server === null || server === configured) return true;
    if (configured === null) core.land({ kind: 'home', place: { host: 'device' } });
    deps.links.refuseCloudLink(server, configured);
    return false;
  };

  const cloudPageTarget = (url: string): WindowTarget | null => {
    const page = parseCloudPageLink(url);
    if (page === null || page.server !== cloudServer()) return null;
    return { kind: 'cloud-page', server: page.server, path: page.path };
  };

  const followCloudPageLink = ({ url, webContentsId, newWindow }: ClickedLink): boolean => {
    const target = cloudPageTarget(url);
    if (target === null) return false;
    const clicked = mainId(deps.registry.byWebContents(webContentsId));
    if (newWindow) core.openWindowAt(target);
    else if (clicked === null) core.land(target);
    else core.landIn(clicked, target);
    return true;
  };

  const followWindowRuleLink = ({ url, webContentsId }: HandedLink): boolean => {
    const target = cloudPageTarget(url);
    if (target === null) return false;
    const source = mainId(deps.registry.byWebContents(webContentsId));
    if (source === null) core.land(target, { opensNoWindow: true });
    else core.landIn(source, target, { opensNoWindow: true });
    return true;
  };

  const windowThatCan = (accepts: (kind: OkDesktopWindowKind) => boolean): Id => {
    const focused = deps.mainWindows.focused();
    const recent = deps.views.windows().map(({ window }) => window);
    const rank = (id: Id) => {
      const at = recent.indexOf(id);
      return at === -1 ? recent.length : at;
    };
    const found =
      focused !== undefined && accepts(focused.kind)
        ? focused
        : deps.registry
            .windows()
            .filter((window) => accepts(window.kind))
            .sort((a, b) => rank(a.id) - rank(b.id))[0];
    if (found === undefined) return core.openNewWindow();
    deps.mainWindows.bringToFront(found.id);
    return found.id;
  };

  let restored: Promise<void> = Promise.resolve();
  const router = createAppLinkRouter<Id>({
    land: (target, landing) => core.land(target, landing),
    openNewWindow: () => {
      core.openNewWindow();
    },
    revealApp: deps.links.revealApp,
    cloudServer,
    refuseCloudLink: deps.links.refuseCloudLink,
    lookupFolderOwner: deps.lookupFolderOwner,
    startBrainByFolder: deps.startBrainByFolder,
    signedIn: (server) => relay.signedIn(server),
    locateSyncedDocument: deps.locateSyncedDocument,
    classifyFile: classifyHandedFile,
    judgeBrainFile: deps.links.judgeBrainFile,
    refuseFile: deps.links.refuseFile,
    openLoneFile: (file) => deps.loneFiles.open(file, { bounds: null }),
    openSettings: (section) => openSettings(undefined, section),
    signInAgents: deps.links.signInAgents,
    reportBug: async () => {
      await restored;
      deps.links.reportBug(windowThatCan((kind) => kind !== 'terminal'));
    },
    signIn: async () => {
      await restored;
      deps.links.signIn(windowThatCan((kind) => kind === 'main'));
    },
    logger: deps.logger,
  });

  const routing = new Set<Promise<void>>();
  const routeLink = (link: AppLink): void => {
    const run: Promise<void> = router
      .route(link)
      .catch((error: unknown) => {
        deps.logger.warn({ link: link.kind, err: error }, 'an app link could not be routed');
      })
      .finally(() => routing.delete(run));
    routing.add(run);
  };

  const answers = new Set<Promise<void>>();
  const awaitLinkAnswer = (answer: Promise<boolean>): void => {
    const waiting: Promise<void> = answer
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => answers.delete(waiting));
    answers.add(waiting);
  };

  const openFirstWindowAfterAnswers = async (): Promise<void> => {
    while (answers.size > 0 || routing.size > 0) {
      await Promise.allSettled([...answers, ...routing]);
    }
    if (deps.registry.windows().length === 0) core.openNewWindow();
  };

  const senderOf = (event: AppWindowSender, channel: string): Id => {
    const window = deps.registry.windowOf(event);
    if (window === undefined) throw new NotAnAppWindowError(channel);
    return window.id;
  };

  const landingHandler: DispatchHandler<LandingResult> = async (event, raw) => {
    const window = senderOf(event, LANDING_CHANNEL);
    const request = LandingRequestSchema.parse(raw);
    switch (request.kind) {
      case 'take-target':
        core.pageStarted(window);
        return { kind: 'take-target', result: deps.registry.takeStartTarget(window) };
      case 'target-not-followed':
        core.targetNotFollowed(window, request.delivery);
        return { kind: 'target-not-followed', result: null };
      case 'open-window':
        if (allowTarget({ kind: 'brain', brain: request.brain }))
          core.openWindowAt(
            request.destination === undefined
              ? { kind: 'brain', brain: request.brain }
              : { kind: 'brain', brain: request.brain, destination: request.destination },
          );
        return { kind: 'open-window', result: null };
      case 'brain-deleted':
        if (visibleBrain(request.brain)) forgetBrain(request.brain);
        return { kind: 'brain-deleted', result: null };
      case 'recent-brains':
        return {
          kind: 'recent-brains',
          result: await Promise.all(
            visibleRecents().map(async ({ brain, name }) => ({
              brain,
              name,
              folder: brain.host === 'device' ? await deps.locateBrainFolder(brain) : null,
            })),
          ),
        };
      case 'forget-recent':
        if (visibleBrain(request.brain)) recents.forget(request.brain);
        return { kind: 'forget-recent', result: null };
      case 'land':
        if (allowTarget(request.target)) core.land(request.target);
        return { kind: 'land', result: null };
    }
  };

  const accountHandler: DispatchHandler<AccountResult> = async (event, raw) => {
    const window = senderOf(event, ACCOUNT_CHANNEL);
    const request = AccountRequestSchema.parse(raw);
    switch (request.kind) {
      case 'sign-in':
        return { kind: 'sign-in', result: await relay.signIn(window, request.signInId) };
      case 'stop-waiting-for-sign-in':
        relay.stopWaiting(window, request.signInId);
        return { kind: 'stop-waiting-for-sign-in', result: null };
      case 'sign-out': {
        const result = await relay.signOut(request.pending ?? 'keep');
        const origin = deps.account.cloudOrigin();
        if (result.kind === 'signed-out' && origin !== null) accountSignedOut(origin);
        return { kind: 'sign-out', result };
      }
      case 'sign-out-pending':
        return { kind: 'sign-out-pending', result: await relay.signOutPending() };
    }
  };

  deps.ipc.handle(LANDING_CHANNEL, (event, raw: unknown) => landingHandler(event, raw));
  deps.ipc.handle(ACCOUNT_CHANNEL, (event, raw: unknown) => accountHandler(event, raw));

  const stopClosed = deps.registry.onClosed((window) => {
    core.windowClosed(window.id);
    relay.windowClosed(window.id);
  });

  return {
    async start(input) {
      const restoring = core.restoreSavedWindows({
        cloudServer: cloudServer(),
        fileExists: (path) => existsSync(path),
      });
      restored = restoring.settled;
      await input.waitForLaunchLinks();
      input.drainQueuedLinks();
      await restoring.settled;
      while (routing.size > 0) await Promise.allSettled(routing);
      void openFirstWindowAfterAnswers().catch((error: unknown) => {
        deps.logger.warn({ err: error }, 'the first window did not open');
      });
    },
    routeLink,
    awaitLinkAnswer,
    hasPendingLinkAnswer: () => answers.size > 0,
    followCloudPageLink,
    followWindowRuleLink,
    openMarkdownFile: (path) => router.openMarkdownFile(path),
    land: (target) => {
      if (allowTarget(target)) core.land(target);
    },
    landIn: (window, target) => {
      if (allowTarget(target)) core.landIn(window, target);
    },
    openNewWindow: () => {
      core.openNewWindow();
    },
    openSettings,
    recentBrains: visibleRecents,
    openRecentBrain: (brain) => {
      if (allowTarget({ kind: 'brain', brain })) core.land({ kind: 'brain', brain });
    },
    clearRecentBrains: () => {
      const state = deps.state.read();
      const hidden = state.recentBrains.filter(({ brain }) => !visibleBrain(brain));
      if (hidden.length === 0) return recents.clear();
      deps.state.write({ ...state, recentBrains: hidden });
      deps.onRecentsChanged();
    },
    accountChanged(origin, signedIn) {
      if (!signedIn) accountSignedOut(origin);
    },
    signedIn: (server) => relay.signedIn(server),
    forgetBrain,
    saveWindows: () => core.saveWindows(),
    dispose() {
      stopViews();
      stopClosed();
      core.dispose();
      recents.dispose();
      deps.ipc.removeHandler(LANDING_CHANNEL);
      deps.ipc.removeHandler(ACCOUNT_CHANNEL);
    },
  };
}
