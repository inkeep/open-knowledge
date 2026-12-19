import type {
  BrainCreateAnswer,
  BrainCreateCheckAnswer,
  BrainCreateCheckRequest,
  BrainCreateRequest,
  BrainDeleteAnswer,
  BrainDeletedRequest,
  BrainDeleteRequest,
  BrainFolderRevealAnswer,
  BrainFolderRevealRequest,
  BrainOpenAnswer,
  BrainOpenEvent,
  BrainOpenRequest,
  BrainTarget,
  CreateFromFolderAnswer,
  CreateFromFolderRequest,
  FolderOpenAnswer,
  FolderOpenRequest,
  ForgetRecentRequest,
  LocalEndpointSource,
  LoneFileLinkOutcome,
  LoneFileLinkRequest,
  LoneFileSession,
  OkDesktopBridge,
  OkDesktopWindowKind,
  OkOnboardingToastPayload,
  OkStateSnapshot,
  OkUpdateDownloadedInfo,
  OkUpdateDownloadProgressInfo,
  OkUpdateFetchingLatestInfo,
  OkUpdateManualCheckInfo,
  OkUpdateRelaunchFailedInfo,
  OkUpdateRelaunchingInfo,
  OkUpdateRelaunchResult,
  OkUpdateStuckHintInfo,
  OkWhatsNewInfo,
  OpenWaitRequest,
  RecentBrainEntry,
  SignInAnswer,
  SignInRequest,
  SignOutAnswer,
  WindowReport,
  WindowTarget,
  WindowTargetDelivery,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { parseCloudServer } from '@inkeep/openknowledge-core/names';
import type { SignOutPending, SignOutRequest } from '@inkeep/openknowledge-core/shell-bridge';
import { onTestFinished } from 'vitest';
import { switchBrainScope } from './brain-scope';

type Answer<Request, Result> = (request: Request) => Result | Promise<Result>;

export interface DesktopBridgeStandInAnswers {
  readonly stateQuery?: () => OkStateSnapshot | Promise<OkStateSnapshot>;
  readonly relaunchNow?: () => OkUpdateRelaunchResult | Promise<OkUpdateRelaunchResult>;
  readonly resetIncompatible?: () => void | Promise<void>;
  readonly checkNow?: () => void | Promise<void>;
  readonly openExternal?: Answer<string, void>;
  readonly open?: Answer<BrainOpenRequest, BrainOpenAnswer>;
  readonly openFolder?: Answer<FolderOpenRequest, FolderOpenAnswer>;
  readonly createFromFolder?: Answer<CreateFromFolderRequest, CreateFromFolderAnswer>;
  readonly create?: Answer<BrainCreateRequest, BrainCreateAnswer>;
  readonly checkCreate?: Answer<BrainCreateCheckRequest, BrainCreateCheckAnswer>;
  readonly revealFolder?: Answer<BrainFolderRevealRequest, BrainFolderRevealAnswer>;
  readonly deleteBrain?: Answer<BrainDeleteRequest, BrainDeleteAnswer>;
  readonly signIn?: Answer<SignInRequest, SignInAnswer>;
  readonly signOut?: () => SignOutAnswer | Promise<SignOutAnswer>;
  readonly signOutPending?: () => SignOutPending | Promise<SignOutPending>;
  readonly recentBrains?: () => readonly RecentBrainEntry[] | Promise<readonly RecentBrainEntry[]>;
  readonly openLink?: Answer<LoneFileLinkRequest, LoneFileLinkOutcome>;
  readonly openFileLink?: Answer<string, LoneFileLinkOutcome>;
}

export interface DesktopBridgeStandInOptions {
  readonly windowKind: OkDesktopWindowKind;
  readonly localEndpoint?: LocalEndpointSource;
  readonly startTarget?: WindowTarget;
  readonly loneFileSession?: LoneFileSession;
  readonly answers?: DesktopBridgeStandInAnswers;
  readonly otherMembers?: Partial<OkDesktopBridge>;
}

interface RecordedRequests {
  relaunchNow: number;
  resetIncompatible: number;
  checkNow: number;
  openExternal: string[];
  dismissDownloaded: string[];
  dismissWhatsNew: string[];
  open: BrainOpenRequest[];
  leave: OpenWaitRequest[];
  cancel: OpenWaitRequest[];
  openFolder: FolderOpenRequest[];
  createFromFolder: CreateFromFolderRequest[];
  create: BrainCreateRequest[];
  checkCreate: BrainCreateCheckRequest[];
  revealFolder: BrainFolderRevealRequest[];
  deleteBrain: BrainDeleteRequest[];
  reports: Omit<WindowReport, 'page'>[];
  pages: string[];
  startTargetTaken: number;
  openWindow: BrainTarget[];
  brainDeleted: BrainDeletedRequest[];
  targetsNotFollowed: number;
  refusedDeliveries: number[];
  refusedAfterSettled: number[];
  recentBrains: number;
  forgetRecent: ForgetRecentRequest[];
  land: WindowTarget[];
  signIn: SignInRequest[];
  stopWaitingForSignIn: SignInRequest[];
  signOut: SignOutRequest[];
  openLink: LoneFileLinkRequest[];
  openFileLink: string[];
}

export type DesktopBridgeStandInRequests = Readonly<{
  [Member in keyof RecordedRequests]: RecordedRequests[Member] extends readonly (infer Request)[]
    ? readonly Request[]
    : RecordedRequests[Member];
}>;

export interface DesktopBridgeStandIn {
  readonly requests: DesktopBridgeStandInRequests;
  readonly updateEvents: {
    downloaded(info: OkUpdateDownloadedInfo): void;
    relaunching(info: OkUpdateRelaunchingInfo): void;
    fetchingLatest(info: OkUpdateFetchingLatestInfo): void;
    downloadProgress(info: OkUpdateDownloadProgressInfo): void;
    relaunchFailed(info: OkUpdateRelaunchFailedInfo): void;
    whatsNew(info: OkWhatsNewInfo): void;
    whatsNewDismissed(info: { readonly version: string }): void;
    stuckHint(info: OkUpdateStuckHintInfo): void;
    manualCheck(info: OkUpdateManualCheckInfo): void;
  };
  sendOpenEvent(event: BrainOpenEvent): void;
  sendOnboardingToast(payload: OkOnboardingToastPayload): void;
  sendTarget(target: WindowTarget): number;
  holdRefusals(): () => void;
}

const ENDPOINT_NONE_YET: LocalEndpointSource = {
  current: () => ({ state: 'none-yet' }),
  subscribe: () => () => {},
};

function copiedAcrossTheBridge(source: LocalEndpointSource): LocalEndpointSource {
  return {
    current: () => structuredClone(source.current()),
    subscribe: (listener) => source.subscribe(listener),
  };
}

function unanswered(member: string): Promise<never> {
  return Promise.reject(
    new Error(
      `The desktop bridge stand-in has no answer for ${member}: state one in installDesktopBridgeStandIn's answers.`,
    ),
  );
}

function answerFrom<Request, Result>(
  member: string,
  answer: Answer<Request, Result> | undefined,
  record: Request[],
): (request: Request) => Promise<Result> {
  return async (request) => {
    record.push(request);
    return answer === undefined ? unanswered(member) : answer(request);
  };
}

function listenersOf<Payload>() {
  const listeners = new Set<(payload: Payload) => void>();
  return {
    subscribe(listener: (payload: Payload) => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    send(payload: Payload): void {
      for (const listener of listeners) listener(payload);
    },
  };
}

export function installDesktopBridgeStandIn(
  options: DesktopBridgeStandInOptions,
): DesktopBridgeStandIn {
  const answers = options.answers ?? {};
  const openEvents = listenersOf<BrainOpenEvent>();
  const onboardingToasts = listenersOf<OkOnboardingToastPayload>();
  const targets = listenersOf<WindowTargetDelivery>();
  let deliveries = 0;
  let refusalAnswered: Promise<void> = Promise.resolve();
  const updates = {
    downloaded: listenersOf<OkUpdateDownloadedInfo>(),
    relaunching: listenersOf<OkUpdateRelaunchingInfo>(),
    fetchingLatest: listenersOf<OkUpdateFetchingLatestInfo>(),
    downloadProgress: listenersOf<OkUpdateDownloadProgressInfo>(),
    relaunchFailed: listenersOf<OkUpdateRelaunchFailedInfo>(),
    whatsNew: listenersOf<OkWhatsNewInfo>(),
    whatsNewDismissed: listenersOf<{ readonly version: string }>(),
    stuckHint: listenersOf<OkUpdateStuckHintInfo>(),
    manualCheck: listenersOf<OkUpdateManualCheckInfo>(),
  };
  let startTarget = options.startTarget ?? null;
  const requests: RecordedRequests = {
    relaunchNow: 0,
    resetIncompatible: 0,
    checkNow: 0,
    openExternal: [],
    dismissDownloaded: [],
    dismissWhatsNew: [],
    open: [],
    leave: [],
    cancel: [],
    openFolder: [],
    createFromFolder: [],
    create: [],
    checkCreate: [],
    revealFolder: [],
    deleteBrain: [],
    reports: [],
    pages: [],
    startTargetTaken: 0,
    openWindow: [],
    brainDeleted: [],
    targetsNotFollowed: 0,
    refusedDeliveries: [],
    refusedAfterSettled: [],
    recentBrains: 0,
    forgetRecent: [],
    land: [],
    signIn: [],
    stopWaitingForSignIn: [],
    signOut: [],
    openLink: [],
    openFileLink: [],
  };

  const bridge: Partial<OkDesktopBridge> = {
    config: { cloudServer: parseCloudServer(location.origin) } as OkDesktopBridge['config'],
    appVersion: '9.9.8',
    accessibility: {
      isScreenReaderActive: () => false,
      onScreenReaderChanged: () => () => {},
    },
    ...options.otherMembers,
    onUpdateDownloaded: updates.downloaded.subscribe,
    onUpdateRelaunching: updates.relaunching.subscribe,
    onUpdateFetchingLatest: updates.fetchingLatest.subscribe,
    onUpdateDownloadProgress: updates.downloadProgress.subscribe,
    onUpdateRelaunchFailed: updates.relaunchFailed.subscribe,
    onWhatsNew: updates.whatsNew.subscribe,
    onWhatsNewDismissed: updates.whatsNewDismissed.subscribe,
    onUpdateStuckHint: updates.stuckHint.subscribe,
    onUpdateManualCheck: updates.manualCheck.subscribe,
    onboarding: options.otherMembers?.onboarding ?? { onToast: onboardingToasts.subscribe },
    update: {
      relaunchNow: async () => {
        requests.relaunchNow += 1;
        return answers.relaunchNow === undefined
          ? unanswered('update.relaunchNow')
          : answers.relaunchNow();
      },
      checkNow: async () => {
        requests.checkNow += 1;
        return answers.checkNow === undefined ? unanswered('update.checkNow') : answers.checkNow();
      },
      dismissWhatsNew: async (version) => {
        requests.dismissWhatsNew.push(version);
      },
      dismissDownloaded: async (version) => {
        requests.dismissDownloaded.push(version);
      },
    },
    state: {
      query: async () =>
        answers.stateQuery === undefined ? { schemaIncompatibility: null } : answers.stateQuery(),
      resetIncompatible: async () => {
        requests.resetIncompatible += 1;
        return answers.resetIncompatible === undefined
          ? unanswered('state.resetIncompatible')
          : answers.resetIncompatible();
      },
    },
    shell: {
      ...options.otherMembers?.shell,
      openExternal: answerFrom('shell.openExternal', answers.openExternal, requests.openExternal),
      openFileLink: answerFrom('shell.openFileLink', answers.openFileLink, requests.openFileLink),
    } as OkDesktopBridge['shell'],
    windowKind: options.windowKind,
    localBrains: {
      open: answerFrom('localBrains.open', answers.open, requests.open),
      leave: async (request) => {
        requests.leave.push(request);
      },
      cancel: async (request) => {
        requests.cancel.push(request);
      },
      openFolder: answerFrom('localBrains.openFolder', answers.openFolder, requests.openFolder),
      createFromFolder: answerFrom(
        'localBrains.createFromFolder',
        answers.createFromFolder,
        requests.createFromFolder,
      ),
      create: answerFrom('localBrains.create', answers.create, requests.create),
      checkCreate: answerFrom('localBrains.checkCreate', answers.checkCreate, requests.checkCreate),
      revealFolder: answerFrom(
        'localBrains.revealFolder',
        answers.revealFolder,
        requests.revealFolder,
      ),
      deleteBrain: answerFrom('localBrains.deleteBrain', answers.deleteBrain, requests.deleteBrain),
      onOpenEvent: openEvents.subscribe,
    },
    shellWindow: {
      report: async ({ page, ...report }) => {
        requests.reports.push(report);
        if (page !== undefined) requests.pages.push(page);
      },
      localEndpoint: copiedAcrossTheBridge(options.localEndpoint ?? ENDPOINT_NONE_YET),
    },
    landing: {
      takeStartTarget: async () => {
        requests.startTargetTaken += 1;
        const taken = startTarget;
        startTarget = null;
        return taken;
      },
      onTarget: targets.subscribe,
      openWindow: async (target) => {
        requests.openWindow.push(target);
      },
      targetNotFollowed: async (delivery) => {
        requests.targetsNotFollowed += 1;
        requests.refusedDeliveries.push(delivery);
        if (requests.reports.some(({ settled }) => (settled ?? 0) >= delivery))
          requests.refusedAfterSettled.push(delivery);
        await refusalAnswered;
      },
      brainDeleted: async (request) => {
        requests.brainDeleted.push(request);
      },
      recentBrains: async () => {
        requests.recentBrains += 1;
        return answers.recentBrains === undefined
          ? unanswered('landing.recentBrains')
          : answers.recentBrains();
      },
      forgetRecent: async (request) => {
        requests.forgetRecent.push(request);
      },
      land: async (target) => {
        requests.land.push(target);
      },
    },
    account: {
      signIn: answerFrom('account.signIn', answers.signIn, requests.signIn),
      stopWaitingForSignIn: async (request) => {
        requests.stopWaitingForSignIn.push(request);
      },
      signOut: async (request) => {
        requests.signOut.push(request ?? {});
        return answers.signOut === undefined ? unanswered('account.signOut') : answers.signOut();
      },
      signOutPending: async () =>
        answers.signOutPending === undefined
          ? unanswered('account.signOutPending')
          : answers.signOutPending(),
    },
    loneFile: {
      session: async () => options.loneFileSession ?? null,
      openLink: answerFrom('loneFile.openLink', answers.openLink, requests.openLink),
    },
  };

  const previous = Object.getOwnPropertyDescriptor(window, 'okDesktop');
  Object.defineProperty(window, 'okDesktop', { configurable: true, value: bridge });
  onTestFinished(() => {
    switchBrainScope({ brainPath: null });
    if (previous === undefined) Reflect.deleteProperty(window, 'okDesktop');
    else Object.defineProperty(window, 'okDesktop', previous);
  });

  return {
    requests,
    updateEvents: {
      downloaded: updates.downloaded.send,
      relaunching: updates.relaunching.send,
      fetchingLatest: updates.fetchingLatest.send,
      downloadProgress: updates.downloadProgress.send,
      relaunchFailed: updates.relaunchFailed.send,
      whatsNew: updates.whatsNew.send,
      whatsNewDismissed: updates.whatsNewDismissed.send,
      stuckHint: updates.stuckHint.send,
      manualCheck: updates.manualCheck.send,
    },
    sendOpenEvent: openEvents.send,
    sendOnboardingToast: onboardingToasts.send,
    sendTarget: (target) => {
      deliveries += 1;
      targets.send({ target, delivery: deliveries });
      return deliveries;
    },
    holdRefusals: () => {
      const answered = Promise.withResolvers<void>();
      refusalAnswered = answered.promise;
      return () => {
        refusalAnswered = Promise.resolve();
        answered.resolve();
      };
    },
  };
}
