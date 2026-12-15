import { randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import type { CreateNewBrainFailureReason } from '@inkeep/openknowledge-core';
import type {
  CloudFolderUnsafeLocation,
  OkServerRestartOutcome,
} from '@inkeep/openknowledge-core/desktop-bridge';
import {
  type BrainIdentity,
  type CloudServer,
  type DeviceBrainId,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import type {
  BrainServerHolder,
  BrainServerOptions,
  BrainServerReady,
  CreateBrainFromFolderRequest,
  StartBrainServerProgress,
} from '@inkeep/openknowledge-core/server';
import type {
  BrainCreateAnswer,
  BrainCreateCheckAnswer,
  BrainCreateCheckRequest,
  BrainCreateRequest,
  BrainFolderRevealAnswer,
  BrainOpenAnswer,
  BrainOpenEvent,
  BrainOpenFailure,
  BrainOpenRequest,
  CreateFromFolderAnswer,
  CreateFromFolderRequest,
  FolderOpenAnswer,
  FolderOpenRequest,
} from '@inkeep/openknowledge-core/shell-bridge';
import type { FolderOwnerLookup } from '@inkeep/openknowledge-local-brain';
import { REJECTION_REASON_COPY } from '@inkeep/openknowledge-server';
import type { BrainServerClient } from '../background/client/brain-server.ts';
import type { HostAnswer } from '../background/client/host-client.ts';
import type { DesktopLogger } from '../desktop-logger.ts';
import type { AccountStatus } from '../landing/account-relay.ts';
import type { ShellWindowId } from '../window-states/window-states.ts';
import { cloudBrainOf } from './cloud-brain-of.ts';
import { CREATE_FROM_FOLDER_WAIT_MS, readCreateFromFolderReply } from './create-from-folder.ts';
import { checkNewBrainFolder } from './new-brain-folder.ts';
import type { OpenedServers } from './opened-servers.ts';
import { localServerOrigin, type StartOutcome } from './start-outcomes.ts';
import type { StartRequest, StartWait, StartWaits, WaitEnding } from './start-waits.ts';

export type DeviceBrainIdentity = Extract<BrainIdentity, { readonly host: 'device' }>;

export type PreparedFolder =
  | { readonly kind: 'prepared'; readonly folder: string }
  | {
      readonly kind: 'refused';
      readonly reason: CreateNewBrainFailureReason;
      readonly message: string;
    };

export interface BrainOpenerDeps {
  readonly waits: StartWaits;
  readonly servers: OpenedServers;
  readonly brainServers: Pick<BrainServerClient, 'start' | 'locate'>;
  readonly serverOptions: () => BrainServerOptions;
  readonly sendEvent: (window: ShellWindowId, event: BrainOpenEvent) => void;
  readonly lookupFolderOwner: (folder: string) => Promise<FolderOwnerLookup>;
  readonly unsafeLocation: (folder: string) => CloudFolderUnsafeLocation | null;
  readonly pickFolder: (
    window: ShellWindowId,
    startAt: string | undefined,
  ) => Promise<string | null>;
  readonly confirmReimport: (
    window: ShellWindowId,
    input: { readonly folder: string; readonly databasePath: string },
  ) => Promise<boolean>;
  readonly signedIn: (server: CloudServer) => Promise<AccountStatus>;
  readonly prepareFolder: (request: BrainCreateRequest) => Promise<PreparedFolder>;
  readonly furnishNewBrain: (folder: string, request: BrainCreateRequest) => Promise<void>;
  readonly createBrainFromFolder: (request: CreateBrainFromFolderRequest) => Promise<HostAnswer>;
  readonly revealFolder: (folder: string) => boolean;
  readonly forgetBrain: (brain: DeviceBrainIdentity) => void;
  readonly logger: Pick<DesktopLogger, 'info' | 'warn'>;
}

export interface BrainOpener {
  open(window: ShellWindowId, request: BrainOpenRequest): Promise<BrainOpenAnswer>;
  openFolder(window: ShellWindowId, request: FolderOpenRequest): Promise<FolderOpenAnswer>;
  createFromFolder(
    window: ShellWindowId,
    request: CreateFromFolderRequest,
  ): Promise<CreateFromFolderAnswer>;
  create(window: ShellWindowId, request: BrainCreateRequest): Promise<BrainCreateAnswer>;
  checkCreate(request: BrainCreateCheckRequest): Promise<BrainCreateCheckAnswer>;
  startByFolder(window: ShellWindowId, brain: DeviceBrainId, folder: string): void;
  end(window: ShellWindowId, waiterId: string, ending: WaitEnding): void;
  windowClosed(window: ShellWindowId): void;
  locateFolder(brain: DeviceBrainId): Promise<string | null>;
  revealFolder(brain: DeviceBrainId): Promise<BrainFolderRevealAnswer>;
  restart(brain: DeviceBrainId): Promise<OkServerRestartOutcome>;
  ensure(brain: DeviceBrainId): Promise<void>;
}

type NewBrainStart =
  | { readonly kind: 'ready'; readonly ready: BrainServerReady; readonly brain: DeviceBrainId }
  | { readonly kind: 'failed'; readonly failure: BrainOpenFailure }
  | { readonly kind: 'declined' }
  | { readonly kind: 'stopped' };

const STOPPED_WAITING = { kind: 'stopped-waiting' } as const;

const CANNOT_OPEN_UNEXPLAINED: BrainOpenFailure = { kind: 'cannot-open', message: null };

const TRY_AGAIN = { kind: 'refused', reason: 'try-again' } as const;

function isMissingPath(path: string): boolean {
  try {
    statSync(path);
    return false;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR';
  }
}

export function createBrainOpener(deps: BrainOpenerDeps): BrainOpener {
  const holders = new Map<DeviceBrainId, BrainServerHolder>();
  const heldFolderStarts = new Map<ShellWindowId, StartWait>();
  const selections = new Map<ShellWindowId, { id: string; folder: string }>();
  const ensuring = new Map<DeviceBrainId, Promise<void>>();

  const startById = async (
    wait: StartWait,
    brain: DeviceBrainId,
    request: StartRequest,
    onProgress?: (progress: StartBrainServerProgress) => void,
  ): Promise<StartOutcome> => {
    const outcome = await deps.waits.run(wait, request, 'id', onProgress);
    if (outcome.kind === 'ready') {
      holders.delete(brain);
      deps.servers.ready(brain, outcome.ready);
    }
    if (outcome.kind === 'failed' && outcome.holder !== null) holders.set(brain, outcome.holder);
    return outcome;
  };

  const locateFolder = async (brain: DeviceBrainId): Promise<string | null> => {
    const located = await deps.brainServers.locate(brain);
    switch (located.kind) {
      case 'folder':
        return located.folder;
      case 'failed':
        return deps.servers.of(brain)?.folder ?? null;
      default:
        return null;
    }
  };

  const releaseHeldFolderStart = (window: ShellWindowId) => {
    const held = heldFolderStarts.get(window);
    if (held === undefined) return;
    heldFolderStarts.delete(window);
    deps.waits.end(window, held.waiterId, 'leave');
  };

  const holdFolderStart = (window: ShellWindowId, brain: DeviceBrainId, folder: string) => {
    releaseHeldFolderStart(window);
    const held = deps.waits.begin(window, `held-folder-start:${randomUUID()}`, 'main');
    heldFolderStarts.set(window, held);
    void deps.waits
      .run(held, { mode: 'start-or-reuse', target: { kind: 'folder', folder } }, 'folder')
      .then((outcome) => {
        if (outcome.kind !== 'ready') return;
        if (outcome.ready.projectId === null || outcome.ready.projectId === brain) {
          deps.servers.ready(brain, outcome.ready);
          return;
        }
        deps.logger.warn(
          {
            event: 'brain-opening.held-start-other-brain',
            folder,
            brainId: brain,
            readyProjectId: outcome.ready.projectId,
          },
          'a held folder start reached a server for another brain',
        );
      })
      .finally(() => {
        deps.waits.finish(held);
        if (heldFolderStarts.get(window) === held) heldFolderStarts.delete(window);
      });
  };

  const startNewBrain = async (
    window: ShellWindowId,
    wait: StartWait,
    folder: string,
    announce: boolean,
    initialName?: string,
  ): Promise<NewBrainStart> => {
    let brain: DeviceBrainId | null = null;
    const identify = (brainId: string | null): DeviceBrainId | null => {
      if (brain !== null || brainId === null) return brain;
      brain = parseDeviceBrainId(brainId) ?? null;
      if (brain !== null && announce && !wait.signal.aborted)
        deps.sendEvent(window, { kind: 'identified', waiterId: wait.waiterId, brainId: brain });
      return brain;
    };
    if (announce) deps.sendEvent(window, { kind: 'importing', waiterId: wait.waiterId, folder });
    let mode: 'start-or-reuse' | 'reimport' = 'start-or-reuse';
    for (;;) {
      const outcome = await deps.waits.run(
        wait,
        {
          mode,
          target: { kind: 'folder', folder, ...(initialName === undefined ? {} : { initialName }) },
        },
        'folder',
        ({ projectId: brainId, ...progress }) => {
          identify(brainId);
          if (announce)
            deps.sendEvent(window, { kind: 'progress', waiterId: wait.waiterId, progress });
        },
      );
      switch (outcome.kind) {
        case 'ready': {
          const identified = identify(outcome.ready.projectId);
          if (
            identified === null ||
            (outcome.ready.projectId !== null && outcome.ready.projectId !== identified)
          ) {
            deps.logger.warn(
              {
                event: 'brain-opening.new-brain-unidentified',
                folder,
                brainId: identified,
                readyProjectId: outcome.ready.projectId,
              },
              'a folder start reached a server for no brain or another brain',
            );
            return { kind: 'failed', failure: CANNOT_OPEN_UNEXPLAINED };
          }
          deps.servers.ready(identified, outcome.ready);
          return { kind: 'ready', ready: outcome.ready, brain: identified };
        }
        case 'database-missing': {
          if (mode === 'reimport') return { kind: 'failed', failure: CANNOT_OPEN_UNEXPLAINED };
          const reimport = await deps.confirmReimport(window, {
            folder,
            databasePath: outcome.databasePath,
          });
          if (wait.signal.aborted) return { kind: 'stopped' };
          if (!reimport) return { kind: 'declined' };
          mode = 'reimport';
          continue;
        }
        case 'failed':
          return { kind: 'failed', failure: outcome.failure };
        default:
          return { kind: 'stopped' };
      }
    }
  };

  const openPickedFolder = async (
    window: ShellWindowId,
    wait: StartWait,
    picked: string,
    selection: FolderOpenRequest['selection'],
  ): Promise<FolderOpenAnswer> => {
    const owner = await deps.lookupFolderOwner(picked);
    if (wait.signal.aborted) return STOPPED_WAITING;
    switch (owner.kind) {
      case 'unreadable':
        if (isMissingPath(picked)) {
          deps.logger.info(
            { event: 'brain-opening.folder-gone', folder: picked, detail: owner.detail },
            'a picked folder is no longer there',
          );
          return { kind: 'failed', failure: { kind: 'folder-not-found', folder: picked } };
        }
        deps.logger.warn(
          { event: 'brain-opening.folder-unreadable', folder: picked, detail: owner.detail },
          'a picked folder could not be told apart as a brain or not',
        );
        return { kind: 'failed', failure: CANNOT_OPEN_UNEXPLAINED };
      case 'refused':
        deps.logger.info(
          { event: 'brain-opening.folder-refused', folder: picked, detail: owner.message },
          'a picked folder holds a brain this version recognised and refused to open',
        );
        return { kind: 'failed', failure: { kind: 'cannot-open', message: owner.message } };
      case 'cloud-folder': {
        const brain = cloudBrainOf(owner.projectUrl);
        if (brain === null) {
          deps.logger.warn(
            { event: 'brain-opening.cloud-folder-unnamed', projectUrl: owner.projectUrl },
            'a synced folder names a Cloud brain address this app cannot read',
          );
          return { kind: 'failed', failure: CANNOT_OPEN_UNEXPLAINED };
        }
        const identity = { host: 'cloud', ...brain } as const;
        if ((await deps.signedIn(brain.server)) === 'signed-out')
          return { kind: 'needs-sign-in', folder: owner.asked, brain: identity };
        return { kind: 'brain', brain: identity, enclosing: owner.asked !== owner.folder };
      }
      case 'local-brain': {
        const brainId = parseDeviceBrainId(owner.projectId);
        if (brainId === undefined) return { kind: 'failed', failure: CANNOT_OPEN_UNEXPLAINED };
        holdFolderStart(window, brainId, owner.folder);
        return {
          kind: 'brain',
          brain: { host: 'device', brainId },
          enclosing: owner.asked !== owner.folder,
        };
      }
      case 'untied': {
        let unsafe: CloudFolderUnsafeLocation | null;
        try {
          unsafe = deps.unsafeLocation(owner.asked);
        } catch (error) {
          deps.logger.warn(
            { event: 'brain-opening.folder-unreadable', folder: owner.asked, err: error },
            'a picked folder could not be checked as a place for a brain',
          );
          return { kind: 'failed', failure: CANNOT_OPEN_UNEXPLAINED };
        }
        if (unsafe !== null) {
          deps.logger.info(
            { event: 'brain-opening.folder-unsafe', folder: owner.asked, location: unsafe },
            'a picked folder is a place that cannot become a brain',
          );
          return {
            kind: 'failed',
            failure: { kind: 'cannot-open', message: REJECTION_REASON_COPY[unsafe] },
          };
        }
        if (selection === undefined) {
          const selected = { id: randomUUID(), folder: owner.asked };
          selections.set(window, selected);
          return { kind: 'selected', ...selected };
        }
        const started = await startNewBrain(window, wait, owner.asked, true, selection.initialName);
        if (wait.signal.aborted) return STOPPED_WAITING;
        switch (started.kind) {
          case 'ready':
            return {
              kind: 'ready',
              origin: localServerOrigin(started.ready),
              brainId: started.brain,
            };
          case 'failed':
            return { kind: 'failed', failure: started.failure };
          case 'declined':
            return { kind: 'dismissed' };
          case 'stopped':
            return STOPPED_WAITING;
        }
      }
    }
  };

  return {
    async open(window, request) {
      const wait = deps.waits.begin(window, request.waiterId);
      try {
        const holder = request.stopHolder === true ? holders.get(request.brainId) : undefined;
        const target = { kind: 'id', projectId: request.brainId } as const;
        const running = startById(
          wait,
          request.brainId,
          holder === undefined
            ? { mode: 'start-or-reuse', target }
            : { mode: 'stop-holder', holder, target },
          ({ phase, done, total }) =>
            deps.sendEvent(window, {
              kind: 'progress',
              waiterId: request.waiterId,
              progress: { phase, done, total },
            }),
        );
        releaseHeldFolderStart(window);
        const outcome = await running;
        if (outcome.kind === 'failed' && outcome.failure.kind === 'not-on-this-computer')
          deps.forgetBrain({ host: 'device', brainId: request.brainId });
        if (wait.signal.aborted) return STOPPED_WAITING;
        switch (outcome.kind) {
          case 'ready':
            return { kind: 'ready', origin: localServerOrigin(outcome.ready) };
          case 'failed':
            return { kind: 'failed', failure: outcome.failure };
          default:
            return STOPPED_WAITING;
        }
      } finally {
        deps.waits.finish(wait);
      }
    },

    async openFolder(window, request) {
      const wait = deps.waits.begin(window, request.waiterId);
      try {
        releaseHeldFolderStart(window);
        if (request.selection !== undefined) {
          const selected = selections.get(window);
          if (selected === undefined || selected.id !== request.selection.id)
            return { kind: 'failed', failure: CANNOT_OPEN_UNEXPLAINED };
          return await openPickedFolder(window, wait, selected.folder, request.selection);
        }
        const picked = await deps.pickFolder(window, request.startAt);
        if (wait.signal.aborted) return STOPPED_WAITING;
        if (picked === null) return { kind: 'dismissed' };
        selections.delete(window);
        return await openPickedFolder(window, wait, picked, undefined);
      } finally {
        deps.waits.finish(wait);
      }
    },

    async createFromFolder(window, request) {
      const wait = deps.waits.begin(window, request.waiterId);
      try {
        const selected = selections.get(window);
        if (selected === undefined || selected.id !== request.selection.id)
          return { kind: 'failed', failure: CANNOT_OPEN_UNEXPLAINED };
        const attempt = { folder: selected.folder, workspaceId: request.workspaceId };
        let asked: HostAnswer;
        try {
          asked = await deps.createBrainFromFolder({
            folder: selected.folder,
            name: request.name,
            workspaceId: request.workspaceId,
            uploadConsent: request.uploadConsent,
            waitMs: CREATE_FROM_FOLDER_WAIT_MS,
          });
        } catch (error) {
          deps.logger.warn(
            { event: 'brain-opening.create-from-folder-failed', ...attempt, err: error },
            'the background process did not answer a request to make a Cloud brain from a folder',
          );
          return wait.signal.aborted ? STOPPED_WAITING : TRY_AGAIN;
        }
        if (wait.signal.aborted) return STOPPED_WAITING;
        if (!asked.answered)
          return { kind: 'failed', failure: { kind: 'background-process-needs-you' } };
        const read = readCreateFromFolderReply(asked.reply);
        if (read === undefined) {
          deps.logger.warn(
            { event: 'brain-opening.create-from-folder-unreadable', ...attempt },
            'the background process answered a request to make a Cloud brain from a folder in a shape this app cannot read',
          );
          return TRY_AGAIN;
        }
        const { answer } = read;
        deps.logger.info(
          {
            event: 'brain-opening.create-from-folder',
            ...attempt,
            ...read.host,
            answer: answer.kind,
            ...(answer.kind === 'refused' || answer.kind === 'made-not-syncing'
              ? { reason: answer.reason }
              : {}),
          },
          'a Cloud brain from a folder was asked for',
        );
        if (answer.kind === 'created') selections.delete(window);
        return answer;
      } finally {
        deps.waits.finish(wait);
      }
    },

    async create(window, request) {
      const asked = deps.waits.begin(window, request.waiterId);
      const start = deps.waits.begin(window, `create:${randomUUID()}`, 'main');
      const stopOnCancel = () => {
        if (asked.signal.reason === 'cancel') deps.waits.end(window, start.waiterId, 'cancel');
      };
      asked.signal.addEventListener('abort', stopOnCancel, { once: true });
      try {
        releaseHeldFolderStart(window);
        const prepared = await deps.prepareFolder(request);
        if (prepared.kind === 'refused')
          return { kind: 'create-failed', reason: prepared.reason, message: prepared.message };
        if (start.signal.aborted) return STOPPED_WAITING;
        const started = await startNewBrain(
          window,
          start,
          prepared.folder,
          false,
          request.initialName,
        );
        if (started.kind === 'ready') await deps.furnishNewBrain(prepared.folder, request);
        if (asked.signal.aborted) return STOPPED_WAITING;
        switch (started.kind) {
          case 'ready':
            return {
              kind: 'ready',
              origin: localServerOrigin(started.ready),
              brainId: started.brain,
            };
          case 'failed':
            return { kind: 'failed', failure: started.failure };
          default:
            return STOPPED_WAITING;
        }
      } finally {
        asked.signal.removeEventListener('abort', stopOnCancel);
        deps.waits.finish(start);
        deps.waits.finish(asked);
      }
    },

    checkCreate(request) {
      return checkNewBrainFolder(request, deps.lookupFolderOwner);
    },

    startByFolder(window, brain, folder) {
      holdFolderStart(window, brain, folder);
    },

    end(window, waiterId, ending) {
      deps.waits.end(window, waiterId, ending);
    },

    windowClosed(window) {
      selections.delete(window);
      releaseHeldFolderStart(window);
      deps.waits.endWindow(window);
    },

    locateFolder,

    async revealFolder(brain) {
      const folder = await locateFolder(brain);
      return folder !== null && deps.revealFolder(folder) ? 'revealed' : 'not-found';
    },

    async restart(brain) {
      const result = await deps.brainServers.start({
        mode: 'restart',
        waiterId: randomUUID(),
        target: { kind: 'id', projectId: brain },
        serverOptions: deps.serverOptions(),
      });
      if (result.kind === 'ready') {
        deps.servers.ready(brain, result);
        return { ok: true };
      }
      switch (result.failure.kind) {
        case 'older-server-stopping':
          return { ok: false, reason: 'still-stopping' };
        case 'other-channel-holder':
          return {
            ok: false,
            reason: 'other-channel',
            holderChannel: result.failure.holderChannel,
          };
        default:
          return { ok: false, reason: 'other' };
      }
    },

    ensure(brain) {
      const running = ensuring.get(brain);
      if (running !== undefined) return running;
      const wait = deps.waits.begin(null, `ensure:${randomUUID()}`, 'main');
      const task = startById(wait, brain, {
        mode: 'start-or-reuse',
        target: { kind: 'id', projectId: brain },
      })
        .then(() => undefined)
        .finally(() => {
          deps.waits.finish(wait);
          ensuring.delete(brain);
        });
      ensuring.set(brain, task);
      return task;
    },
  };
}
