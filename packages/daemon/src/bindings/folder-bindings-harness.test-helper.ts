import type {
  CloudAuthState,
  CloudFolderStateEvent,
} from '@inkeep/openknowledge-core/desktop-bridge';
import {
  type ControlConnection,
  ControlError,
  type RelayRequest,
  serveMethodRelay,
} from '@inkeep/openknowledge-core/server';
import { expect, vi } from 'vitest';
import {
  type AssetHandoffRecords,
  type CloudCredential,
  type CloudFolderBinding,
  createAssetHandoffQueue,
  createFolderBindingManager,
  type DisabledCustodyTarget,
  type FolderBindingManagerDeps,
  type FolderBrainDiscovery,
  type FolderHostIncomingMessage,
  type FolderHostOutgoingMessage,
  RELAYED_FOLDER_METHODS,
  RELAYED_FOLDER_QUERIES,
  type ReenabledCustodyTarget,
  type RetiredCloudFolderBinding,
  readFolderRequest,
  type StagingRoot,
  stagingRootFor,
  writeFolderMessage,
} from './index.ts';

export const URL_A = 'https://cloud.example/brains/11111111-1111-4111-8111-111111111111';
export const PRINCIPAL_A = 'principal-a';
export const STAGING_BASE = '/Users/me/Library/Application Support/OpenKnowledge/cloud-staging';

export const SESSION: CloudCredential = {
  mode: 'session',
  cookieName: 'ok_session',
  token: 'tok',
  expiresAt: 0,
};

export class FakeHost {
  readonly received: FolderHostIncomingMessage[] = [];
  killed = false;
  #onMessage: ((message: unknown) => void) | null = null;
  #onExit: ((code: number | null) => void) | null = null;

  postMessage(message: FolderHostIncomingMessage): void {
    this.received.push(message);
  }

  on(event: 'message' | 'exit', cb: (arg: never) => void): void {
    if (event === 'message') this.#onMessage = cb as (message: unknown) => void;
    else this.#onExit = cb as unknown as (code: number | null) => void;
  }

  kill(): boolean {
    this.killed = true;
    this.exit();
    return true;
  }

  send(message: FolderHostOutgoingMessage): void {
    this.#onMessage?.(message);
  }

  exit(code: number | null = 0): void {
    this.#onExit?.(code);
  }

  get lastInit(): Extract<FolderHostIncomingMessage, { type: 'init' }> | undefined {
    return this.received.find((m) => m.type === 'init') as
      | Extract<FolderHostIncomingMessage, { type: 'init' }>
      | undefined;
  }

  get lastCommand(): Extract<FolderHostIncomingMessage, { type: 'command' }> | undefined {
    return [...this.received].reverse().find((m) => m.type === 'command') as
      | Extract<FolderHostIncomingMessage, { type: 'command' }>
      | undefined;
  }
}

export function lastCommand(
  host: FakeHost,
): Extract<FolderHostIncomingMessage, { type: 'command' }> {
  const command = host.lastCommand;
  if (command === undefined) throw new Error('no command reached the host');
  return command;
}

export interface Harness {
  deps: FolderBindingManagerDeps;
  hosts: FakeHost[];
  bindings: CloudFolderBinding[];
  events: CloudFolderStateEvent[];
  warnings: { context: Record<string, unknown>; message: string }[];
  credential: { value: CloudCredential | null };
  principal: { value: string };
  authListeners: ((state: CloudAuthState) => void)[];
  networkUp: () => void;
  advance: (ms: number) => void;
  createdDirs: ReadonlySet<string>;
  recordedRoots: StagingRoot[];
  handoffStore: { value: AssetHandoffRecords };
  undrainedWrites: boolean[];
  windowlessSignIns: string[];
  rejectedCredentials: string[];
  retired: RetiredCloudFolderBinding[];
  disabledCustody: DisabledCustodyTarget[];
  reenabledCustody: ReenabledCustodyTarget[];
  manager: ReturnType<typeof createFolderBindingManager>;
}

export function authState(phase: CloudAuthState['phase']): CloudAuthState {
  return {
    projectUrl: URL_A,
    collaboration: { revision: 1, principalId: 'principal-a', availability: 'available' },
    phase,
    issuer: null,
    issuerTrusted: true,
    authorizeUrl: null,
    accountEmail: null,
    credentialBackend: 'keyring',
    error: null,
  };
}

export function markUndrained(
  bindings: CloudFolderBinding[],
  brainUrl: string,
  folder: string,
  undrained: boolean,
): void {
  const index = bindings.findIndex((b) => b.projectUrl === brainUrl && b.folder === folder);
  const binding = bindings[index];
  if (binding === undefined || (binding.undrained === true) === undrained) return;
  const marked = { ...binding };
  if (undrained) marked.undrained = true;
  else delete marked.undrained;
  bindings[index] = marked;
}

export function makeHarness(overrides: Partial<FolderBindingManagerDeps> = {}): Harness {
  const hosts: FakeHost[] = [];
  const bindings: CloudFolderBinding[] = [];
  const events: CloudFolderStateEvent[] = [];
  const warnings: { context: Record<string, unknown>; message: string }[] = [];
  const credential = { value: SESSION as CloudCredential | null };
  const principal = { value: PRINCIPAL_A };
  const authListeners: ((state: CloudAuthState) => void)[] = [];
  const networkUpListeners = new Set<() => void>();
  const createdDirs = new Set<string>();
  const recordedRoots: StagingRoot[] = [];
  const handoffStore = { value: {} as AssetHandoffRecords };
  const undrainedWrites: boolean[] = [];
  const windowlessSignIns: string[] = [];
  const rejectedCredentials: string[] = [];
  const retired: RetiredCloudFolderBinding[] = [];
  const disabledCustody: DisabledCustodyTarget[] = [];
  const reenabledCustody: ReenabledCustodyTarget[] = [];
  let clock = 1000;

  const deps: FolderBindingManagerDeps = {
    folderCreation: {
      create: (folder) => {
        const existed = createdDirs.has(folder);
        if (overrides.mkdir !== undefined) overrides.mkdir(folder);
        else createdDirs.add(folder);
        return !existed;
      },
      removeEmpty: (folder) => {
        createdDirs.delete(folder);
      },
    },
    promptFolder: async () => '/Users/me/Documents/Notes',
    folderState: () => 'exists-empty',
    discoverBrainRoot: async (): Promise<FolderBrainDiscovery> => 'outside-project',
    realpath: (folder) => folder,
    probeContentFolderPublication: async () => {},
    mkdir: (path) => {
      createdDirs.add(path);
    },
    statKind: () => 'directory',
    custodyState: async (_brainUrl, folder) =>
      createdDirs.has(`/state/${encodeURIComponent(folder)}`) ? 'present' : 'absent',
    confirmSeedFolder: async () => true,
    hasCloudDocuments: async () => true,
    forkHost: () => {
      const host = new FakeHost();
      hosts.push(host);
      return host;
    },
    hostEntry: '/app/out/main/utility/folder-host.js',
    stateDirFor: async (_brainUrl, folder) => `/state/${encodeURIComponent(folder)}`,
    brainIdFor: () => 'ws-1',
    currentCredential: () => credential.value,
    currentPrincipal: () => (credential.value === null ? null : principal.value),
    signInWithoutWindow: async (brainUrl) => {
      windowlessSignIns.push(brainUrl);
      return 'unreachable';
    },
    reportCredentialRejected: (brainUrl) => {
      rejectedCredentials.push(brainUrl);
    },
    onAuthState: (listener) => {
      authListeners.push(listener);
      return () => {};
    },
    onNetworkUp: (listener) => {
      networkUpListeners.add(listener);
      return () => {
        networkUpListeners.delete(listener);
      };
    },
    openPath: async () => '',
    loadBindings: () => bindings,
    persistBinding: (binding) => {
      const kept = bindings.filter(
        (b) =>
          b.folder !== binding.folder &&
          (b.projectUrl !== binding.projectUrl || b.principalId !== binding.principalId),
      );
      bindings.splice(0, bindings.length, ...kept, { ...binding });
    },
    forgetBinding: (brainUrl, folder) => {
      const kept = bindings.filter((b) => b.projectUrl !== brainUrl || b.folder !== folder);
      bindings.splice(0, bindings.length, ...kept);
    },
    persistUndrained: (brainUrl, folder, undrained) => {
      undrainedWrites.push(undrained);
      markUndrained(bindings, brainUrl, folder, undrained);
    },
    defaultFolderParent: () => '/Users/me/Documents',
    stagingRoots: {
      locate: (brainUrl, principalId) => stagingRootFor(STAGING_BASE, brainUrl, principalId),
      record: (root) => {
        if (!recordedRoots.some((kept) => kept.root === root.root)) recordedRoots.push(root);
      },
      recorded: (root) => recordedRoots.some((kept) => kept.root === root.root),
      forget: (root) => {
        const index = recordedRoots.findIndex((kept) => kept.root === root.root);
        if (index >= 0) recordedRoots.splice(index, 1);
      },
      list: () => recordedRoots,
    },
    handoffs: createAssetHandoffQueue({
      load: () => handoffStore.value,
      save: (next) => {
        handoffStore.value = next;
      },
      logger: { warn: () => {} },
    }),
    now: () => {
      clock += 1;
      return clock;
    },
    random: () => 0.5,
    logger: {
      info: () => {},
      warn: (context, message) => warnings.push({ context, message }),
      error: () => {},
    },
    shutdownTimeoutMs: 1,
    retiredBindings: {
      list: () => retired,
      retire: (record) => {
        const kept = retired.filter((entry) => entry.stateDir !== record.stateDir);
        retired.splice(0, retired.length, ...kept, record);
      },
      forget: (brainUrl, stateDir) => {
        const kept = retired.filter(
          (entry) => entry.projectUrl !== brainUrl || entry.stateDir !== stateDir,
        );
        retired.splice(0, retired.length, ...kept);
      },
    },
    disableCustody: async (target) => {
      disabledCustody.push(target);
      return 'held';
    },
    reenableCustody: async (target) => {
      reenabledCustody.push(target);
      return 'reenabled';
    },
    ...overrides,
  };

  const manager = createFolderBindingManager(deps);
  manager.onState((event) => events.push(event));
  return {
    deps,
    hosts,
    bindings,
    events,
    warnings,
    credential,
    principal,
    authListeners,
    networkUp: () => {
      for (const listener of networkUpListeners) listener();
    },
    advance: (ms) => {
      clock += ms;
    },
    createdDirs,
    recordedRoots,
    handoffStore,
    undrainedWrites,
    windowlessSignIns,
    rejectedCredentials,
    retired,
    disabledCustody,
    reenabledCustody,
    manager,
  };
}

export function settle(host: FakeHost): void {
  host.send({ type: 'ready' });
  host.send({ type: 'event', event: { kind: 'server-index', total: 3 } });
}

export type HostRelays = Readonly<Record<string, readonly string[]>>;

export const CURRENT_HOST_RELAYS: HostRelays = {
  folder: RELAYED_FOLDER_METHODS,
  'folder-query': RELAYED_FOLDER_QUERIES,
};

export function requestThroughHost(
  h: Harness,
  relays: HostRelays,
  relayed: unknown[],
): RelayRequest {
  const served = new Map(
    Object.entries(relays).map(([kind, methods]) => [kind, serveMethodRelay(h.manager, methods)]),
  );
  const connection: ControlConnection = {
    id: 1,
    client: 'app',
    topics: new Set(),
    ask: async () => null,
  };
  return async (kind, params) => {
    relayed.push(params.method);
    const serve = served.get(kind);
    if (serve === undefined) throw new ControlError('unsupported', `Unknown request ${kind}.`);
    const answer = await serve(readFolderRequest(JSON.parse(JSON.stringify(params))), connection);
    return writeFolderMessage(JSON.parse(JSON.stringify(answer)));
  };
}

export async function bindAndSettle(h: Harness): Promise<FakeHost> {
  const result = await h.manager.bind(URL_A, 'My Project');
  expect(result).toEqual({ ok: true, folder: '/Users/me/Documents/Notes' });
  const host = h.hosts[0];
  if (host === undefined) throw new Error('no host was forked');
  settle(host);
  return host;
}

export const STAGED_A = stagingRootFor(STAGING_BASE, URL_A, PRINCIPAL_A).folder;

export const URL_SYNCED = 'https://cloud.example/brains/33333333-3333-4333-8333-333333333333';
export const SYNCED_FOLDER = '/Users/me/Documents/Synced';

export type HostCommand = Extract<FolderHostIncomingMessage, { type: 'command' }>;

export function commandsOf(host: FakeHost, kind: HostCommand['command']['kind']): HostCommand[] {
  return host.received.filter(
    (message): message is HostCommand =>
      message.type === 'command' && message.command.kind === kind,
  );
}

export async function startedHost(h: Harness, index: number): Promise<FakeHost> {
  const host = await vi.waitFor(() => {
    const forked = h.hosts[index];
    if (forked === undefined) throw new Error(`host ${index} was not forked yet`);
    return forked;
  });
  settle(host);
  return host;
}

export async function drainCheckSent(host: FakeHost, count: number): Promise<HostCommand> {
  return await vi.waitFor(() => {
    const checks = commandsOf(host, 'drain-check');
    expect(checks).toHaveLength(count);
    return checks[count - 1] as HostCommand;
  });
}

export function answerCommand(host: FakeHost, command: HostCommand, result: unknown): void {
  host.send({ type: 'command-result', id: command.id, ok: true, result });
}
