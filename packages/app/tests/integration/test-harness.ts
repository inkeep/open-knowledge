import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';

export { type beforeSyncPayload, OutgoingMessage } from '@hocuspocus/server';

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer as createNetServer, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';

export { wait };

import { HocuspocusProvider, type HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import type { Document, Hocuspocus, LocalTransactionOrigin } from '@hocuspocus/server';
import {
  type BridgeInvariantViolation,
  BridgeInvariantViolationError,
  type DocumentPath,
  DocumentSchema,
  type InvariantViolation,
  isParseEquivalentBridge,
  MarkdownManager,
  type MetricsAgentPresenceSuccess,
  normalizeBridge,
  prependFrontmatter,
  sharedExtensions,
  stripFrontmatter,
} from '@inkeep/openknowledge-core';

export { type BridgeInvariantViolation, BridgeInvariantViolationError, type InvariantViolation };

import { CONNECTION_TYPE_HEADER } from '@inkeep/openknowledge-core/client-version';
import { createLocalApiClient } from '@inkeep/openknowledge-core/local-api';
import {
  BrainBootstrapSchema,
  SESSION_ID_HEADER,
  SESSION_NAME_HEADER,
} from '@inkeep/openknowledge-core/public-api';
import {
  isInsideLocalHostSandbox,
  LOCAL_HOST_SANDBOX_MARKER,
} from '@inkeep/openknowledge-core/server';
import { ImportCheckError, type LocalBrainRuntime } from '@inkeep/openknowledge-local-brain';
import type { startLocalFolderHost } from '@inkeep/openknowledge-node-sqlite-host/local-folder';
import {
  AcpRegistry,
  type AcpThreadManager,
  getLogger,
  isPairedWriteOrigin,
  lockServesV1BrainFamilies,
  OBSERVER_SYNC_ORIGIN,
  type ObservedBridgeState,
  parseAuthRejectionWire,
  readBridgeAttachment,
  readObservedBridgeState,
  readServerLock,
  seedEphemeralBrainDir,
  validateAgentId,
} from '@inkeep/openknowledge-server';
import { createDeviceSkillsApi } from '@inkeep/openknowledge-server/device-skills-api';
import type {
  SkillImportRecordStore,
  SkillImportRecords,
} from '@inkeep/openknowledge-server/storage-runtime';
import { getSchema } from '@tiptap/core';
import { yXmlFragmentToProseMirrorRootNode } from '@tiptap/y-tiptap';
import * as Y from 'yjs';
import { testAuthorityRegistryPath } from '../../../../test-support/server-authority-registry.test-helper.ts';
import { SHUTDOWN_TIMEOUT_MS } from '../../../node-sqlite-host/src/shutdown.ts';
import {
  fileActionsByPath,
  type SentFileAction,
} from '../../../server/src/file-actions-by-path.test-helper.ts';
import { SINGLE_FILE_PREVIEW_REFUSAL } from '../../../server/src/public-api/local-call-semantics';
import {
  ORIGIN_TEXT_TO_TREE,
  ORIGIN_TREE_TO_TEXT,
  setupObservers,
} from '../../src/editor/observers';
import { storedSkillsList } from '../../src/lib/brain-skill-answers';
import { BrainListingError, readBrainListing } from '../brain-listing.test-helper.ts';
import { readBrainServer } from '../brain-server.test-helper.ts';
import {
  removeAllDuringTeardown,
  removeAllStrictDuringTeardown,
  runTeardownPhases,
} from '../stress/_helpers/teardown-fs.ts';
import { writeDocumentAt } from '../write-document.test-helper.ts';
import { ControllableWebSocket } from './network-control';

export const mdManager = new MarkdownManager({ extensions: sharedExtensions });
export const schema = getSchema(sharedExtensions);

export const HARNESS_BOOT_TIMEOUT_MS = 30_000;

export const CLIENT_FORCED_CLOSE_REASON = 'forced';

export interface StoredWrite {
  readonly session: string;
  readonly principal_id: string | null;
}

export interface TestServer {
  port: number;
  singleFileDoc?: string;
  baseUrl: string;
  wsUrl: string;
  contentDir: string;
  configHomeDir: string;
  hocuspocus: Hocuspocus;
  contentFilter: LocalFolderHost['localBrain']['project']['filter'];
  sessionManager: LocalFolderHost['runtime']['application']['sessionManager'];
  cc1Broadcaster: LocalFolderHost['runtime']['cc1Broadcaster'];
  onImportAgain: LocalFolderHost['onImportAgain'];
  settleLocalFiles(): Promise<void>;
  readMirroredHead(path: DocumentPath): Promise<string | undefined>;
  readLineage(path: DocumentPath): { docId: string | undefined; epoch: string } | undefined;
  readStoredHead(path: DocumentPath): Promise<string | undefined>;
  readStoredWrites(path: DocumentPath): Promise<readonly StoredWrite[]>;
  readSkillImports(): Promise<SkillImportRecords>;
  changeSkillImports(update: (records: SkillImportRecords) => SkillImportRecords): Promise<void>;
  onRegistryChange(listener: () => void): () => void;
  holdAgentWrites(hold: (documentName: string) => Promise<void>): void;
  createAgentThreads(localDir: string): AcpThreadManager;
  writeBeforeTargetedRefresh(write: () => void): void;
  close(): Promise<void>;
  cleanup: () => Promise<void>;
}

const singleFileDocsByPort = new Map<number, { owner: object; path: string }>();
const keptSandboxes = new Map<string, string>();
const liveSandboxes = new Map<string, string>();

function skillImportsOf(host: LocalFolderHost): SkillImportRecordStore {
  const records = host.localBrain.storage.skillImports;
  if (records === undefined) throw new Error('The store-backed rig keeps no skill import records');
  return records;
}

function portOf(base: BrainApiBase | TestServer): number | undefined {
  if (typeof base === 'number') return base;
  if (typeof base === 'object') return base.port;
  const port = Number(new URL(base).port);
  return Number.isInteger(port) && port > 0 ? port : undefined;
}

function originOf(base: BrainApiBase | TestServer): string {
  if (typeof base === 'number') return `http://127.0.0.1:${base}`;
  if (typeof base === 'object') return base.baseUrl;
  return new URL(base).origin;
}

export const cliFetch: typeof globalThis.fetch = (input, init) => {
  const headers = new Headers(
    init?.headers ?? (input instanceof Request ? input.headers : undefined),
  );
  if (!headers.has(CONNECTION_TYPE_HEADER)) headers.set(CONNECTION_TYPE_HEADER, 'cli');
  return globalThis.fetch(input, { ...init, headers });
};

const fetch = cliFetch;

function isSingleFileSessionDocument(base: BrainApiBase | TestServer, path: string): boolean {
  const port = portOf(base);
  const served = port === undefined ? undefined : singleFileDocsByPort.get(port);
  return (
    served !== undefined &&
    (typeof base !== 'object' || served.owner === base) &&
    path === served.path
  );
}

function registered(server: TestServer): TestServer {
  if (server.singleFileDoc === undefined) return server;
  singleFileDocsByPort.set(server.port, {
    owner: server,
    path: server.singleFileDoc,
  });
  const { cleanup } = server;
  server.cleanup = async () => {
    try {
      await cleanup();
    } finally {
      if (singleFileDocsByPort.get(server.port)?.owner === server)
        singleFileDocsByPort.delete(server.port);
    }
  };
  return server;
}

export interface CreateTestServerOptions {
  authorityRegistryPath?: string;
  debounce?: number;
  maxDebounce?: number;
  contentDir?: string;
  keepContentDir?: boolean;
  keepaliveGraceMs?: number;
  diagnosticsRecord?: NonNullable<Parameters<typeof startLocalFolderHost>[0]['diagnosticsRecord']>;
  configHomedirOverride?: string;
  ephemeral?: boolean;
  projectDir?: string;
  singleDocRelPath?: string;
  seedBrainConfigYml?: string;
  agentSessionOptions?: StoreBackedHostOptions['agentSessionOptions'];
  seedSkillHostRoot?: boolean;
  holdPublication?: StoreBackedHostOptions['holdPublication'];
  holdIntake?: StoreBackedHostOptions['holdIntake'];
  verifyNameClashes?: StoreBackedHostOptions['verifyNameClashes'];
  bridgeGuards?: StoreBackedHostOptions['bridgeGuards'];
  keepFailedFirstOpen?: boolean;
}

function holdsContentDir(projectDir: string, contentDir: string | undefined): boolean {
  if (contentDir === undefined) return false;
  try {
    const held = relative(realpathSync(projectDir), contentDir);
    return !(held === '..' || held.startsWith(`..${sep}`) || isAbsolute(held));
  } catch {
    return false;
  }
}

export async function createTestServer(options: CreateTestServerOptions = {}): Promise<TestServer> {
  const { server } = await bootStoreBackedHost(options, 0, 'createTestServer', performance.now());
  if (options.ephemeral === true && options.singleDocRelPath !== undefined)
    server.singleFileDoc = options.singleDocRelPath;
  return registered(server);
}

type LocalFolderHost = Awaited<ReturnType<typeof startLocalFolderHost>>;

interface StoreBackedBoot {
  server: TestServer;
  host: LocalFolderHost;
  keepSandbox(): Promise<void>;
}

export interface StoreBackedSandbox {
  readonly contentDir: string;
  readonly configHomeDir: string;
  readonly hostOptions: StoreBackedHostOptions;
  seedDefaultDocument(
    port: number,
    startup?: { readonly deadlineAt: number; readonly signal: AbortSignal },
  ): Promise<void>;
  abandon(): void;
  keep(): void;
  remove(): Promise<void>;
}

type StoreBackedRig = 'createTestServer' | 'createInspectableServer' | 'createRestartableServer';

export type StoreBackedHostOptions = Pick<
  Parameters<typeof startLocalFolderHost>[0],
  | 'diagnosticsRecord'
  | 'contentDir'
  | 'stateRoot'
  | 'authorityRegistryPath'
  | 'skillsHome'
  | 'agentThreads'
  | 'port'
  | 'enableTestRoutes'
  | 'keepaliveGraceMs'
  | 'collaborationTiming'
  | 'agentSessionOptions'
  | 'brainDir'
  | 'ephemeral'
  | 'singleDocRelPath'
  | 'holdPublication'
  | 'holdIntake'
  | 'verifyNameClashes'
  | 'bridgeGuards'
>;

export function prepareStoreBackedSandbox(
  options: CreateTestServerOptions,
  port: number,
  rig: StoreBackedRig,
  bootStartedAt = performance.now(),
): StoreBackedSandbox {
  const inProcessSeedDeadline = bootStartedAt + HARNESS_BOOT_TIMEOUT_MS - SHUTDOWN_TIMEOUT_MS;
  const providedContentDir =
    options.contentDir === undefined ? undefined : realpathSync(options.contentDir);
  if (options.projectDir !== undefined && !holdsContentDir(options.projectDir, providedContentDir))
    throw new Error(
      `${rig} with projectDir: the store-backed host serves a content dir inside its project dir, so projectDir must be the content dir or a folder that holds it, or be left out`,
    );
  const heldBrainDir =
    options.projectDir === undefined || providedContentDir === undefined
      ? undefined
      : realpathSync(options.projectDir);
  const brainDir = heldBrainDir === providedContentDir ? undefined : heldBrainDir;
  if (options.ephemeral === true && brainDir !== undefined)
    throw new Error(
      `${rig} with projectDir: a single-file session on the store-backed host keeps its project state in a session folder the harness creates, so projectDir must be left out`,
    );
  const ownedContentDir = providedContentDir === undefined;
  const keptRoot =
    providedContentDir === undefined ? undefined : keptSandboxes.get(providedContentDir);
  if (providedContentDir !== undefined) keptSandboxes.delete(providedContentDir);
  const borrowedRoot =
    providedContentDir === undefined || keptRoot !== undefined
      ? undefined
      : liveSandboxes.get(providedContentDir);
  const sandboxDir = brainDir ?? providedContentDir;
  const markedDir =
    sandboxDir !== undefined &&
    keptRoot === undefined &&
    borrowedRoot === undefined &&
    !isInsideLocalHostSandbox(join(dirname(sandboxDir), 'state'), sandboxDir)
      ? sandboxDir
      : undefined;
  const singleFile = options.ephemeral === true;
  if (singleFile && (providedContentDir === undefined || markedDir !== undefined))
    throw new Error(
      `${rig} opens a single file on the store-backed host only from a contentDir that already sits inside a test sandbox, because the harness must not mark or seed the folder a single-file session leaves untouched; create the folder under a directory carrying ${LOCAL_HOST_SANDBOX_MARKER}`,
    );
  const plantedMarker =
    markedDir === undefined ? undefined : join(markedDir, LOCAL_HOST_SANDBOX_MARKER);
  if (markedDir !== undefined) {
    writeFileSync(join(markedDir, LOCAL_HOST_SANDBOX_MARKER), '');
    mkdirSync(join(markedDir, '.openknowledge'), { recursive: true });
  }
  const root =
    keptRoot ??
    borrowedRoot ??
    (providedContentDir === undefined
      ? realpathSync(mkdtempSync(join(tmpdir(), 'ok-test-host-')))
      : markedDir !== undefined
        ? realpathSync(mkdtempSync(join(markedDir, '.openknowledge', 'test-host-')))
        : realpathSync(mkdtempSync(join(dirname(providedContentDir), '.ok-test-host-'))));
  if (ownedContentDir) writeFileSync(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  const stateRoot = join(root, 'state');
  const ownedHomeDir = options.configHomedirOverride === undefined;
  const homeDir = options.configHomedirOverride ?? join(root, 'home');
  const contentDir = providedContentDir ?? join(root, 'content');
  const seedPath = join(contentDir, 'test-doc.md');
  const importSeed = ownedContentDir && options.holdPublication !== undefined;
  const sessionDir = join(root, 'ok-ephemeral-session');
  const abandon = (): void => {
    if (borrowedRoot !== undefined) return;
    if (liveSandboxes.get(contentDir) === root) liveSandboxes.delete(contentDir);
    if (keptRoot !== undefined) {
      if (providedContentDir !== undefined) keptSandboxes.set(providedContentDir, keptRoot);
      return;
    }
    try {
      removeAllStrictDuringTeardown(root, ...(plantedMarker ? [plantedMarker] : []));
    } catch (cleanupError) {
      console.warn(`[${rig}] the failed boot left ${root} behind: ${String(cleanupError)}`);
    }
  };
  try {
    if (ownedHomeDir && (options.seedSkillHostRoot ?? true))
      mkdirSync(join(homeDir, '.claude', 'skills'), { recursive: true });
    const configDir = join(brainDir ?? contentDir, '.openknowledge');
    if (singleFile) seedEphemeralBrainDir(sessionDir, contentDir);
    else mkdirSync(configDir, { recursive: true });
    const configPath = join(configDir, 'config.yml');
    if (!singleFile && (ownedContentDir || !existsSync(configPath)))
      writeFileSync(configPath, options.seedBrainConfigYml ?? '', 'utf-8');
    if (importSeed) writeFileSync(seedPath, '', 'utf8');
    if (ownedContentDir && (options.seedSkillHostRoot ?? true))
      mkdirSync(join(contentDir, '.claude', 'skills'), { recursive: true });
    if (!isInsideLocalHostSandbox(stateRoot, contentDir))
      throw new Error(
        `The state root ${stateRoot} and the contentDir ${contentDir} do not share a test sandbox. A contentDir passed to ${rig} must sit inside a test sandbox on the store-backed run.`,
      );
  } catch (error) {
    abandon();
    throw error;
  }
  if (borrowedRoot === undefined) liveSandboxes.set(contentDir, root);
  const release = (): boolean => {
    if (borrowedRoot !== undefined) return false;
    if (liveSandboxes.get(contentDir) === root) liveSandboxes.delete(contentDir);
    return true;
  };
  return {
    contentDir,
    configHomeDir: homeDir,
    hostOptions: {
      diagnosticsRecord: options.diagnosticsRecord ?? DEFAULT_DIAGNOSTICS_RECORD,
      contentDir,
      ...(singleFile
        ? {
            brainDir: sessionDir,
            ephemeral: true,
            ...(options.singleDocRelPath === undefined
              ? {}
              : { singleDocRelPath: options.singleDocRelPath }),
          }
        : {
            stateRoot,
            agentThreads: { globalDir: join(homeDir, '.openknowledge') },
            ...(brainDir === undefined ? {} : { brainDir }),
          }),
      authorityRegistryPath: options.authorityRegistryPath ?? testAuthorityRegistryPath,
      skillsHome: homeDir,
      port,
      enableTestRoutes: true,
      ...(options.holdPublication === undefined
        ? {}
        : { holdPublication: options.holdPublication }),
      ...(options.holdIntake === undefined ? {} : { holdIntake: options.holdIntake }),
      ...(options.bridgeGuards === undefined ? {} : { bridgeGuards: options.bridgeGuards }),
      verifyNameClashes: options.verifyNameClashes ?? true,
      ...(options.keepaliveGraceMs === undefined
        ? {}
        : { keepaliveGraceMs: options.keepaliveGraceMs }),
      ...(options.agentSessionOptions === undefined
        ? {}
        : { agentSessionOptions: options.agentSessionOptions }),
      ...(options.debounce === undefined && options.maxDebounce === undefined
        ? {}
        : {
            collaborationTiming: {
              ...(options.debounce === undefined ? {} : { debounce: options.debounce }),
              ...(options.maxDebounce === undefined ? {} : { maxDebounce: options.maxDebounce }),
            },
          }),
    },
    async seedDefaultDocument(port, startup) {
      if (!ownedContentDir || importSeed) return;
      const seedStartedAt = performance.now();
      const signal = startup?.signal;
      const deadlineAt = startup?.deadlineAt ?? inProcessSeedDeadline;
      let waitingFor = 'the default harness page create response';
      const timeout = (cause?: unknown): Error => {
        const openingMs = Math.round(seedStartedAt - bootStartedAt);
        const seedingMs = Math.round(performance.now() - seedStartedAt);
        return new Error(
          `Timed out waiting for ${waitingFor}\nOpening took ${openingMs} ms. Seeding waited ${seedingMs} ms.`,
          { cause },
        );
      };
      const remainingMs = Math.ceil(deadlineAt - seedStartedAt);
      signal?.throwIfAborted();
      if (remainingMs <= 0) throw timeout();
      const deadlineSignal = AbortSignal.timeout(remainingMs);
      const seedSignal = signal ? AbortSignal.any([signal, deadlineSignal]) : deadlineSignal;
      try {
        const response = await createPageRequest(
          port,
          { path: 'test-doc.md' },
          { headers: { connection: 'close' }, signal: seedSignal },
        );
        if (!response.ok)
          throw new Error(
            `Seeding test-doc.md failed: ${response.status} ${await response.text()}`,
          );
        waitingFor = 'the default harness page to reach disk';
        for (;;) {
          seedSignal.throwIfAborted();
          if (statSync(seedPath, { throwIfNoEntry: false })?.isFile()) return;
          await wait(50, undefined, { signal: seedSignal });
        }
      } catch (error) {
        signal?.throwIfAborted();
        if (deadlineSignal.aborted) throw timeout(error);
        throw error;
      }
    },
    abandon,
    keep: () => {
      if (release()) keptSandboxes.set(contentDir, root);
    },
    remove: async () => {
      if (!release()) return;
      if (keptSandboxes.get(contentDir) === root) keptSandboxes.delete(contentDir);
      await runTeardownPhases(() =>
        removeAllDuringTeardown(root, ...(ownedContentDir ? [] : [contentDir])),
      );
    },
  };
}

export function assertServesV1BrainFamilies(lockDir: string, url: string): void {
  const lock = readServerLock(lockDir);
  if (lock === null || !lockServesV1BrainFamilies(lock))
    throw new Error(
      `The server under test at ${url} did not write the v1-brain-families lock token, so it is not the store-backed host`,
    );
}

async function bootStoreBackedHost(
  options: CreateTestServerOptions,
  port: number,
  rig: StoreBackedRig,
  bootStartedAt: number,
): Promise<StoreBackedBoot> {
  const sandbox = prepareStoreBackedSandbox(options, port, rig, bootStartedAt);
  const { contentDir } = sandbox;
  let host: LocalFolderHost;
  let localFolder: typeof import('@inkeep/openknowledge-node-sqlite-host/local-folder');
  try {
    localFolder = await import('@inkeep/openknowledge-node-sqlite-host/local-folder');
    host = await localFolder.startLocalFolderHost(sandbox.hostOptions);
  } catch (error) {
    sandbox.abandon();
    throw error;
  }
  try {
    assertServesV1BrainFamilies(host.lockDir, host.url);
    await Promise.resolve(host.opening).then(
      () => sandbox.seedDefaultDocument(host.port),
      (error: unknown) => {
        if (options.keepFailedFirstOpen === true && error instanceof ImportCheckError) return;
        throw error;
      },
    );
    process.stdout.write('__ok-integration-folder-host-v1__\n');
  } catch (error) {
    try {
      await host.close();
    } catch (closeError) {
      console.warn(
        `[${rig}] the host at ${host.url} did not close after a failed boot: ${String(closeError)}`,
      );
    }
    sandbox.abandon();
    throw error;
  }
  const server: TestServer = {
    port: host.port,
    baseUrl: host.url,
    wsUrl: host.url.replace('http:', 'ws:'),
    contentDir,
    configHomeDir: sandbox.configHomeDir,
    get hocuspocus() {
      return host.runtime.hocuspocus;
    },
    get contentFilter() {
      return host.localBrain.project.filter;
    },
    get sessionManager() {
      return host.runtime.application.sessionManager;
    },
    get cc1Broadcaster() {
      return host.runtime.cc1Broadcaster;
    },
    onImportAgain: host.onImportAgain,
    close: () => host.close(),
    settleLocalFiles: async () => {
      const drain = host.localBrain.storage.collaborationPersistence.drain;
      if (drain === undefined) throw new Error('The store-backed rig has no persistence drain');
      await drain(HARNESS_BOOT_TIMEOUT_MS, { stop: false });
      await host.localBrain.files.reconcile();
    },
    readStoredHead: async (path) => {
      const head = await host.localBrain.storage.collaborationPersistence.readStoredHead(path);
      return head.ok ? head.content : undefined;
    },
    readStoredWrites: async (path) => {
      const docId = host.localBrain.storage.docRegistry.idForPath(path);
      if (docId === undefined) return [];
      const { rows } = await host.localBrain.project.db.query<StoredWrite>(
        'SELECT session, principal_id FROM doc_updates WHERE doc_id = $1 ORDER BY seq DESC',
        [docId],
      );
      return rows;
    },
    readSkillImports: async () => skillImportsOf(host).read(),
    changeSkillImports: (update) => skillImportsOf(host).change(update),
    readLineage: (path) => {
      const registry = host.localBrain.storage.docRegistry;
      const epoch = registry.currentEpochForPath?.(path);
      return epoch === undefined ? undefined : { docId: registry.idForPath(path), epoch };
    },
    onRegistryChange: (listener) => {
      const subscribe = host.localBrain.storage.docRegistry.onChange;
      if (subscribe === undefined)
        throw new Error('The store-backed rig has no registry change event');
      return subscribe.call(host.localBrain.storage.docRegistry, listener);
    },
    readMirroredHead: async (path) => {
      const read = host.localBrain.storage.collaborationPersistence.readMirroredHead;
      if (read === undefined) throw new Error('The store-backed rig has no mirrored head reader');
      const head = await read(path);
      return head.ok ? head.content : undefined;
    },
    createAgentThreads: (localDir) =>
      localFolder.createFolderAgentThreads(
        {
          lockDir: localDir,
          localPrincipal: host.localPrincipal,
          runtime: host.runtime,
          localBrain: host.localBrain,
        },
        () => ({ url: host.url, port: host.port }),
        {
          globalDir: join(sandbox.configHomeDir, '.openknowledge'),
          testAgentsFile: join(localDir, 'acp-agents.json'),
          registry: offlineAcpRegistry(localDir),
        },
      ),
    holdAgentWrites: (hold) => {
      const persistence = host.localBrain.storage.collaborationPersistence;
      const capture = persistence.captureAgentWrite;
      if (capture === undefined) throw new Error('The store-backed rig has no agent write capture');
      const replay = persistence.replayStoredState;
      if (replay === undefined) throw new Error('The store-backed rig has no stored state replay');
      Object.defineProperty(persistence, 'captureAgentWrite', {
        configurable: true,
        enumerable: true,
        value: async (write: Parameters<typeof capture>[0]) => {
          await hold(write.documentName);
          return capture(write);
        },
      });
      Object.defineProperty(persistence, 'replayStoredState', {
        configurable: true,
        enumerable: true,
        value: async (...args: Parameters<typeof replay>) => {
          await hold(args[0]);
          return replay.apply(persistence, args);
        },
      });
    },
    writeBeforeTargetedRefresh: (write) => {
      const files = host.localBrain.files;
      const recheck = files.recheckDocuments;
      Object.defineProperty(files, 'recheckDocuments', {
        configurable: true,
        enumerable: true,
        value: (paths: readonly DocumentPath[]) => {
          Reflect.deleteProperty(files, 'recheckDocuments');
          const written = files.reconcile().then(write);
          return Promise.all([written, recheck.call(files, paths)]).then(([, result]) => result);
        },
      });
    },
    cleanup: async () => {
      let closeError: unknown;
      try {
        await host.close();
      } catch (error) {
        closeError = error;
      }
      if (options.keepContentDir) {
        sandbox.keep();
      } else {
        try {
          await sandbox.remove();
        } catch (removalError) {
          if (closeError === undefined) throw removalError;
          console.warn(
            `[${rig}] the failed close left ${contentDir} behind: ${String(removalError)}`,
          );
        }
      }
      if (closeError !== undefined) throw closeError;
    },
  };
  return {
    server,
    host,
    keepSandbox: async () => {
      try {
        await host.close();
      } finally {
        sandbox.keep();
      }
    },
  };
}

function offlineAcpRegistry(localDir: string): AcpRegistry {
  return new AcpRegistry({
    localDir,
    log: getLogger('test-harness-acp-registry'),
    fetchImpl: () => Promise.reject(new Error('The test harness serves no agent registry.')),
  });
}

export interface TestClient {
  doc: Y.Doc;
  ytext: Y.Text;
  fragment: Y.XmlFragment;
  provider: HocuspocusProvider;
  cleanup: () => Promise<void>;
  documentPath: string;
  pauseSync: () => void;
  resumeSync: () => void;
  setDropOutbound: (drop: boolean) => void;
}

export interface CreateTestClientOptions {
  skipInvariantWatcher?: boolean;
  syncControl?: boolean;
  token?: string;
  resetOnCleanup?: boolean;
  createOnStoreBacked?: boolean;
}

export async function createTestClient(
  port: number,
  documentPath?: string,
  options?: CreateTestClientOptions,
): Promise<TestClient> {
  const path = documentPath ?? `test-${crypto.randomUUID()}.md`;
  if (options?.createOnStoreBacked !== false) await createDocument(port, path);

  const doc = new Y.Doc();
  const ytext = doc.getText('source');
  const fragment = doc.getXmlFragment('default');

  let controllableWs: ControllableWebSocket | undefined;
  const providerOpts: Record<string, unknown> = {
    url: `ws://127.0.0.1:${port}/collab`,
    name: path,
    document: doc,
    connect: true,
    token: options?.token ?? JSON.stringify({ clientConnectionType: 'browser' }),
  };
  if (options?.syncControl) {
    providerOpts.WebSocketPolyfill = class extends ControllableWebSocket {
      constructor(url: string | URL, protocols?: string | string[]) {
        super(url, protocols);
        controllableWs = this;
      }
    };
  }

  const provider = new HocuspocusProvider(
    providerOpts as ConstructorParameters<typeof HocuspocusProvider>[0],
  );

  await waitForSync(provider);

  const observerCleanup = setupObservers({
    doc,
    xmlFragment: fragment,
    ytext,
    mdManager,
    schema,
  });

  const watcherDetach = options?.skipInvariantWatcher
    ? undefined
    : attachBridgeInvariantWatcher(doc);

  return {
    doc,
    ytext,
    fragment,
    provider,
    documentPath: path,
    pauseSync: () => {
      if (!controllableWs) throw new Error('pauseSync requires syncControl: true');
      controllableWs.pauseInbound();
    },
    resumeSync: () => {
      if (!controllableWs) throw new Error('resumeSync requires syncControl: true');
      controllableWs.resumeInbound();
    },
    setDropOutbound: (drop: boolean) => {
      if (!controllableWs) throw new Error('setDropOutbound requires syncControl: true');
      controllableWs.setDropOutbound(drop);
    },
    cleanup: async () => {
      watcherDetach?.();
      observerCleanup();
      if (options?.resetOnCleanup !== false) {
        try {
          await testReset(port, path);
        } catch (error) {
          console.warn(`[createTestClient] cleanup could not reset ${path}: ${String(error)}`);
        }
      }
      provider.destroy();
      doc.destroy();
    },
  };
}

export function waitForSync(provider: HocuspocusProvider, timeoutMs = 10_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Provider sync timeout')), timeoutMs);
    provider.on('synced', () => {
      clearTimeout(timer);
      resolve();
    });
    if (provider.isSynced) {
      clearTimeout(timer);
      resolve();
    }
  });
}

export async function resetFakeIndexedDB(): Promise<void> {
  if (typeof indexedDB === 'undefined') return;
  const dbs = await indexedDB.databases();
  await Promise.all(
    dbs.map((info) => {
      if (info.name === undefined) return Promise.resolve();
      return new Promise<void>((resolve) => {
        const req = indexedDB.deleteDatabase(info.name as string);
        req.onsuccess = () => resolve();
        req.onerror = () => resolve();
        req.onblocked = () => resolve();
      });
    }),
  );
}

export async function assertIDBEmpty(
  documentPath: string,
  serverInstanceId: string,
  branch: string = 'main',
): Promise<void> {
  if (typeof indexedDB === 'undefined') return;
  const dbName = `ok@local/${TEST_LOCAL_BRAIN_ID}:ydoc-v1:${[branch, serverInstanceId, documentPath].map(encodeURIComponent).join(':')}`;
  const dbs = await indexedDB.databases();
  const info = dbs.find((d) => d.name === dbName);
  if (info === undefined) return;

  const count = await new Promise<number>((resolve, reject) => {
    const req = indexedDB.open(dbName);
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('updates')) {
        db.close();
        resolve(0);
        return;
      }
      try {
        const tx = db.transaction('updates', 'readonly');
        const store = tx.objectStore('updates');
        const countReq = store.count();
        countReq.onsuccess = () => {
          db.close();
          resolve(countReq.result);
        };
        countReq.onerror = () => {
          db.close();
          reject(countReq.error);
        };
      } catch (err) {
        db.close();
        if ((err as Error)?.name === 'NotFoundError') {
          resolve(0);
          return;
        }
        reject(err);
      }
    };
  });

  if (count !== 0) {
    throw new Error(`assertIDBEmpty: expected ${dbName} to have 0 updates, found ${count}`);
  }
}

export async function assertIDBRetained(
  documentPath: string,
  serverInstanceId: string,
  branch: string = 'main',
  minUpdates: number = 1,
): Promise<void> {
  if (typeof indexedDB === 'undefined') return;
  const dbName = `ok@local/${TEST_LOCAL_BRAIN_ID}:ydoc-v1:${[branch, serverInstanceId, documentPath].map(encodeURIComponent).join(':')}`;
  const dbs = await indexedDB.databases();
  if (!dbs.some((d) => d.name === dbName)) {
    throw new Error(`assertIDBRetained: expected ${dbName} to exist, but it was absent`);
  }

  const count = await new Promise<number>((resolve, reject) => {
    const req = indexedDB.open(dbName);
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('updates')) {
        db.close();
        resolve(0);
        return;
      }
      const tx = db.transaction('updates', 'readonly');
      const countReq = tx.objectStore('updates').count();
      countReq.onsuccess = () => {
        db.close();
        resolve(countReq.result);
      };
      countReq.onerror = () => {
        db.close();
        reject(countReq.error);
      };
    };
  });

  if (count < minUpdates) {
    throw new Error(
      `assertIDBRetained: expected ${dbName} to have >= ${minUpdates} updates, found ${count}`,
    );
  }
}

/** Precedent #bridge-invariants-enforced(settlement-based-propagation): settlement-based, NOT wall-clock. */
export async function awaitDocQuiescence(
  doc: Y.Doc,
  opts?: { timeoutMs?: number; idleTicks?: number },
): Promise<void> {
  const timeoutMs = opts?.timeoutMs ?? 2000;
  const idleTicks = Math.max(2, opts?.idleTicks ?? 2);

  let dirty = false;
  const markDirty = (): void => {
    dirty = true;
  };
  doc.on('afterAllTransactions', markDirty);
  try {
    const start = Date.now();
    let consecutiveIdle = 0;
    while (Date.now() - start < timeoutMs) {
      if (dirty) {
        dirty = false;
        consecutiveIdle = 0;
      } else {
        consecutiveIdle++;
        if (consecutiveIdle >= idleTicks) return;
      }
      await wait(0);
    }
    throw new Error(`awaitDocQuiescence: doc did not settle within ${timeoutMs} ms`);
  } finally {
    doc.off('afterAllTransactions', markDirty);
  }
}

export function serializeFragment(fragment: Y.XmlFragment): string {
  return mdManager.serialize(yXmlFragmentToProseMirrorRootNode(fragment, schema).toJSON());
}

export function bridgeFragmentMarkdown(ytextStr: string, fragment: Y.XmlFragment): string {
  return prependFrontmatter(stripFrontmatter(ytextStr).frontmatter, serializeFragment(fragment));
}

function canonicalizeBodyForHarness(body: string): string {
  return mdManager.serialize(mdManager.parseWithFallback(body));
}

function readRespelledMarkupForHarness(body: string) {
  return mdManager.readRespelledMarkup(body);
}

export function stripTrailingWhitespace(s: string): string {
  return s
    .split('\n')
    .map((l) => l.trimEnd())
    .join('\n')
    .replace(/\n+$/, '');
}

/**
 * Assert bridge invariant: normalized Y.Text === serialized XmlFragment, with the parse-equivalence
 * fallback for byte forms beyond every normalizeBridge class whose parse matches the fragment
 * (CommonMark lazy continuations et al. — fragment ≡ parse(ytext) holds, precedent #ytext-is-truth).
 */
export function assertBridgeInvariant(ytext: Y.Text, fragment: Y.XmlFragment): void {
  const ytextStr = ytext.toString();
  const fragMd = bridgeFragmentMarkdown(ytextStr, fragment);
  const textNorm = normalizeBridge(ytextStr);
  const fragNorm = normalizeBridge(fragMd);
  if (
    textNorm !== fragNorm &&
    !isParseEquivalentBridge(
      ytextStr,
      fragMd,
      canonicalizeBodyForHarness,
      readRespelledMarkupForHarness,
    )
  ) {
    throw new Error(
      `Bridge invariant violated.\n` +
        `  Y.Text (${textNorm.length} chars): ${textNorm.slice(0, 200)}...\n` +
        `  Fragment (${fragNorm.length} chars): ${fragNorm.slice(0, 200)}...`,
    );
  }
}

export type FinalStateOutcome =
  | { outcome: 'converged-late' }
  | { outcome: 'stalled'; detail: string };

export function classifyFinalState(
  clients: ReadonlyArray<Pick<TestClient, 'ytext' | 'fragment'>>,
): FinalStateOutcome {
  const finalYtexts = clients.map((c) => c.ytext.toString());
  const finalFragMds = clients.map((c) => serializeFragment(c.fragment));
  const peersIdentical =
    finalYtexts.every((t) => t === finalYtexts[0]) &&
    finalFragMds.every((m) => m === finalFragMds[0]);
  if (!peersIdentical) {
    return { outcome: 'stalled', detail: 'peers diverged at budget exhaustion' };
  }
  for (const c of clients) {
    try {
      assertBridgeInvariant(c.ytext, c.fragment);
    } catch (err) {
      return {
        outcome: 'stalled',
        detail: `bridge invariant beyond tolerance at budget exhaustion: ${err instanceof Error ? err.message.slice(0, 200) : String(err)}`,
      };
    }
  }
  return { outcome: 'converged-late' };
}

export function readTestDoc(contentDir: string, documentPath = 'test-doc.md'): string {
  try {
    return readFileSync(join(contentDir, documentPath), 'utf-8');
  } catch (err) {
    if (err instanceof Error && 'code' in err && (err as NodeJS.ErrnoException).code === 'ENOENT') {
      return '';
    }
    throw err;
  }
}

export type SeedRequestBody = object;

export interface SeedRequestInit {
  readonly headers?: Record<string, string>;
  readonly signal?: AbortSignal;
}

function postJson(url: string, body: unknown, init: SeedRequestInit = {}): Promise<Response> {
  return fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...init.headers },
    body: JSON.stringify(body),
    ...(init.signal === undefined ? {} : { signal: init.signal }),
  });
}

const HOST_EDIT_FIELDS = new Set([
  'documentPath',
  'markdown',
  'position',
  'idempotencyKey',
  'agentId',
  'agentName',
]);

export function agentWriteMdRequest(
  base: BrainApiBase | TestServer,
  body: SeedRequestBody,
  init: SeedRequestInit = {},
): Promise<Response> {
  const fields: Readonly<Record<string, unknown>> = Object.fromEntries(
    Object.entries(body).filter(([, value]) => value !== undefined),
  );
  const untranslatable = Object.keys(fields).filter((key) => !HOST_EDIT_FIELDS.has(key));
  if (untranslatable.length > 0)
    throw new Error(
      `agentWriteMdRequest cannot send ${untranslatable.join(', ')}, because the store-backed host's documents write route takes no such field`,
    );
  const agentName = typeof fields.agentName === 'string' ? fields.agentName : undefined;
  const agentId = typeof fields.agentId === 'string' ? fields.agentId : agentName;
  if (agentId !== undefined && validateAgentId(agentId) === null)
    throw new Error(
      `agentWriteMdRequest cannot send the ${typeof fields.agentId === 'string' ? 'agentId' : 'agentName'} ${JSON.stringify(agentId)} as the store-backed host's ${SESSION_ID_HEADER} header, because validateAgentId rejects it; pass an agentId it accepts`,
    );
  const documentPath =
    typeof fields.documentPath === 'string' ? fields.documentPath : 'test-doc.md';
  const position = fields.position ?? 'append';
  if (position !== 'append' && position !== 'prepend' && position !== 'replace')
    throw new Error(`agentWriteMdRequest cannot send the position ${JSON.stringify(position)}`);
  if (typeof fields.markdown !== 'string')
    throw new Error('agentWriteMdRequest needs the markdown to write as a string');
  return writeDocumentAt(
    `${originOf(base)}/v1/brains/local`,
    documentPath,
    {
      content: fields.markdown,
      mode: position,
      ...(fields.idempotencyKey === undefined ? {} : { idempotencyKey: fields.idempotencyKey }),
    },
    {
      headers: {
        ...(agentId === undefined
          ? {}
          : { [SESSION_ID_HEADER]: agentId, [SESSION_NAME_HEADER]: agentName ?? agentId }),
        ...init.headers,
      },
      ...(init.signal === undefined ? {} : { signal: init.signal }),
    },
  );
}

export async function lookupDocumentIdRequest(
  base: BrainApiBase | TestServer,
  path: string,
): Promise<{ readonly id: string } | { readonly refused: Response }> {
  const response = await fetch(brainApiUrl(originOf(base), 'documents/lookup', { path }));
  if (!response.ok) return { refused: response };
  const { id } = (await response.json()) as { id?: unknown };
  if (typeof id !== 'string')
    throw new Error(`the documents lookup for ${path} answered no id: ${response.status}`);
  return { id };
}

export function createPageRequest(
  base: BrainApiBase | TestServer,
  body: SeedRequestBody,
  init: SeedRequestInit = {},
): Promise<Response> {
  const content = 'content' in body && body.content !== undefined ? body.content : '';
  return postJson(brainApiUrl(originOf(base), 'documents'), { ...body, content }, init);
}

export async function createdPath(response: Response): Promise<string> {
  if (response.status !== 201)
    throw new Error(`the documents create answered ${response.status}: ${await response.text()}`);
  const { document } = (await response.json()) as { document?: unknown };
  return DocumentSchema.parse(document).path;
}

export function fileActionsAt(base: BrainApiBase | TestServer, init: SeedRequestInit = {}) {
  const origin = originOf(base);
  return fileActionsByPath(async (method, path, body) => {
    const response = await fetch(brainApiUrl(origin, path), {
      method,
      headers: {
        'openknowledge-connection-type': 'cli',
        'content-type': 'application/json',
        ...init.headers,
      },
      signal: init.signal,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    const json = response.headers.get('content-type')?.includes('json') === true;
    return { status: response.status, body: json && text !== '' ? JSON.parse(text) : text };
  });
}

export function fileActionResponse(answer: SentFileAction): Response {
  return typeof answer.body === 'string'
    ? new Response(answer.body, { status: answer.status })
    : Response.json(answer.body, { status: answer.status });
}

export async function deletePageRequest(
  base: BrainApiBase | TestServer,
  documentPath: string,
): Promise<Response> {
  return fileActionResponse(await fileActionsAt(base).delete({ kind: 'file', path: documentPath }));
}

export async function movePathRequest(
  base: BrainApiBase | TestServer,
  body: { readonly kind: 'file' | 'folder'; readonly fromPath: string; readonly toPath: string },
): Promise<Response> {
  return fileActionResponse(await fileActionsAt(base).move(body));
}

export function postToHost(
  base: BrainApiBase | TestServer,
  path: string,
  body: unknown,
  init: SeedRequestInit = {},
): Promise<Response> {
  if (typeof body === 'object' && body !== null) {
    if (path === '/api/agent-write-md') return agentWriteMdRequest(base, body, init);
  }
  return postJson(`${originOf(base)}${path}`, body, init);
}

const deviceSkillsApis = new Map<string, ReturnType<typeof createDeviceSkillsApi>>();

export async function deviceSkillsRequest(
  server: Pick<TestServer, 'configHomeDir'>,
  route: string,
  init?: RequestInit,
): Promise<Response> {
  const home = server.configHomeDir;
  const api = deviceSkillsApis.get(home) ?? createDeviceSkillsApi({ home });
  deviceSkillsApis.set(home, api);
  const answered = await api.handle(
    new Request(`https://device.invalid/v1/local/device${route}`, init),
  );
  if (answered === undefined) throw new Error(`no device skills route for ${route}`);
  return answered;
}

export function globalSkills(
  server: Pick<TestServer, 'configHomeDir'>,
  route = '',
  init?: RequestInit,
): Promise<Response> {
  return deviceSkillsRequest(server, `/skills${route}`, init);
}

export async function fetchSkillsList(server: TestServer): Promise<Response> {
  const brain = await fetch(`${originOf(server)}/v1/brains/local/skills`);
  if (!brain.ok) return brain;
  const global = await globalSkills(server);
  if (!global.ok) return global;
  const brainListed = storedSkillsList(await brain.json());
  return Response.json({
    ...brainListed,
    skills: [...brainListed.skills, ...storedSkillsList(await global.json(), 'global').skills],
  });
}

export async function createDocument(
  base: BrainApiBase | TestServer,
  path: string,
  content?: string,
): Promise<void> {
  const res = await createPageRequest(base, content === undefined ? { path } : { path, content });
  if (res.ok) return;
  const body = await res.text();
  let problem = '';
  try {
    const parsed = JSON.parse(body) as {
      problem?: unknown;
      type?: unknown;
      code?: unknown;
      message?: unknown;
      data?: { reason?: unknown };
    };
    problem = [parsed.problem, parsed.type, parsed.code, parsed.message, parsed.data?.reason]
      .map((value) => String(value ?? ''))
      .join(' ');
  } catch {}
  const collision =
    problem.includes('DOCUMENT_ALREADY_EXISTS') ||
    problem.includes('document-already-exists') ||
    problem.includes('already_exists');
  if ((res.status === 409 || res.status === 400) && collision) return;
  if (
    res.status === 403 &&
    problem.includes(SINGLE_FILE_PREVIEW_REFUSAL) &&
    isSingleFileSessionDocument(base, path)
  )
    return;
  throw new Error(`creating ${path} failed: ${res.status} ${body}`);
}

export async function agentWriteMd(
  base: BrainApiBase | TestServer,
  markdown: string,
  opts?: {
    documentPath?: string;
    position?: 'append' | 'prepend' | 'replace';
    agentId?: string;
    agentName?: string;
  },
): Promise<void> {
  const res = await agentWriteMdRequest(base, {
    markdown,
    position: opts?.position ?? 'append',
    documentPath: opts?.documentPath,
    agentId: opts?.agentId,
    agentName: opts?.agentName,
  });
  if (!res.ok) {
    const err: Error & { status?: number } = new Error(`agent-write-md failed: ${res.status}`);
    err.status = res.status;
    throw err;
  }
}

export async function agentWriteMdNewestVersion(
  base: BrainApiBase,
  markdown: string,
  opts: {
    documentPath: string;
    position?: 'append' | 'prepend' | 'replace';
    agentId?: string;
    agentName?: string;
  },
): Promise<string> {
  await agentWriteMd(base, markdown, opts);
  const [newest] = (await listDocumentVersions(base, opts.documentPath, { limit: 1 })).items;
  if (newest === undefined)
    throw new Error(`${opts.documentPath} lists no versions after the write`);
  return newest.version;
}

function storeAgentHeaders(agentId: string | undefined): SeedRequestInit {
  if (agentId === undefined) return {};
  if (validateAgentId(agentId) === null)
    throw new Error(
      `the store-backed host's ${SESSION_ID_HEADER} header cannot carry the agentId ${JSON.stringify(agentId)}, because validateAgentId rejects it; pass an agentId it accepts`,
    );
  return { headers: { [SESSION_ID_HEADER]: agentId, [SESSION_NAME_HEADER]: agentId } };
}

export async function agentPatchRequest(
  base: BrainApiBase | TestServer,
  body: {
    readonly documentPath?: string;
    readonly find: string;
    readonly replace: string;
    readonly occurrence?: number;
    readonly agentId?: string;
  },
): Promise<Response> {
  const path = body.documentPath ?? 'test-doc.md';
  if (body.occurrence === undefined) {
    const found = await lookupDocumentIdRequest(base, path);
    if ('refused' in found) return found.refused;
    return findReplaceRequest(base, found.id, { find: body.find, replace: body.replace }, body);
  }
  const read = await fetch(brainApiUrl(originOf(base), 'documents/content', { path }));
  if (!read.ok) return read;
  const { document, etag } = (await read.json()) as { document: { id: string }; etag: string };
  return findReplaceRequest(
    base,
    document.id,
    { find: body.find, replace: body.replace, occurrence: body.occurrence, ifMatch: etag },
    body,
  );
}

function findReplaceRequest(
  base: BrainApiBase | TestServer,
  documentId: string,
  request: Readonly<Record<string, unknown>>,
  { agentId }: { readonly agentId?: string },
): Promise<Response> {
  return postJson(
    brainApiUrl(originOf(base), `documents/${encodeURIComponent(documentId)}/content/find-replace`),
    request,
    storeAgentHeaders(agentId),
  );
}

export async function agentPatch(
  base: BrainApiBase | TestServer,
  find: string,
  replace: string,
  documentPath?: string,
  opts: { readonly agentId?: string; readonly occurrence?: number } = {},
): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
  const res = await agentPatchRequest(base, {
    find,
    replace,
    ...(documentPath === undefined ? {} : { documentPath }),
    ...(opts.agentId === undefined ? {} : { agentId: opts.agentId }),
    ...(opts.occurrence === undefined ? {} : { occurrence: opts.occurrence }),
  });
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as {
      title?: string;
      error?: string;
      message?: string;
    };
    return {
      ok: false,
      status: res.status,
      error: body.title ?? body.error ?? body.message ?? 'unknown',
    };
  }
  return { ok: true };
}

export async function readAgentPresence(
  base: BrainApiBase | TestServer,
): Promise<MetricsAgentPresenceSuccess['presence']> {
  return (
    await createLocalApiClient({
      validation: 'except-outputs',
      origin: originOf(base),
    }).metrics.agentPresence.get()
  ).presence;
}

export async function agentWriteSession(written: Response): Promise<string> {
  const { sessionId } = (await written.clone().json()) as { sessionId?: unknown };
  if (typeof sessionId !== 'string')
    throw new Error(`the store-backed host's write answer carried no session: ${written.status}`);
  return sessionId;
}

export async function agentWriteMdSession(
  base: BrainApiBase | TestServer,
  markdown: string,
  opts: {
    documentPath: string;
    agentId: string;
    agentName?: string;
    position?: 'append' | 'prepend' | 'replace';
  },
): Promise<string> {
  const res = await agentWriteMdRequest(base, {
    markdown,
    position: opts.position ?? 'append',
    documentPath: opts.documentPath,
    agentId: opts.agentId,
    agentName: opts.agentName,
  });
  if (!res.ok) {
    const err: Error & { status?: number } = new Error(
      `agent-write-md failed for ${opts.agentId}: ${res.status}`,
    );
    err.status = res.status;
    throw err;
  }
  return agentWriteSession(res);
}

export async function agentUndoRequest(
  base: BrainApiBase | TestServer,
  opts: {
    readonly documentPath: string;
    readonly sessionId: string;
    readonly steps?: number | 'all';
    readonly idempotencyKey?: string;
    readonly agentId?: string;
  },
): Promise<Response> {
  const found = await lookupDocumentIdRequest(base, opts.documentPath);
  if ('refused' in found) return found.refused;
  return postJson(
    brainApiUrl(originOf(base), `documents/${encodeURIComponent(found.id)}/undo`),
    {
      sessionId: opts.sessionId,
      ...(opts.steps === undefined ? {} : { steps: opts.steps }),
      ...(opts.idempotencyKey === undefined ? {} : { idempotencyKey: opts.idempotencyKey }),
    },
    storeAgentHeaders(opts.agentId),
  );
}

export async function restoreVersionRequest(
  base: BrainApiBase | TestServer,
  opts: { readonly documentPath: string; readonly version: string; readonly agentId?: string },
): Promise<Response> {
  const found = await lookupDocumentIdRequest(base, opts.documentPath);
  if ('refused' in found) return found.refused;
  return postJson(
    brainApiUrl(
      originOf(base),
      `documents/${encodeURIComponent(found.id)}/versions/${encodeURIComponent(opts.version)}/restore`,
    ),
    {},
    storeAgentHeaders(opts.agentId),
  );
}

export async function agentUndo(
  base: BrainApiBase | TestServer,
  opts: {
    readonly documentPath: string;
    readonly sessionId: string;
    readonly steps?: number | 'all';
  },
): Promise<void> {
  const res = await agentUndoRequest(base, opts);
  if (!res.ok) throw new Error(`agent-undo failed: ${res.status} ${await res.text()}`);
}

export async function frontmatterPatchRequest(
  base: BrainApiBase | TestServer,
  documentPath: string,
  change: { readonly set?: Record<string, unknown>; readonly remove?: readonly string[] },
  opts: { readonly agentId?: string } = {},
): Promise<Response> {
  const found = await lookupDocumentIdRequest(base, documentPath);
  if ('refused' in found) return found.refused;
  return postJson(
    brainApiUrl(
      originOf(base),
      `documents/${encodeURIComponent(found.id)}/content/frontmatter/patch`,
    ),
    change,
    storeAgentHeaders(opts.agentId),
  );
}

export function openKeepalive(port: number, connectionId: string): WebSocket {
  const query = new URLSearchParams({
    connectionId,
    pid: String(process.pid),
    displayName: 'Keepalive agent',
    clientName: 'claude-code',
    colorSeed: connectionId,
  });
  return new WebSocket(`ws://127.0.0.1:${port}/collab/keepalive?${query}`);
}

export function keepaliveOpened(ws: WebSocket): Promise<void> {
  return new Promise<void>((resolve) => {
    ws.addEventListener('open', () => resolve());
    ws.addEventListener('error', () => resolve());
  });
}

export async function testReset(port: number, documentPath?: string): Promise<void> {
  const url = documentPath
    ? `http://127.0.0.1:${port}/api/test-reset?documentPath=${encodeURIComponent(documentPath)}`
    : `http://127.0.0.1:${port}/api/test-reset`;
  const res = await fetch(url, { method: 'POST' });
  if (!res.ok) throw new Error(`test-reset failed: ${res.status} ${await res.text()}`);
}

export async function pollUntil(
  condition: () => boolean | Promise<boolean>,
  timeoutMs = 5000,
  intervalMs = 100,
  what?: string,
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await condition()) return;
    await wait(intervalMs);
  }
  throw new Error(
    what === undefined
      ? `pollUntil timed out after ${timeoutMs}ms`
      : `pollUntil timed out after ${timeoutMs}ms waiting for ${what}`,
  );
}

export async function recheckLocalFiles(
  server: Pick<TestServer, 'settleLocalFiles'>,
): Promise<void> {
  await server.settleLocalFiles();
}

export interface PublicationHold {
  readonly options: Pick<CreateTestServerOptions, 'holdPublication' | 'holdIntake'>;
  hold(relPath: string): void;
  holdIntake(relPath: string): void;
  releasePublication(): void;
  release(): void;
}

export function createPublicationHold(): PublicationHold {
  const held = new Set<string>();
  const intakeHeld = new Set<string>();
  return {
    options: {
      holdPublication: (relPath: string) => held.has(relPath),
      holdIntake: (relPath: string) => intakeHeld.has(relPath),
    },
    hold: (relPath) => {
      held.add(relPath);
    },
    holdIntake: (relPath) => {
      intakeHeld.add(relPath);
    },
    releasePublication: () => {
      held.clear();
    },
    release: () => {
      held.clear();
      intakeHeld.clear();
    },
  };
}

export async function awaitFileWatcherIndexed(
  server: Pick<TestServer, 'port'>,
  docPath: string,
  timeoutMs = 45_000,
  rescueAfterMs = 2_000,
): Promise<void> {
  const start = Date.now();
  let lastStatus = 0;
  let lastBodyPreview = '';
  let rescueTriggered = false;
  while (Date.now() - start < timeoutMs) {
    const listing = await readBrainListing(server.port).catch((err: unknown) => {
      lastStatus = err instanceof BrainListingError ? err.status : -1;
      lastBodyPreview = `listing error: ${String(err).slice(0, 80)}`;
      return null;
    });
    if (listing) {
      lastStatus = 200;
      lastBodyPreview = `ok, entries=${listing.items.length}`;
      if (listing.items.some((entry) => entry.documentPath === docPath)) {
        return;
      }
    }
    if (!rescueTriggered && Date.now() - start >= rescueAfterMs) {
      rescueTriggered = true;
      await fetch(`http://127.0.0.1:${server.port}/api/test-rescan-files`, {
        method: 'POST',
      }).catch(() => null);
    }
    await wait(50);
  }
  throw new Error(
    `awaitFileWatcherIndexed: ${docPath} not indexed within ${timeoutMs}ms (last status=${lastStatus}, ${lastBodyPreview}, rescueTriggered=${rescueTriggered})`,
  );
}

export async function awaitBacklinkIndexed(
  server: TestServer,
  targetPath: string,
  sourcePath: string,
  timeoutMs = 30_000,
  rescueAfterMs = 2_000,
): Promise<void> {
  const start = Date.now();
  let lastStatus = 0;
  let rescueTriggered = false;
  while (Date.now() - start < timeoutMs) {
    const res = await fetchBacklinks(server.port, targetPath).catch(() => null);
    if (res?.ok) {
      lastStatus = res.status;
      const data = (await res.json()) as {
        items?: Array<{ path: string }>;
      };
      if (data.items?.some((b) => b.path === sourcePath)) return;
    } else if (res) {
      lastStatus = res.status;
    }
    if (!rescueTriggered && Date.now() - start >= rescueAfterMs) {
      rescueTriggered = true;
      await fetch(`http://127.0.0.1:${server.port}/api/test-rescan-backlinks`, {
        method: 'POST',
      }).catch(() => null);
    }
    await wait(50);
  }
  throw new Error(
    `awaitBacklinkIndexed: ${sourcePath} → ${targetPath} not indexed within ${timeoutMs}ms (last status=${lastStatus}, rescueTriggered=${rescueTriggered})`,
  );
}

export type BrainApiBase = number | string;

export type DocumentVersionQuery = {
  readonly limit?: number;
  readonly cursor?: string;
};

export interface DocumentVersionItem {
  version: string;
  previousVersion: string | null;
  startedAt: string;
  endedAt: string;
  rename: { from: string; to: string } | null;
  contributors: Array<{
    id: string;
    name: string;
    onBehalfOf: string | null;
    summaries: string[];
    colorSeed?: string;
  }>;
}

export interface DocumentVersionPage {
  items: DocumentVersionItem[];
  nextCursor: string | null;
}

export interface PublicApiErrorBody {
  code: string;
  message: string;
  data?: unknown;
}

export function brainApiUrl(
  base: BrainApiBase,
  path: string,
  query: Record<string, string | number | boolean | undefined> = {},
  projectId = 'local',
): string {
  const origin = typeof base === 'number' ? `http://127.0.0.1:${base}` : base;
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query))
    if (value !== undefined) params.set(key, String(value));
  const search = params.toString();
  return `${origin}/v1/brains/${encodeURIComponent(projectId)}/${path}${search ? `?${search}` : ''}`;
}

export async function brainSkillFolderId(base: BrainApiBase, name: string): Promise<string> {
  const skill = await cliFetch(brainApiUrl(base, `skills/${name}`));
  if (!skill.ok) throw new Error(`skill ${name}: ${skill.status} ${await skill.text()}`);
  const { path } = (await skill.json()) as { path: string };
  const folder = await cliFetch(
    brainApiUrl(base, 'folders/lookup', { path: path.replace(/\/SKILL\.md$/u, '') }),
  );
  if (!folder.ok) throw new Error(`skill folder ${path}: ${folder.status} ${await folder.text()}`);
  return ((await folder.json()) as { id: string }).id;
}

export async function deleteBrainSkill(base: BrainApiBase, name: string): Promise<Response> {
  const folderId = await brainSkillFolderId(base, name);
  return cliFetch(brainApiUrl(base, `skills/${name}`, { folderId }), { method: 'DELETE' });
}

function queryBrainApi(base: BrainApiBase, path: string, body: unknown): Promise<Response> {
  return fetch(brainApiUrl(base, path), {
    method: 'QUERY',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

export function fetchBacklinks(base: BrainApiBase, path: string): Promise<Response> {
  return fetch(brainApiUrl(base, 'links/backlinks', { path }));
}

export async function linkReadsAnswer(base: BrainApiBase, path: string): Promise<boolean> {
  const response = await fetchBacklinks(base, path);
  const body = await response.text();
  if (response.status === 503) return false;
  if (!response.ok)
    throw new Error(`A backlinks read for ${path} answered ${response.status}: ${body}`);
  return true;
}

export function fetchForwardLinks(base: BrainApiBase, path: string): Promise<Response> {
  return fetch(brainApiUrl(base, 'links/forward', { path }));
}

export function fetchLinkGraph(
  base: BrainApiBase,
  focus: { readonly path?: string; readonly degrees?: number } = {},
): Promise<Response> {
  return fetch(brainApiUrl(base, 'links/graph', focus));
}

export function fetchDeadLinks(
  base: BrainApiBase,
  sourcePaths?: readonly string[],
): Promise<Response> {
  return queryBrainApi(base, 'links/dead', sourcePaths ? { sourcePaths } : {});
}

export function fetchBacklinkCounts(base: BrainApiBase, body: unknown): Promise<Response> {
  return queryBrainApi(base, 'links/backlink-counts', body);
}

export function fetchTaggedDocuments(base: BrainApiBase, name: string): Promise<Response> {
  return fetch(brainApiUrl(base, 'tags/documents', { name }));
}

export async function documentIdOf(
  base: BrainApiBase,
  path: string,
  brainId?: string,
): Promise<string> {
  const res = await fetchDocumentLookup(base, path, brainId);
  if (!res.ok)
    throw new Error(`documentIdOf ${path}: lookup answered ${res.status}: ${await res.text()}`);
  return DocumentSchema.parse(await res.json()).id;
}

export function fetchDocumentVersionsById(
  base: BrainApiBase,
  documentId: string,
  query: DocumentVersionQuery = {},
  brainId?: string,
): Promise<Response> {
  return fetch(
    brainApiUrl(base, `documents/${encodeURIComponent(documentId)}/versions`, query, brainId),
  );
}

export async function fetchDocumentVersions(
  base: BrainApiBase,
  path: string,
  query: DocumentVersionQuery = {},
  brainId?: string,
): Promise<Response> {
  return fetchDocumentVersionsById(base, await documentIdOf(base, path, brainId), query, brainId);
}

export async function listDocumentVersions(
  base: BrainApiBase,
  path: string,
  query: DocumentVersionQuery = {},
  brainId?: string,
): Promise<DocumentVersionPage> {
  const res = await fetchDocumentVersions(base, path, query, brainId);
  if (!res.ok)
    throw new Error(`listDocumentVersions ${path} answered ${res.status}: ${await res.text()}`);
  return (await res.json()) as DocumentVersionPage;
}

export function fetchDocumentVersionById(
  base: BrainApiBase,
  documentId: string,
  version: string,
  brainId?: string,
): Promise<Response> {
  return fetch(
    brainApiUrl(
      base,
      `documents/${encodeURIComponent(documentId)}/versions/${encodeURIComponent(version)}`,
      {},
      brainId,
    ),
  );
}

export async function fetchDocumentVersion(
  base: BrainApiBase,
  path: string,
  version: string,
  brainId?: string,
): Promise<Response> {
  return fetchDocumentVersionById(base, await documentIdOf(base, path, brainId), version, brainId);
}

export function fetchDocumentHeadings(
  base: BrainApiBase,
  documentId: string,
  projectId?: string,
  query: { readonly cursor?: string; readonly limit?: number } = {},
): Promise<Response> {
  return fetch(
    brainApiUrl(base, `documents/${encodeURIComponent(documentId)}/headings`, query, projectId),
  );
}

export async function fetchDocumentHeadingsAtPath(
  base: BrainApiBase,
  path: string,
  projectId?: string,
): Promise<Response> {
  const lookup = await fetchDocumentLookup(base, path, projectId);
  if (!lookup.ok) return lookup;
  const { id } = DocumentSchema.parse(await lookup.json());
  return fetchDocumentHeadings(base, id, projectId);
}

export function fetchDocumentContent(
  base: BrainApiBase,
  path: string,
  projectId?: string,
  init?: RequestInit,
): Promise<Response> {
  return fetch(brainApiUrl(base, 'documents/content', { path }, projectId), init);
}

export function fetchDocumentContentById(
  base: BrainApiBase,
  documentId: string,
  projectId?: string,
  init?: RequestInit,
): Promise<Response> {
  return fetch(
    brainApiUrl(base, `documents/${encodeURIComponent(documentId)}/content`, {}, projectId),
    init,
  );
}

export function fetchDocumentLookup(
  base: BrainApiBase,
  path: string,
  projectId?: string,
): Promise<Response> {
  return fetch(brainApiUrl(base, 'documents/lookup', { path }, projectId));
}

export function fetchDocument(
  base: BrainApiBase,
  documentId: string,
  projectId?: string,
): Promise<Response> {
  return fetch(brainApiUrl(base, `documents/${encodeURIComponent(documentId)}`, {}, projectId));
}

export function searchBrain(
  base: BrainApiBase,
  body: Record<string, unknown>,
  projectId?: string,
): Promise<Response> {
  return fetch(brainApiUrl(base, 'search', {}, projectId), {
    method: 'QUERY',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

export async function awaitWipCommits(
  server: TestServer,
  path: string,
  count: number,
  timeoutMs = 20_000,
): Promise<string[]> {
  const intervals = [100, 250, 500, 1000];
  let attempt = 0;
  let lastShas: string[] = [];
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const r = await fetchDocumentVersions(server.port, path).catch(() => null);
    if (r?.ok) {
      const body = (await r.json().catch(() => ({}))) as {
        items?: Array<{ version?: string; rename?: unknown }>;
      };
      lastShas = (body.items ?? [])
        .filter((e) => e.rename === null && (e.version ?? '') !== '')
        .map((e) => e.version as string);
      if (lastShas.length >= count) return lastShas;
    }
    await wait(intervals[Math.min(attempt++, intervals.length - 1)]);
  }
  throw new Error(
    `awaitWipCommits: doc ${path} reached ${lastShas.length}/${count} WIP commits within ${timeoutMs}ms`,
  );
}

export type ServerDocState = {
  ytext: Y.Text;
  fragment: Y.XmlFragment;
  md: string;
  fullMd: string;
  frontmatter: string;
  metaMap: Y.Map<unknown>;
  activityMap: Y.Map<unknown>;
  connectionCount: number;
};

function getServerDoc(
  server: Pick<TestServer, 'hocuspocus'>,
  documentPath: string,
): Document | null {
  return server.hocuspocus.documents.get(documentPath) ?? null;
}

export async function unloadDocument(
  target: TestServer,
  documentPath: string,
  { whenLoaded = false }: { readonly whenLoaded?: boolean } = {},
): Promise<void> {
  const hocuspocus = target.hocuspocus;
  const path = documentPath;
  const document = hocuspocus.documents.get(path);
  if (!document) {
    if (whenLoaded) return;
    throw new Error(`document ${path} not loaded`);
  }
  const shouldUnload = hocuspocus.shouldUnloadDocument;
  hocuspocus.shouldUnloadDocument = (candidate) =>
    candidate === document || shouldUnload.call(hocuspocus, candidate);
  try {
    await hocuspocus.unloadDocument(document);
  } finally {
    hocuspocus.shouldUnloadDocument = shouldUnload;
  }
}

export function getServerState(
  server: Pick<TestServer, 'hocuspocus'>,
  documentPath: string,
): ServerDocState | null {
  const document = getServerDoc(server, documentPath);
  if (!document) return null;

  const ytext = document.getText('source');
  const fragment = document.getXmlFragment('default');
  const metaMap = document.getMap('metadata');
  const activityMap = document.getMap('agent-flash');
  const frontmatter = stripFrontmatter(ytext.toString()).frontmatter;
  const md = mdManager.serialize(yXmlFragmentToProseMirrorRootNode(fragment, schema).toJSON());
  const fullMd = prependFrontmatter(frontmatter, md);
  const connectionCount = document.getConnectionsCount?.() ?? 0;

  return {
    ytext,
    fragment,
    md,
    fullMd,
    frontmatter,
    metaMap,
    activityMap,
    connectionCount,
  };
}

function docsHaveConverged(a: Y.Doc, b: Y.Doc): boolean {
  return Y.equalSnapshots(Y.snapshot(a), Y.snapshot(b));
}

type ServerBridgeState = ObservedBridgeState | 'not-applicable' | 'attaching' | 'attach-failed';

function serverBridgeState(serverDoc: Y.Doc): ServerBridgeState {
  const attachment = readBridgeAttachment(serverDoc);
  if (attachment === 'not-applicable' || attachment === 'attach-failed') return attachment;
  if (attachment === undefined) return 'attaching';
  return readObservedBridgeState(serverDoc) ?? 'attaching';
}

function serverBridgeCoherent(serverDoc: Y.Doc): boolean {
  const state = serverBridgeState(serverDoc);
  return state === 'clean' || state === 'not-applicable';
}

export async function awaitConvergedServerText(
  server: TestServer,
  client: TestClient,
  opts: { timeoutMs?: number; pollIntervalMs?: number } = {},
): Promise<string> {
  const timeoutMs = opts.timeoutMs ?? 5_000;
  const pollIntervalMs = opts.pollIntervalMs ?? 50;
  const deadline = Date.now() + timeoutMs;

  for (;;) {
    const serverDoc = getServerDoc(server, client.documentPath);
    if (
      serverDoc !== null &&
      docsHaveConverged(serverDoc, client.doc) &&
      serverBridgeCoherent(serverDoc)
    ) {
      return serverDoc.getText('source').toString();
    }

    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      let replicas = '\n  server has no document by that name';
      if (serverDoc !== null) {
        const serverText = serverDoc.getText('source').toString();
        const clientText = client.ytext.toString();
        replicas =
          `\n  server Y.Text (${serverText.length} chars): ${JSON.stringify(serverText.slice(0, 200))}` +
          `\n  client Y.Text (${clientText.length} chars): ${JSON.stringify(clientText.slice(0, 200))}` +
          `\n  server bridge ${serverBridgeState(serverDoc)}`;
      }
      throw new Error(
        `awaitConvergedServerText: server and client for ${client.documentPath} did not converge within ${timeoutMs} ms${replicas}`,
      );
    }

    await wait(Math.min(pollIntervalMs, remainingMs));
  }
}

const BRIDGE_ENFORCING_NON_PAIRED_ORIGINS: Set<LocalTransactionOrigin> = new Set([
  ORIGIN_TREE_TO_TEXT,
  ORIGIN_TEXT_TO_TREE,
  OBSERVER_SYNC_ORIGIN,
]);

export function attachBridgeInvariantWatcher(
  doc: Y.Doc,
  opts: {
    onViolation?: (info: InvariantViolation) => void;
    enforcingOrigins?: Set<unknown>;
  } = {},
): () => void {
  const fragment = doc.getXmlFragment('default');
  const ytext = doc.getText('source');
  const extraNonPaired = opts.enforcingOrigins;

  const afterAll = (_doc: Y.Doc, transactions: Array<Y.Transaction>): void => {
    let enforcingTx: Y.Transaction | undefined;
    for (const tx of transactions) {
      const shouldEnforce =
        isPairedWriteOrigin(tx.origin) ||
        BRIDGE_ENFORCING_NON_PAIRED_ORIGINS.has(tx.origin as LocalTransactionOrigin) ||
        extraNonPaired?.has(tx.origin);
      if (shouldEnforce) {
        enforcingTx = tx;
        break;
      }
    }
    if (!enforcingTx) return;

    const ytextStr = ytext.toString();
    const fragMd = bridgeFragmentMarkdown(ytextStr, fragment);

    const ytextNorm = normalizeBridge(ytextStr);
    const fragNorm = normalizeBridge(fragMd);

    if (ytextNorm === fragNorm) return;
    if (
      isParseEquivalentBridge(
        ytextStr,
        fragMd,
        canonicalizeBodyForHarness,
        readRespelledMarkupForHarness,
      )
    )
      return;

    const info: InvariantViolation = {
      site: 'test-harness',
      origin: enforcingTx.origin,
      ytextSnapshot: ytextStr,
      fragmentMdSnapshot: fragMd,
      unifiedDiff: `  ytext: ${ytextNorm.slice(0, 300)}\n  frag:  ${fragNorm.slice(0, 300)}`,
      stack: new Error().stack,
    };
    opts.onViolation?.(info);
    throw new BridgeInvariantViolationError(info);
  };

  doc.on('afterAllTransactions', afterAll);
  return () => {
    doc.off('afterAllTransactions', afterAll);
  };
}

export interface ItemOriginProbe {
  recordCapture(label?: string): void;
  assertCaptureIntact(label?: string): void;
  capturedContent(): string;
  undoStackLength(): number;
  getCapturedOrigins(): ReadonlySet<unknown>;
  assertOnlyTrackedOrigins(): void;
  cleanup(): void;
}

/**
 * `trackedOrigins` must contain `LocalTransactionOrigin` OBJECT references per precedent #typed-transaction-origins
 * (AGENTS.md) — e.g., per-session `session.origin`, `ORIGIN_TREE_TO_TEXT`, `ORIGIN_TEXT_TO_TREE`,
 * `FILE_WATCHER_ORIGIN`, `ROLLBACK_ORIGIN`.
 */
export function createItemOriginProbe(
  ytext: Y.Text,
  opts: { trackedOrigins: Array<LocalTransactionOrigin>; captureTimeout?: number },
): ItemOriginProbe {
  const trackedSet = new Set(opts.trackedOrigins);
  const um = new Y.UndoManager(ytext, {
    trackedOrigins: trackedSet,
    captureTimeout: opts.captureTimeout ?? 0,
  });
  const captures = new Map<string, { stackLength: number; content: string }>();

  const capturedOrigins = new Set<unknown>();
  const onStackItemAdded = (event: { origin: unknown }) => {
    capturedOrigins.add(event.origin);
  };
  um.on('stack-item-added', onStackItemAdded);

  return {
    recordCapture(label = 'default') {
      captures.set(label, {
        stackLength: um.undoStack.length,
        content: ytext.toString(),
      });
    },
    assertCaptureIntact(label = 'default') {
      const cap = captures.get(label);
      if (!cap) throw new Error(`No capture recorded for label: ${label}`);
      if (um.undoStack.length < cap.stackLength) {
        throw new Error(
          `Origin probe: tracked Items disappeared from UM stack. ` +
            `Expected >=${cap.stackLength}, got ${um.undoStack.length}.`,
        );
      }
    },
    capturedContent: () => ytext.toString(),
    undoStackLength: () => um.undoStack.length,
    getCapturedOrigins: () => capturedOrigins,
    assertOnlyTrackedOrigins() {
      for (const origin of capturedOrigins) {
        if (!trackedSet.has(origin as LocalTransactionOrigin)) {
          const originLabel =
            typeof origin === 'object' && origin !== null && 'context' in origin
              ? ((origin as { context?: { origin?: string } }).context?.origin ?? 'unknown-object')
              : String(origin);
          throw new Error(
            `Origin probe: captured a stray origin '${originLabel}' not in trackedOrigins set. ` +
              `This indicates origin-laundering — Items under an untracked origin ended up ` +
              `in the UM stack. trackedOrigins: [${opts.trackedOrigins.map((o) => (o as { context?: { origin?: string } }).context?.origin ?? '?').join(', ')}]`,
          );
        }
      }
    },
    cleanup() {
      um.off('stack-item-added', onStackItemAdded);
      um.destroy();
    },
  };
}

export class ClientConvergenceError extends Error {
  constructor(details: string) {
    super(`Client convergence timed out.\n${details}`);
    this.name = 'ClientConvergenceError';
  }
}

export async function createTestClients(
  port: number,
  opts: { count: number; documentPath?: string; perClientOptions?: CreateTestClientOptions },
): Promise<TestClient[]> {
  const documentPath = opts.documentPath ?? `test-${crypto.randomUUID()}.md`;
  const clients: TestClient[] = [];
  for (let i = 0; i < opts.count; i++) {
    clients.push(await createTestClient(port, documentPath, opts.perClientOptions));
  }
  return clients;
}

export async function assertAllConverged(
  clients: TestClient[],
  opts: { timeout?: number; pollIntervalMs?: number } = {},
): Promise<void> {
  const timeout = opts.timeout ?? 2000;
  const pollMs = opts.pollIntervalMs ?? 50;
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const ytexts = clients.map((c) => c.ytext.toString());
    const fragMds = clients.map((c) => serializeFragment(c.fragment));
    const allYtextSame = ytexts.every((t) => t === ytexts[0]);
    const allFragSame = fragMds.every((m) => m === fragMds[0]);
    if (allYtextSame && allFragSame) {
      for (const c of clients) {
        assertBridgeInvariant(c.ytext, c.fragment);
      }
      return;
    }
    await wait(pollMs);
  }
  const details = clients
    .map(
      (c, i) =>
        `  Client ${i} (${c.documentPath}):\n` +
        `    ytext (${c.ytext.toString().length}): ${c.ytext.toString().slice(0, 200)}\n` +
        `    frag  (${serializeFragment(c.fragment).length}): ${serializeFragment(c.fragment).slice(0, 200)}`,
    )
    .join('\n');
  throw new ClientConvergenceError(details);
}

export type LocalBrainDb = InspectableServer['localBrain']['project']['db'];

export function dbOf(server: InspectableServer): LocalBrainDb {
  return server.localBrain.project.db;
}

export async function branchLockPaused(server: InspectableServer): Promise<boolean> {
  const response = await fetch(`http://127.0.0.1:${server.port}/v1/local/folder-sync`);
  if (!response.ok)
    throw new Error(`folder-sync read failed: ${response.status} ${await response.text()}`);
  return ((await response.json()) as { kind: string }).kind === 'paused';
}

export type { RestartableServer } from './restartable-server.test-helper.ts';
export {
  createRestartableServer,
  RESTART_SHUTDOWN_TIMEOUT_MS,
  testTimeoutForPhases,
} from './restartable-server.test-helper.ts';

import { TEST_LOCAL_BRAIN_ID } from '../../src/editor/stored-names.test-helper';

export interface InspectableServer {
  port: number;
  contentDir: string;
  serverInstanceId: string;
  hocuspocus: Hocuspocus;
  localBrain: LocalBrainRuntime;
  beforeResidentUnload(hook: (documentName: string) => void | Promise<void>): void;
  settleLocalFiles(): Promise<void>;
  killNetwork(): void;
  shutdown(): Promise<void>;
  gracefulRestartOnSamePort(): Promise<InspectableServer>;
}

export interface CreateInspectableServerOptions extends CreateTestServerOptions {
  port?: number;
}

export async function waitForPortFree(port: number, timeoutMs = 2500): Promise<void> {
  const start = Date.now();
  let lastErr: unknown;
  while (Date.now() - start < timeoutMs) {
    const ok = await new Promise<boolean>((resolve) => {
      const probe = createNetServer();
      probe.once('error', (err) => {
        lastErr = err;
        resolve(false);
      });
      probe.listen(port, '127.0.0.1', () => {
        probe.close(() => resolve(true));
      });
    });
    if (ok) return;
    await wait(50);
  }
  throw new Error(
    `waitForPortFree: port ${port} still bound after ${timeoutMs}ms; last error: ${
      lastErr instanceof Error ? lastErr.message : String(lastErr)
    }`,
  );
}

async function bootStoreBackedHostOnPort(
  options: CreateTestServerOptions,
  port: number,
): Promise<StoreBackedBoot> {
  const bootStartedAt = performance.now();
  const deadline = Date.now() + 2500;
  for (;;) {
    try {
      return await bootStoreBackedHost(options, port, 'createInspectableServer', bootStartedAt);
    } catch (error) {
      if (
        port === 0 ||
        (error as NodeJS.ErrnoException)?.code !== 'EADDRINUSE' ||
        Date.now() >= deadline
      )
        throw error;
      await wait(100);
    }
  }
}

export async function createInspectableServer(
  options: CreateInspectableServerOptions = {},
): Promise<InspectableServer> {
  const { port: pinnedPort, ...testServerOptions } = options;
  const boot = await bootStoreBackedHostOnPort(testServerOptions, pinnedPort ?? 0);
  const { server, host } = boot;
  const sockets = new Set<Socket>();
  host.httpServer.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  let networkKilled = false;
  const killNetwork = (): void => {
    if (networkKilled) return;
    networkKilled = true;
    host.httpServer.close();
    for (const socket of sockets) socket.destroy();
  };
  const handle: InspectableServer = {
    port: server.port,
    contentDir: server.contentDir,
    serverInstanceId: host.serverInstanceId,
    hocuspocus: host.runtime.hocuspocus,
    localBrain: host.localBrain,
    beforeResidentUnload: (hook) => {
      const unload = host.runtime.unloadResident;
      Object.defineProperty(host.runtime, 'unloadResident', {
        configurable: true,
        enumerable: true,
        value: async (...args: Parameters<typeof unload>) => {
          await hook(args[0]);
          await unload(...args);
        },
      });
    },
    settleLocalFiles: server.settleLocalFiles,
    killNetwork,
    shutdown: async () => {
      killNetwork();
      await server.cleanup();
    },
    gracefulRestartOnSamePort: async () => {
      killNetwork();
      await boot.keepSandbox();
      await waitForPortFree(server.port, 2500);
      return createInspectableServer({
        ...options,
        port: server.port,
        contentDir: server.contentDir,
      });
    },
  };
  return handle;
}

export function clientIdsInDoc(doc: Y.Doc): Set<number> {
  return new Set(doc.store.clients.keys());
}

export function itemCountsByClient(doc: Y.Doc): Map<number, number> {
  const out = new Map<number, number>();
  for (const [clientID, items] of doc.store.clients) {
    out.set(clientID, items.length);
  }
  return out;
}

export function compareClientIds(
  a: Y.Doc,
  b: Y.Doc,
): { both: Set<number>; onlyInA: Set<number>; onlyInB: Set<number> } {
  const aSet = clientIdsInDoc(a);
  const bSet = clientIdsInDoc(b);
  const both = new Set<number>();
  const onlyInA = new Set<number>();
  const onlyInB = new Set<number>();
  for (const id of aSet) (bSet.has(id) ? both : onlyInA).add(id);
  for (const id of bSet) if (!aSet.has(id)) onlyInB.add(id);
  return { both, onlyInA, onlyInB };
}

export function assertSameClientIds(doc: Y.Doc, expected: Set<number>, context?: string): void {
  const actual = clientIdsInDoc(doc);
  const missing = [...expected].filter((id) => !actual.has(id));
  const extra = [...actual].filter((id) => !expected.has(id));
  if (missing.length > 0 || extra.length > 0) {
    const prefix = context ? `[${context}] ` : '';
    throw new Error(
      `${prefix}clientID drift: expected ${[...expected].sort().join(',')} but got ${[...actual]
        .sort()
        .join(',')}. Missing: [${missing.join(',')}], Extra: [${extra.join(',')}]`,
    );
  }
}

export function assertNoClientIdDrift(
  client: TestClient,
  serverDoc: Y.Doc,
  context?: string,
): void {
  const { onlyInA, onlyInB } = compareClientIds(client.doc, serverDoc);
  if (onlyInA.size === 0 && onlyInB.size === 0) return;
  const prefix = context ? `[${context}] ` : '';
  throw new Error(
    `${prefix}clientID drift between client '${client.documentPath}' and server doc. ` +
      `client-only: [${[...onlyInA].join(',')}] | server-only: [${[...onlyInB].join(',')}]. ` +
      `Client total: ${client.doc.store.clients.size}. Server total: ${serverDoc.store.clients.size}.`,
  );
}

export async function withServerRestart<T>(
  transport: HocuspocusProviderWebsocket,
  restart: () => Promise<T>,
): Promise<T> {
  const dial = transport.createWebSocketConnection;
  const ready = Promise.resolve().then(restart);
  let pending: Promise<unknown> | undefined;
  function dialWhenReady(): Promise<unknown> {
    if (transport.createWebSocketConnection !== dialWhenReady) return dial.call(transport);
    pending ??= ready.then(() => {
      if (!transport.shouldConnect) throw new Error('Reconnect cancelled during server restart');
      return dial.call(transport);
    });
    return pending;
  }
  transport.createWebSocketConnection = dialWhenReady;
  try {
    return await ready;
  } finally {
    transport.createWebSocketConnection = dial;
  }
}

export async function seedPoolServerInstanceId(
  server: { port: number },
  pool: {
    setExpectedServerInstanceId: (id: string | null) => void;
  },
): Promise<string> {
  const { serverInstanceId } = await readBrainServer(`http://127.0.0.1:${server.port}`);
  pool.setExpectedServerInstanceId(serverInstanceId);
  return serverInstanceId;
}

export async function fetchPrincipalId(server: { port: number }): Promise<string> {
  const res = await fetch(`http://127.0.0.1:${server.port}/v1/brains/local/bootstrap`);
  if (!res.ok)
    throw new Error(`fetchPrincipalId: /v1/brains/local/bootstrap returned ${res.status}`);
  const identity = BrainBootstrapSchema.parse(await res.json()).localIdentity;
  if (identity === null)
    throw new Error('fetchPrincipalId: /v1/brains/local/bootstrap names no identity');
  return identity.id;
}

export async function pollDiskContentStable(
  filePath: string,
  predicate: (content: string) => boolean,
  opts: { timeoutMs?: number; settleMs?: number; pollIntervalMs?: number } = {},
): Promise<string> {
  const timeoutMs = opts.timeoutMs ?? 5000;
  const settleMs = opts.settleMs ?? 300;
  const pollIntervalMs = opts.pollIntervalMs ?? 50;
  const start = Date.now();
  let lastMatchAt: number | null = null;
  let lastContent = '';
  while (Date.now() - start < timeoutMs) {
    try {
      const content = readFileSync(filePath, 'utf-8');
      if (predicate(content)) {
        lastContent = content;
        if (lastMatchAt !== null && Date.now() - lastMatchAt >= settleMs) {
          return content;
        }
        if (lastMatchAt === null) lastMatchAt = Date.now();
      } else {
        lastMatchAt = null;
      }
    } catch {
      lastMatchAt = null;
    }
    await wait(pollIntervalMs);
  }
  throw new Error(
    `pollDiskContentStable: predicate never held for ${settleMs}ms within ${timeoutMs}ms budget on ${filePath}. Last content length: ${lastContent.length}`,
  );
}

export interface PerTestDb {
  stop(): Promise<void>;
}

export function registerPerTestDbClose(
  cleanups: Array<() => Promise<void> | void>,
  db: PerTestDb,
): void {
  cleanups.push(() => db.stop());
}

export async function expectAuthRejection(
  port: number,
  documentPath: string,
): Promise<ReturnType<typeof parseAuthRejectionWire>> {
  const doc = new Y.Doc();
  const provider = new HocuspocusProvider({
    token: JSON.stringify({ clientConnectionType: 'browser' }),
    url: `ws://127.0.0.1:${port}/collab`,
    name: documentPath,
    document: doc,
  });
  try {
    const reason = await new Promise<string>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`authenticationFailed did not fire for ${documentPath}`)),
        15_000,
      );
      provider.on('authenticationFailed', (payload: { reason: string }) => {
        clearTimeout(timer);
        resolve(payload.reason);
      });
      provider.on('synced', () => {
        clearTimeout(timer);
        reject(new Error(`connection to ${documentPath} was unexpectedly admitted`));
      });
    });
    return parseAuthRejectionWire(reason);
  } finally {
    provider.destroy();
    doc.destroy();
  }
}
