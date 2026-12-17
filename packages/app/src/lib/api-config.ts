import { cloudAccountLinks, LocalIdentitySchema } from '@inkeep/openknowledge-core/config-api';
import type { BrainBootstrapSchema, BrainServer } from '@inkeep/openknowledge-core/public-api';
import type { PrincipalSuccess as Principal } from '@inkeep/openknowledge-core/schemas/api';
import { RuntimeProfileWireSchema } from '@inkeep/openknowledge-core/schemas/api';
import type { z } from 'zod';
import { brainEntryGeneration } from '@/cloud-web/brain-entry';
import { setCommentsAvailable } from '@/comments/provider';
import { parseAccountLinks } from './account-links';
import { bootstrapRequestPath } from './brain-bootstrap';
import {
  bindBrowserBrainPrincipal,
  bindPendingBrainPrincipal,
  getBrowserBrainId,
  getBrowserBrainPrincipal,
  isCloudHost,
  isDesktopPage,
  pinBrowserLocalBrainId,
  setBrowserBrainId,
  setBrowserBrainName,
  setControlPlaneLinks,
} from './brain-capabilities';
import { localBrainPrincipal, readCloudBrainPrincipal } from './brain-principal';
import {
  cloudCollaborationAddress,
  getBrainScope,
  getBrainScopeSignal,
  getShownBrain,
  registerBrainScopeReset,
  type ShownBrain,
  setBrainDataPath,
  shownCollaborationAddress,
} from './brain-scope';
import { readShownBrainServer } from './brain-server-facts';
import { reportBrainAccountChanged, reportPageAccountChanged } from './brain-session-ended';
import { getCollaborationLifecycle } from './collaboration-lifecycle';
import { getCollaborationLiveness } from './collaboration-liveness-runtime';
import { createConnectivityRetry } from './connectivity-retry';
import { configuredClients } from './data/clients/installed-clients';
import { takeEarlyBrainConfig } from './early-brain-data';
import { setServedSingleFile } from './local-single-file-host';
import { readOfflineBootstrap, saveOfflineBootstrap } from './offline-bootstrap';
import { rememberRouteBrain } from './offline-routes';
import { pageAccountId } from './page-account';
import type { PrincipalIdentity } from './principal-identity';
import { publicApiFetch } from './public-api-client';
import { setBrainRuntime } from './runtime-profile';
import {
  isAgentThreadCapabilityPending,
  setOpeningAgentThreads,
} from './server-capabilities-store';
import { setServerSkillMoves } from './server-skill-moves';

interface ApiConfig {
  collabUrl: string | null;
  previewUrl: string | null;
  port: number;
  singleFile: boolean;
}

export type FetchApiConfigResult =
  | { status: 'ok'; config: ApiConfig }
  | { status: 'absent' }
  | { status: 'error'; code: number | 'network' | 'invalid-body' | 'brain-importing' };

type PrincipalResult =
  | { status: 'ok'; principal: Principal }
  | { status: 'pending-brain'; principal: PrincipalIdentity }
  | { status: 'error'; code: number | 'network' | 'invalid-body' };

type ApplyResult =
  | { status: 'ok'; config: ApiConfig; principal: Principal | null }
  | { status: 'error'; code: number | 'network' | 'invalid-body' };

type LiveApiConfigResult = FetchApiConfigResult | { status: 'unreachable'; failure: string };

let offlineRefresh: ReturnType<typeof createConnectivityRetry> | null = null;

export type BrainBootstrap =
  | {
      readonly kind: 'pending';
      readonly projectId: string;
      readonly workspaceId: string;
      readonly projectName: string;
      readonly principal: PrincipalIdentity;
    }
  | {
      readonly kind: 'saved';
      readonly projectId: string;
      readonly config: Record<string, unknown>;
      readonly principal: Principal;
    };

let presentedBootstrap: { readonly bootstrap: BrainBootstrap; readonly confirmed: boolean } | null =
  null;

interface ReadyBrainRefresh {
  readonly retry: ReturnType<typeof createConnectivityRetry>;
  readonly controller: AbortController;
}

let readyBrainRefresh: ReadyBrainRefresh | null = null;

const SHARED_READ_REUSE_MS = 5_000;

interface SharedRead {
  readonly answer: Promise<FetchApiConfigResult>;
  answeredAt: number | null;
}

let sharedRead: SharedRead | null = null;

export function presentBrainBootstrap(brainId: string, bootstrap: BrainBootstrap | null): void {
  const current = presentedBootstrap;
  const left = bootstrap === null && current !== null && current.bootstrap.projectId === brainId;
  if (left && current.bootstrap.kind === 'saved') {
    if (current.confirmed) return;
    presentedBootstrap = { ...current, confirmed: true };
    startReadyBrainRefresh();
    return;
  }
  presentedBootstrap = bootstrap === null ? null : { bootstrap, confirmed: false };
  if (bootstrap !== null || left) sharedRead = null;
  if (bootstrap !== null) stopReadyBrainRefresh();
  if (left) startReadyBrainRefresh();
}

function startReadyBrainRefresh(): void {
  stopReadyBrainRefresh();
  const controller = new AbortController();
  const retry = createConnectivityRetry(() => readReadyBrainConfig(refresh));
  const refresh: ReadyBrainRefresh = { retry, controller };
  readyBrainRefresh = refresh;
  readReadyBrainConfig(refresh);
}

function readReadyBrainConfig(refresh: ReadyBrainRefresh): void {
  const current = () => readyBrainRefresh === refresh && !refresh.controller.signal.aborted;
  void fetchLiveApiConfig(refresh.controller.signal, 'keep-runtime').then(
    (result) => {
      if (!current()) return;
      if (result.status === 'ok') {
        stopReadyBrainRefresh();
        if (presentedBootstrap?.bootstrap.kind === 'saved') presentedBootstrap = null;
        return;
      }
      if (endedOnAccountChange(result, stopReadyBrainRefresh)) return;
      console.warn('[api-config] the ready brain did not answer its configuration', result);
      refresh.retry.failed();
    },
    (error: unknown) => {
      if (!current()) return;
      console.warn('[api-config] the ready brain configuration could not be read', error);
      refresh.retry.failed();
    },
  );
}

function endedOnAccountChange(result: LiveApiConfigResult, stop: () => void): boolean {
  if (result.status !== 'error' || result.code !== 409 || getBrowserBrainPrincipal() === null)
    return false;
  stop();
  reportBrainAccountChanged('project-config');
  return true;
}

function stopReadyBrainRefresh(): void {
  readyBrainRefresh?.controller.abort();
  readyBrainRefresh?.retry.dispose();
  readyBrainRefresh = null;
}

type CloudConfigShape = typeof BrainBootstrapSchema.shape;
type CloudConfigBody = { [K in keyof CloudConfigShape]: z.input<CloudConfigShape[K]> };
type DesktopOnlyConfigField = 'serverSkillMoves' | 'agentThreads';

function pendingBrainConfig({
  projectId: brainId,
  workspaceId,
  projectName: brainName,
}: Extract<BrainBootstrap, { readonly kind: 'pending' }>) {
  return {
    projectId: brainId,
    projectName: brainName.trim() === '' ? undefined : brainName,
    collabUrl: cloudCollaborationAddress(configuredClients().cloudServer, brainId),
    previewUrl: null,
    port: 0,
    singleFile: false,
    runtimeProfile: 'store-backed',
    searchProvider: 'sqlite-fts5',
    commentsProvider: 'sqlite-comments-v1',
    suspendHiddenCollaboration: true,
    collabLiveness: 'ping',
    account: cloudAccountLinks(workspaceId),
  } satisfies Omit<CloudConfigBody, DesktopOnlyConfigField | 'localIdentity'>;
}

type CloudBrainShown = Extract<ShownBrain, { readonly kind: 'cloud' }>;

function cloudBrainConfig(shown: CloudBrainShown, facts: BrainServer) {
  return {
    projectId: shown.brain.brainId,
    projectName: shown.name.trim() === '' ? undefined : shown.name,
    collabUrl: shownCollaborationAddress(),
    previewUrl: null,
    port: 0,
    singleFile: false,
    runtimeProfile: 'store-backed',
    searchProvider: facts.serves.search ? 'sqlite-fts5' : undefined,
    commentsProvider: facts.serves.comments ? 'sqlite-comments-v1' : undefined,
    suspendHiddenCollaboration: true,
    collabLiveness: facts.collaborationKeepAlive === 'ping' ? 'ping' : undefined,
    account: cloudAccountLinks(shown.brain.workspaceId),
    serverSkillMoves: facts.serves.skillMoves,
    agentThreads: facts.serves.agentThreads,
  } satisfies Omit<CloudConfigBody, 'localIdentity'>;
}

type ServerCapabilities = {
  readonly agentThreads: boolean | null;
  readonly serverSkillMoves: boolean;
  readonly commentsAvailable: boolean;
};

const DEFAULT_SERVER_CAPABILITIES: ServerCapabilities = {
  agentThreads: null,
  serverSkillMoves: false,
  commentsAvailable: false,
};

function readServerCapabilities(obj: Record<string, unknown>): ServerCapabilities | null {
  const { agentThreads, commentsProvider, searchProvider } = obj;
  if (agentThreads !== undefined && agentThreads !== null && typeof agentThreads !== 'boolean')
    return null;
  if (
    commentsProvider !== undefined &&
    commentsProvider !== null &&
    commentsProvider !== 'sqlite-comments-v1'
  )
    return null;
  if (
    searchProvider !== undefined &&
    searchProvider !== null &&
    searchProvider !== 'orama' &&
    searchProvider !== 'sqlite-fts5'
  )
    return null;
  return {
    agentThreads: agentThreads ?? null,
    serverSkillMoves: obj.serverSkillMoves === true,
    commentsAvailable: commentsProvider === 'sqlite-comments-v1',
  };
}

function applyServerCapabilities(capabilities: ServerCapabilities): void {
  setOpeningAgentThreads(capabilities.agentThreads);
  setServerSkillMoves(capabilities.serverSkillMoves);
  setCommentsAvailable(capabilities.commentsAvailable);
}

async function fetchEnteredApiConfig(signal?: AbortSignal): Promise<LiveApiConfigResult> {
  const presented = presentedBootstrap?.bootstrap;
  if (presented !== undefined) {
    const applied = await applyApiConfigBody(
      presented.kind === 'pending' ? pendingBrainConfig(presented) : presented.config,
      async () =>
        presented.kind === 'pending'
          ? { status: 'pending-brain', principal: presented.principal }
          : { status: 'ok', principal: presented.principal },
      'refuse',
    );
    return applied.status === 'ok' ? { status: 'ok', config: applied.config } : applied;
  }
  return fetchLiveApiConfig(signal);
}

export async function fetchApiConfig(signal?: AbortSignal): Promise<FetchApiConfigResult> {
  signal?.throwIfAborted();
  const readStartedAt = Date.now();
  const live = await fetchEnteredApiConfig(signal);
  if (live.status === 'unreachable') {
    const readMs = Date.now() - readStartedAt;
    const saved = await applyOfflineBootstrapSnapshot();
    console.warn(
      `[api-config] configuration read failed after ${readMs}ms (${live.failure}) — ${savedStartLabel(saved)}`,
    );
    if (saved.status !== 'ok') return { status: 'error', code: 'network' };
    scheduleOfflineBootstrapRefresh();
    return { status: 'ok', config: saved.config };
  }
  if (live.status === 'ok') stopOfflineBootstrapRefresh();
  return live;
}

function assertShownCloudBrain(shown: CloudBrainShown): void {
  const current = getShownBrain();
  if (
    current?.kind !== 'cloud' ||
    current.brain.brainId !== shown.brain.brainId ||
    current.brain.account.server !== shown.brain.account.server ||
    current.brain.account.accountId !== shown.brain.account.accountId
  )
    throw new DOMException('The shown brain changed.', 'AbortError');
}

async function readShownCloudBrainConfig(
  shown: CloudBrainShown,
  signal?: AbortSignal,
): Promise<LiveApiConfigResult> {
  let facts: BrainServer;
  try {
    facts = await readShownBrainServer(signal);
  } catch (error) {
    const { classifyPublicApiError } = await import('@inkeep/openknowledge-core/public-api');
    const failure = classifyPublicApiError(error);
    if (failure.kind === 'aborted') throw error;
    if (
      failure.kind === 'network' ||
      failure.kind === 'timeout' ||
      (failure.source === 'client' && failure.kind === 'internal')
    )
      return {
        status: 'unreachable',
        failure: `${failure.source} ${failure.kind}, ${thrownLabel(error)}`,
      };
    return { status: 'error', code: failure.status ?? 'network' };
  }
  signal?.throwIfAborted();
  assertShownCloudBrain(shown);
  const config = cloudBrainConfig(shown, facts);
  const applied = await applyApiConfigBody(
    config,
    async () => {
      const principal = await fetchPrincipal(config, signal);
      signal?.throwIfAborted();
      assertShownCloudBrain(shown);
      return principal;
    },
    'report',
  );
  if (applied.status !== 'ok') return applied;
  saveOfflineBootstrap(config, applied.principal);
  return { status: 'ok', config: applied.config };
}

function settlesBootstrap(result: FetchApiConfigResult): boolean {
  return result.status === 'absent' || (result.status === 'ok' && result.config.collabUrl !== null);
}

export function readSharedApiConfig(): Promise<FetchApiConfigResult> {
  if (
    sharedRead !== null &&
    (sharedRead.answeredAt === null || Date.now() - sharedRead.answeredAt < SHARED_READ_REUSE_MS)
  )
    return sharedRead.answer;
  const read: SharedRead = {
    answer: fetchApiConfig(getBrainScopeSignal()).then(
      (result) => {
        if (sharedRead !== read) return result;
        if (result.status === 'error' && isAgentThreadCapabilityPending())
          setOpeningAgentThreads(null);
        if (settlesBootstrap(result)) read.answeredAt = Date.now();
        else sharedRead = null;
        return result;
      },
      (error: unknown) => {
        if (sharedRead === read) sharedRead = null;
        throw error;
      },
    ),
    answeredAt: null,
  };
  sharedRead = read;
  return read.answer;
}

async function fetchLiveApiConfig(
  signal?: AbortSignal,
  absent: 'clear-runtime' | 'keep-runtime' = 'clear-runtime',
): Promise<LiveApiConfigResult> {
  const shown = getShownBrain();
  if (shown?.kind === 'cloud' && isDesktopPage()) return readShownCloudBrainConfig(shown, signal);
  return readLiveApiConfig(signal, absent);
}

async function readLiveApiConfig(
  signal: AbortSignal | undefined,
  absent: 'clear-runtime' | 'keep-runtime',
): Promise<LiveApiConfigResult> {
  const shown = getShownBrain();
  const brainId = shown?.kind === 'cloud' ? shown.brain.brainId : null;
  let permissionGeneration = brainEntryGeneration();
  const openingPrincipal =
    brainId !== null && brainId === getBrowserBrainId() && getBrowserBrainPrincipal() === null
      ? fetchCloudPrincipal(signal)
      : undefined;
  openingPrincipal?.catch(() => undefined);
  let res: Response;
  try {
    const early = await takeEarlyBrainConfig(getBrowserBrainId(), signal);
    signal?.throwIfAborted();
    res =
      early ??
      (await publicApiFetch('project')(bootstrapRequestPath(), {
        signal,
        headers: { Accept: 'application/json' },
      }));
  } catch (err) {
    if ((err as { name?: string }).name === 'AbortError') throw err;
    return { status: 'unreachable', failure: thrownLabel(err) };
  }
  if (res.status === 404 || res.status === 501) {
    if (absent === 'keep-runtime') return { status: 'error', code: res.status };
    getCollaborationLifecycle().setEnabled(false);
    getCollaborationLiveness().setMode(null);
    setBrainRuntime(false);
    applyServerCapabilities(DEFAULT_SERVER_CAPABILITIES);
    setControlPlaneLinks(null);
    setBrowserBrainId(null);
    return { status: 'absent' };
  }
  if (!res.ok) {
    if (res.status === 503 && (await answeredErrorCode(res)) === 'BRAIN_IMPORTING')
      return { status: 'error', code: 'brain-importing' };
    return { status: 'error', code: res.status };
  }
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    return { status: 'error', code: 'invalid-body' };
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    return { status: 'error', code: 'invalid-body' };
  }
  const obj = body as Record<string, unknown>;
  signal?.throwIfAborted();
  if (openingPrincipal !== undefined && obj.projectId !== brainId)
    return { status: 'error', code: 'invalid-body' };
  const applied = await applyApiConfigBody(
    obj,
    async () => {
      if (openingPrincipal === undefined) return fetchPrincipal(obj, signal);
      let result = await openingPrincipal;
      while (permissionGeneration !== brainEntryGeneration()) {
        permissionGeneration = brainEntryGeneration();
        result = await fetchCloudPrincipal(signal);
      }
      return result;
    },
    'report',
  );
  if (applied.status !== 'ok') return applied;
  if (typeof obj.projectId === 'string') {
    saveOfflineBootstrap(obj, applied.principal);
    rememberShownRoute(applied.principal);
  }
  return { status: 'ok', config: applied.config };
}

function thrownLabel(err: unknown): string {
  return err instanceof Error ? `${err.name}: ${err.message}` : String(err);
}

function rememberShownRoute(principal: Principal | null): void {
  const shown = getShownBrain();
  const { brainPath } = getBrainScope();
  if (isDesktopPage() || shown?.kind !== 'cloud' || brainPath === null) return;
  if (principal?.id !== shown.brain.account.accountId) return;
  rememberRouteBrain(brainPath, shown.brain);
}

async function answeredErrorCode(res: Response): Promise<unknown> {
  const body: unknown = await res.json().catch(() => null);
  return typeof body === 'object' && body !== null && 'code' in body ? body.code : undefined;
}

async function fetchPrincipal(
  config: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<PrincipalResult> {
  if (!isCloudHost()) {
    const identity = LocalIdentitySchema.safeParse(config.localIdentity);
    if (!identity.success) return { status: 'error', code: 'invalid-body' };
    return { status: 'ok', principal: localBrainPrincipal(identity.data) };
  }
  return fetchCloudPrincipal(signal);
}

async function fetchCloudPrincipal(signal?: AbortSignal): Promise<PrincipalResult> {
  try {
    const principal = await readCloudBrainPrincipal(signal);
    signal?.throwIfAborted();
    if (principal === null) return { status: 'error', code: 'invalid-body' };
    return { status: 'ok', principal };
  } catch (error) {
    if (signal?.aborted) throw error;
    const { classifyPublicApiError } = await import('@inkeep/openknowledge-core/public-api');
    const failure = classifyPublicApiError(error);
    return {
      status: 'error',
      code: failure.status ?? (failure.kind === 'malformed-response' ? 'invalid-body' : 'network'),
    };
  }
}

type SavedStart =
  | { status: 'ok'; config: ApiConfig }
  | { status: 'unsaved' }
  | { status: 'refused'; code: number | 'network' | 'invalid-body' };

function savedStartLabel(saved: SavedStart): string {
  switch (saved.status) {
    case 'ok':
      return 'starting from the saved configuration';
    case 'unsaved':
      return 'no saved configuration to start from';
    case 'refused':
      return `saved configuration refused (${saved.code}), nothing to start from`;
  }
}

async function applyOfflineBootstrapSnapshot(): Promise<SavedStart> {
  const snapshot = readOfflineBootstrap();
  if (snapshot === null) return { status: 'unsaved' };
  const cachedPrincipal = snapshot.principal;
  const applied = await applyApiConfigBody(
    snapshot.config,
    async () =>
      cachedPrincipal === null
        ? { status: 'error', code: 'network' }
        : { status: 'ok', principal: cachedPrincipal },
    'refuse',
  );
  if (applied.status !== 'ok') return { status: 'refused', code: applied.code };
  return { status: 'ok', config: applied.config };
}

function scheduleOfflineBootstrapRefresh(): void {
  if (offlineRefresh !== null) {
    offlineRefresh.failed();
    return;
  }
  const refresh = createConnectivityRetry(() => {
    void fetchLiveApiConfig().then(
      (result) => {
        if (offlineRefresh !== refresh) return;
        if (result.status === 'ok' || result.status === 'absent') {
          stopOfflineBootstrapRefresh();
          return;
        }
        if (endedOnAccountChange(result, stopOfflineBootstrapRefresh)) return;
        refresh.failed();
      },
      () => {
        if (offlineRefresh === refresh) refresh.failed();
      },
    );
  });
  offlineRefresh = refresh;
  refresh.failed();
}

function stopOfflineBootstrapRefresh(): void {
  offlineRefresh?.dispose();
  offlineRefresh = null;
}

function namesAnotherPageAccount(principal: PrincipalIdentity): boolean {
  const account = pageAccountId();
  return account !== null && account !== principal.id;
}

async function applyApiConfigBody(
  obj: Record<string, unknown>,
  loadPrincipal: () => Promise<PrincipalResult>,
  anotherPageAccount: 'report' | 'refuse',
): Promise<ApplyResult> {
  if (
    obj.suspendHiddenCollaboration !== undefined &&
    typeof obj.suspendHiddenCollaboration !== 'boolean'
  ) {
    return { status: 'error', code: 'invalid-body' };
  }
  if (
    obj.collabLiveness !== undefined &&
    obj.collabLiveness !== null &&
    obj.collabLiveness !== 'ping'
  ) {
    return { status: 'error', code: 'invalid-body' };
  }
  const runtimeProfile =
    obj.runtimeProfile === undefined
      ? undefined
      : RuntimeProfileWireSchema.safeParse(obj.runtimeProfile);
  if (runtimeProfile !== undefined && !runtimeProfile.success) {
    return { status: 'error', code: 'invalid-body' };
  }
  const capabilities = readServerCapabilities(obj);
  if (capabilities === null) {
    return { status: 'error', code: 'invalid-body' };
  }
  if (obj.projectId !== undefined && obj.projectId !== null && typeof obj.projectId !== 'string') {
    return { status: 'error', code: 'invalid-body' };
  }
  if (
    obj.projectName !== undefined &&
    obj.projectName !== null &&
    (typeof obj.projectName !== 'string' || obj.projectName.trim().length === 0)
  ) {
    return { status: 'error', code: 'invalid-body' };
  }
  setBrowserBrainId(typeof obj.projectId === 'string' ? obj.projectId : null);
  if (typeof obj.projectId === 'string' && obj.singleFile !== true)
    pinBrowserLocalBrainId(obj.projectId);
  if (getBrainScope().brainPath !== null && typeof obj.projectId === 'string')
    setBrainDataPath(obj.projectId);
  let principal: Principal | null = null;
  if (typeof obj.projectId === 'string') {
    const loaded = await loadPrincipal();
    if (loaded.status === 'error') return loaded;
    if (namesAnotherPageAccount(loaded.principal)) {
      if (anotherPageAccount === 'report') reportPageAccountChanged('project-account');
      return { status: 'error', code: 409 };
    }
    const bound =
      loaded.status === 'ok'
        ? bindBrowserBrainPrincipal(loaded.principal)
        : bindPendingBrainPrincipal(loaded.principal);
    if (!bound) return { status: 'error', code: 409 };
    principal = loaded.status === 'ok' ? loaded.principal : null;
  }
  setBrowserBrainName(typeof obj.projectName === 'string' ? obj.projectName : null);
  setServedSingleFile(obj.singleFile === true);
  getCollaborationLifecycle().setEnabled(obj.suspendHiddenCollaboration === true);
  getCollaborationLiveness().setMode(obj.collabLiveness === 'ping' ? 'ping' : null);
  setBrainRuntime(runtimeProfile !== undefined);
  applyServerCapabilities(capabilities);
  setControlPlaneLinks(parseAccountLinks(obj.account));
  return {
    status: 'ok',
    principal,
    config: {
      collabUrl: typeof obj.collabUrl === 'string' ? obj.collabUrl : null,
      previewUrl: typeof obj.previewUrl === 'string' ? obj.previewUrl : null,
      port: typeof obj.port === 'number' ? obj.port : 0,
      singleFile: obj.singleFile === true,
    },
  };
}

registerBrainScopeReset(() => {
  stopOfflineBootstrapRefresh();
  stopReadyBrainRefresh();
  presentedBootstrap = null;
  sharedRead = null;
});
