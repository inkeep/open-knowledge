import type {
  BackgroundHostStatus,
  OkDesktopWindowKind,
} from '@inkeep/openknowledge-core/desktop-bridge';
import type { AppWindowEntry, StartBrainServerRequest } from '@inkeep/openknowledge-core/server';
import type { BrainDeleteRequest } from '@inkeep/openknowledge-core/shell-bridge';
import type { IpcMain, IpcMainInvokeEvent } from 'electron';
import type { EventChannels } from '../../shared/ipc-events.ts';
import type {
  BrainLocationResult,
  BrainServerImportProgress,
  BrainServerStartResult,
} from '../background/client/brain-server.ts';
import type {
  HostAnswer,
  LocalEndpointRead as HostEndpointRead,
} from '../background/client/host-client.ts';
import {
  installShellWindowMain,
  type ShellWindowHost,
  type ShellWindowMain,
  type ShellWindowMainDeps,
} from './install.ts';
import type { RegisteredWindow, ShellWindowRegistry } from './registry.ts';
import type { ShellWindowId } from './window-states.ts';

export interface PendingStart {
  readonly request: StartBrainServerRequest;
  progress(progress: BrainServerImportProgress): void;
  answer(result: BrainServerStartResult): void;
}

export interface StartClientStandIn {
  readonly client: ShellWindowHost['brainServers'];
  readonly requests: StartBrainServerRequest[];
  readonly left: string[];
  readonly canceled: string[];
  nextStart(): Promise<PendingStart>;
  answerLocate(brainId: string, result: BrainLocationResult): void;
}

const LEFT = { kind: 'failed', failure: { kind: 'canceled', message: 'left' } } as const;

export function createStartClientStandIn(): StartClientStandIn {
  const requests: StartBrainServerRequest[] = [];
  const left: string[] = [];
  const canceled: string[] = [];
  const pending = new Map<string, PendingStart>();
  const queued: PendingStart[] = [];
  const takers: ((start: PendingStart) => void)[] = [];
  const located = new Map<string, BrainLocationResult>();
  const end = (waiterId: string, into: string[]) => {
    const start = pending.get(waiterId);
    if (start === undefined) return false;
    into.push(waiterId);
    start.answer(LEFT);
    return true;
  };
  return {
    requests,
    left,
    canceled,
    client: {
      start(request, options = {}) {
        requests.push(request);
        return new Promise((resolve) => {
          const start: PendingStart = {
            request,
            progress: (progress) => options.onImportProgress?.(progress),
            answer: (result) => {
              if (pending.get(request.waiterId) === start) pending.delete(request.waiterId);
              resolve(result);
            },
          };
          pending.set(request.waiterId, start);
          const taker = takers.shift();
          if (taker === undefined) queued.push(start);
          else taker(start);
        });
      },
      async leave(waiterId) {
        return end(waiterId, left) ? { kind: 'left' } : { kind: 'not-waiting' };
      },
      async cancel(waiterId) {
        return end(waiterId, canceled) ? { kind: 'canceling' } : { kind: 'not-waiting' };
      },
      async locate(brainId) {
        return located.get(brainId) ?? { kind: 'not-found' };
      },
    },
    nextStart() {
      const start = queued.shift();
      if (start !== undefined) return Promise.resolve(start);
      return new Promise((resolve) => takers.push(resolve));
    },
    answerLocate(brainId, result) {
      located.set(brainId, result);
    },
  };
}

export interface HostStandIn extends ShellWindowHost {
  setStatus(status: BackgroundHostStatus): void;
  answerEndpoint(read: HostEndpointRead): void;
  answerAsks(answer: (kind: string, params: Record<string, unknown>) => Promise<HostAnswer>): void;
  readonly asks: { readonly kind: string; readonly params: Record<string, unknown> }[];
  answerDeletes(answer: (request: BrainDeleteRequest) => Promise<unknown>): void;
  readonly reports: (readonly AppWindowEntry[])[];
  readonly deletes: BrainDeleteRequest[];
  readonly endpointReads: () => number;
}

export function createHostStandIn(
  brainServers: ShellWindowHost['brainServers'],
  initial: BackgroundHostStatus = 'connecting',
): HostStandIn {
  let status = initial;
  let endpoint: HostEndpointRead = { state: 'none-yet' };
  let reads = 0;
  const listeners = new Set<(status: BackgroundHostStatus) => void>();
  const reports: (readonly AppWindowEntry[])[] = [];
  const asks: { readonly kind: string; readonly params: Record<string, unknown> }[] = [];
  let answerAsk = async (_kind: string, _params: Record<string, unknown>): Promise<HostAnswer> => ({
    answered: false,
  });
  const deletes: BrainDeleteRequest[] = [];
  let answerDelete = async (_request: BrainDeleteRequest): Promise<unknown> => {
    throw new Error('this stand-in answers no delete');
  };
  return {
    brainServers,
    reports,
    asks,
    ask(kind, params) {
      asks.push({ kind, params });
      return answerAsk(kind, params);
    },
    answerAsks(answer) {
      answerAsk = answer;
    },
    deletes,
    deleteLocalBrain(request) {
      deletes.push(request);
      return answerDelete(request);
    },
    answerDeletes(answer) {
      answerDelete = answer;
    },
    endpointReads: () => reads,
    status: () => status,
    onStatus(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async localEndpoint() {
      reads += 1;
      return endpoint;
    },
    reportOpenBrains(brains) {
      reports.push(brains);
    },
    setStatus(next) {
      if (next === status) return;
      status = next;
      for (const listener of listeners) listener(next);
    },
    answerEndpoint(read) {
      endpoint = read;
    },
  };
}

export interface SentEvent {
  readonly window: ShellWindowId;
  readonly channel: keyof EventChannels;
  readonly payload: unknown;
}

export interface RegistryStandIn extends ShellWindowRegistry {
  open(id: number, kind?: OkDesktopWindowKind): ShellWindowId;
  focus(id: number): void;
  close(id: number): void;
  eventFrom(id: number): IpcMainInvokeEvent;
  readonly sent: SentEvent[];
}

export function createRegistryStandIn(): RegistryStandIn {
  const windows = new Map<ShellWindowId, RegisteredWindow>();
  const focusListeners = new Set<(window: RegisteredWindow) => void>();
  const closeListeners = new Set<(window: RegisteredWindow) => void>();
  const sent: SentEvent[] = [];
  return {
    sent,
    windowOf: (event) => windows.get(event.sender.id as ShellWindowId),
    windows: () => [...windows.values()],
    send(id, channel, payload) {
      if (!windows.has(id)) return false;
      sent.push({ window: id, channel, payload });
      return true;
    },
    onFocused(listener) {
      focusListeners.add(listener);
      return () => focusListeners.delete(listener);
    },
    onClosed(listener) {
      closeListeners.add(listener);
      return () => closeListeners.delete(listener);
    },
    open(id, kind = 'main') {
      const window = { id: id as ShellWindowId, kind };
      windows.set(window.id, window);
      return window.id;
    },
    focus(id) {
      const window = windows.get(id as ShellWindowId);
      if (window !== undefined) for (const listener of focusListeners) listener(window);
    },
    close(id) {
      const window = windows.get(id as ShellWindowId);
      if (window === undefined) return;
      windows.delete(window.id);
      for (const listener of closeListeners) listener(window);
    },
    eventFrom: (id) => ({ sender: { id } }) as IpcMainInvokeEvent,
  };
}

export interface IpcStandIn extends Pick<IpcMain, 'handle' | 'removeHandler'> {
  invoke(channel: string, event: IpcMainInvokeEvent, ...args: unknown[]): unknown;
  readonly channels: () => string[];
}

export function createIpcStandIn(): IpcStandIn {
  const handlers = new Map<string, (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown>();
  return {
    handle(channel, listener) {
      handlers.set(channel, listener);
    },
    removeHandler(channel) {
      handlers.delete(channel);
    },
    invoke(channel, event, ...args) {
      const handler = handlers.get(channel);
      if (handler === undefined) throw new Error(`nothing handles ${channel}`);
      return handler(event, ...args);
    },
    channels: () => [...handlers.keys()],
  };
}

export interface KeepaliveRecord {
  readonly lockDir: string;
  closed: boolean;
}

type ReadyReply = Extract<BrainServerStartResult, { readonly kind: 'ready' }>;

function readyServer(port: number): ReadyReply['server'] {
  return {
    pid: 4242,
    port,
    url: `http://127.0.0.1:${port}`,
    apiOrigin: `http://127.0.0.1:${port}`,
    collabUrl: `ws://127.0.0.1:${port}/collab`,
    startedAt: '2026-11-16T00:00:00.000Z',
    kind: 'interactive',
    channel: 'cloud',
    capabilities: [],
    runtimeVersion: '1.0.0',
    protocolVersion: 1,
  };
}

export function readyReply(folder: string, port = 4321): ReadyReply {
  return {
    kind: 'ready',
    outcome: 'started',
    lockDir: `${folder}/.openknowledge/local`,
    server: readyServer(port),
    waitedMs: 5,
    storage: 'folder',
    folder,
    projectId: null,
  };
}

export interface InstalledStandIns {
  readonly main: ShellWindowMain;
  readonly starts: StartClientStandIn;
  readonly host: HostStandIn;
  readonly registry: RegistryStandIn;
  readonly ipc: IpcStandIn;
  readonly keepalives: KeepaliveRecord[];
}

export function installWithStandIns(
  overrides: Partial<ShellWindowMainDeps> = {},
  initialStatus: BackgroundHostStatus = 'running',
): InstalledStandIns {
  const starts = createStartClientStandIn();
  const host = createHostStandIn(starts.client, initialStatus);
  const registry = createRegistryStandIn();
  const ipc = createIpcStandIn();
  const keepalives: KeepaliveRecord[] = [];
  const main = installShellWindowMain({
    ipc,
    registry,
    host,
    serverOptions: () => ({ terminalAuthAvailable: false }),
    lookupFolderOwner: async (folder) => ({ kind: 'untied', asked: folder }),
    dialogs: { pickFolder: async () => null, confirmReimport: async () => false },
    signedIn: async () => 'signed-in',
    newBrainFolders: {
      prepareFolder: async (request) => ({
        kind: 'prepared',
        folder: `${request.parent}/${request.name}`,
      }),
      furnishNewBrain: async () => undefined,
    },
    revealFolder: () => true,
    cloudFolders: () => null,
    terminalAvailable: () => true,
    home: () => '/Users/someone',
    startKeepalive: (lockDir) => {
      const record: KeepaliveRecord = { lockDir, closed: false };
      keepalives.push(record);
      return {
        close: () => {
          record.closed = true;
        },
        isConnected: () => true,
      };
    },
    presentations: { showing: () => [], onBrainShown: () => () => undefined },
    forgetBrain: () => undefined,
    movingToCloud: () => false,
    logger: { info: () => undefined, warn: () => undefined },
    ...overrides,
  });
  return { main, starts, host, registry, ipc, keepalives };
}
