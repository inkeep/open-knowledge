import { type BrainServer, classifyPublicApiError } from '@inkeep/openknowledge-core/public-api';
import {
  ALL_FILE_OPS_CAPABILITIES,
  type ServerInfoSuccess,
} from '@inkeep/openknowledge-core/schemas/api';
import { brainServerUploadLimits } from '@inkeep/openknowledge-core/uploads';
import type { ProviderPool } from '../editor/provider-pool';
import { isDesktopPage } from './brain-capabilities';
import { getShownBrain } from './brain-scope';
import { readShownBrainServer } from './brain-server-facts';
import { setContentTrashRetentionDays, setDeleteUndo } from './content-trash';
import { setStoreOwnsDocIdentity } from './doc-identity-capability-store';
import { setFileOpsCapabilities } from './file-ops-capability-store';
import { setFolderSync } from './folder-sync-store';
import { setLegacyConflictRecords } from './legacy-conflict-notice';
import {
  setEarlierBrainDatabases,
  setRebuildBackup,
  setSetAsideBrainDatabase,
} from './local-host-upgrade-notices';
import {
  presentedPendingBrain,
  subscribePresentedPendingBrain,
} from './pending-brain-presentation';
import { setBrainRuntime } from './runtime-profile';
import {
  markServerInfoFailed,
  markServerInfoRefused,
  setAdvertisedServerCapabilities,
} from './server-capabilities-store';
import {
  readServerInfo,
  type ServerInfoRead,
  statusMayClearByWaiting,
  takeOpeningServerInfo,
  warnServerInfoProblem,
} from './server-info-read';
import { setServerInstanceId } from './server-instance-store';
import { setObservedProtocolVersion } from './server-protocol-store';
import { startServerSkillsRevisionRead } from './server-skills-revision';
import { observeServerVersion } from './server-version-store';
import { setUploadLimits } from './upload-limits-store';

export function createSyncedReconnectGate(onReconnect: () => void): () => void {
  let hadFirstSynced = false;
  return () => {
    if (hadFirstSynced) {
      onReconnect();
    } else {
      hadFirstSynced = true;
    }
  };
}

function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

type ServerInfoReadOutcome = ServerInfoRead['outcome'];

type AppliedServerInfo =
  | { readonly outcome: 'answered'; readonly info: ServerInfoSuccess | null }
  | { readonly outcome: Exclude<ServerInfoReadOutcome, 'answered'> };

export function refreshServerInfo(
  pool: ProviderPool,
  baseUrl = '',
  signal?: AbortSignal,
): Promise<ServerInfoReadOutcome> {
  return applyServerInfoRead(pool, () => readServerInfo(baseUrl, signal), signal);
}

async function applyServerInfoRead(
  pool: ProviderPool,
  readInfo: () => Promise<ServerInfoRead>,
  signal?: AbortSignal,
): Promise<ServerInfoReadOutcome> {
  const reportSkillsRevision = startServerSkillsRevisionRead();
  let skillsRevision: string | undefined;
  try {
    const applied: AppliedServerInfo = isDesktopPage()
      ? await applyShownBrainServer(pool, readInfo, signal)
      : applyServerInfo(pool, await readInfo(), signal);
    if (signal?.aborted) return 'stopped';
    if (applied.outcome === 'answered') skillsRevision = applied.info?.skillsRevision;
    else markServerInfoFailed();
    return applied.outcome;
  } finally {
    if (signal?.aborted !== true) reportSkillsRevision(skillsRevision);
  }
}

const SERVER_INFO_RETRY_DELAYS_MS: readonly [number, ...number[]] = [
  1_000, 2_000, 4_000, 8_000, 15_000,
];

export function startServerInfoRefresh(
  pool: ProviderPool,
  baseUrl = '',
  retryDelaysMs: readonly [number, ...number[]] = SERVER_INFO_RETRY_DELAYS_MS,
): () => void {
  const stopController = new AbortController();
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  const attempt = (failures: number): void => {
    const readInfo =
      failures === 0
        ? () => takeOpeningServerInfo(baseUrl)
        : () => readServerInfo(baseUrl, stopController.signal);
    void applyServerInfoRead(pool, readInfo, stopController.signal).then((outcome) => {
      if (stopController.signal.aborted) return;
      if (outcome === 'rejected') markServerInfoRefused();
      if (outcome !== 'unavailable') return;
      const delay = retryDelaysMs[Math.min(failures, retryDelaysMs.length - 1)];
      retryTimer = setTimeout(() => attempt(failures + 1), delay);
    });
  };
  let stopWaiting = (): void => {};
  if (presentedPendingBrain() === null) attempt(0);
  else
    stopWaiting = subscribePresentedPendingBrain(() => {
      if (presentedPendingBrain() !== null) return;
      stopWaiting();
      attempt(0);
    });
  return () => {
    stopWaiting();
    stopController.abort();
    clearTimeout(retryTimer);
  };
}

function warnServerInfoUnavailable(
  reason: 'timeout' | 'network' | 'http',
  status: number | null = null,
): void {
  warnServerInfoProblem({ event: 'ok-server-info-unavailable', reason, status });
}

function applyServerInfo(
  pool: ProviderPool,
  read: ServerInfoRead,
  signal?: AbortSignal,
): ServerInfoRead {
  if (signal?.aborted) return { outcome: 'stopped' };
  if (read.outcome === 'stopped') return read;
  if (read.outcome !== 'answered') {
    warnServerInfoProblem(read.problem);
    return read;
  }
  applyServerFacts(pool, read.info);
  applyLiveServerValues(pool, read.info);
  return read;
}

function applyServerFacts(pool: ProviderPool, info: ServerInfoSuccess): void {
  pool.setExpectedServerInstanceId(info.serverInstanceId);
  pool.setRecoveryDocumentCreation(info.documentCreation);
  setServerInstanceId(info.serverInstanceId);
  observeServerVersion({
    runtimeVersion: info.runtimeVersion ?? null,
    protocolVersion: info.protocolVersion ?? null,
  });

  const storeOwnsDocIdentity = info.storeOwnsDocIdentity === true;
  setStoreOwnsDocIdentity(storeOwnsDocIdentity);
  setFileOpsCapabilities(info.fileOps, storeOwnsDocIdentity);
  setUploadLimits(info.uploadLimits);
  setContentTrashRetentionDays(info.contentTrash?.retentionDays);
  setDeleteUndo(info.deleteUndo === true);
  setLegacyConflictRecords(info.legacyConflictRecords === true);
  setSetAsideBrainDatabase(info.setAsideBrainDatabase ?? info.setAsideProjectDatabase);
  setEarlierBrainDatabases(info.earlierBrainDatabases ?? info.earlierProjectDatabases);
  setAdvertisedServerCapabilities({
    brainCapabilities: info.brainCapabilities,
    linkGraph: info.linkGraph,
    agentThreads: info.agentThreads,
    search: info.search,
  });
  setBrainRuntime(info.runtimeProfile !== undefined);
  setObservedProtocolVersion(info.protocolVersion);
}

function applyLiveServerValues(pool: ProviderPool, info: ServerInfoSuccess): void {
  setRebuildBackup(info.rebuildBackup);
  setFolderSync(info.folderSync);
  if (info.currentDiskAckSVs !== undefined) {
    const decoded: Record<string, Uint8Array> = {};
    for (const [docName, svBase64] of Object.entries(info.currentDiskAckSVs)) {
      try {
        decoded[docName] = base64ToBytes(svBase64);
      } catch {}
    }
    pool.observeDiskAckBatch(decoded);
  }
}

async function readShownServerFacts(
  signal: AbortSignal | undefined,
): Promise<
  { readonly facts: BrainServer } | { readonly outcome: 'unavailable' | 'rejected' | 'stopped' }
> {
  try {
    return { facts: await readShownBrainServer(signal) };
  } catch (error) {
    if (signal?.aborted) return { outcome: 'stopped' };
    const failure = classifyPublicApiError(error);
    if (failure.source === 'api') {
      warnServerInfoUnavailable('http', failure.status);
      return { outcome: statusMayClearByWaiting(failure.status) ? 'unavailable' : 'rejected' };
    }
    warnServerInfoUnavailable(failure.kind === 'timeout' ? 'timeout' : 'network');
    return { outcome: 'unavailable' };
  }
}

async function readLiveServerValues(
  readInfo: () => Promise<ServerInfoRead>,
): Promise<ServerInfoSuccess | null> {
  const answer = await readInfo();
  if (answer.outcome === 'answered') return answer.info;
  if (answer.outcome !== 'stopped')
    console.warn('[server-info] the brain server live values read failed', answer.problem);
  return null;
}

async function applyShownBrainServer(
  pool: ProviderPool,
  readInfo: () => Promise<ServerInfoRead>,
  signal?: AbortSignal,
): Promise<AppliedServerInfo> {
  const read = await readShownServerFacts(signal);
  if ('outcome' in read) return read;
  const { facts } = read;
  const shown = getShownBrain();
  const live =
    shown?.kind === 'local' || shown?.kind === 'lone-file'
      ? await readLiveServerValues(readInfo)
      : null;
  if (signal?.aborted) return { outcome: 'stopped' };
  const editorOpenByteLimit = facts.editorOpenByteLimit ?? null;
  pool.setExpectedServerInstanceId(facts.serverInstanceId);
  pool.setRecoveryDocumentCreation({ initialContent: true, editorOpenByteLimit });
  setServerInstanceId(facts.serverInstanceId);
  observeServerVersion({
    runtimeVersion: facts.runtimeVersion,
    protocolVersion: facts.protocolVersion,
  });
  setStoreOwnsDocIdentity(true);
  setFileOpsCapabilities({ ...ALL_FILE_OPS_CAPABILITIES, upload: facts.serves.uploads }, true);
  setUploadLimits(
    facts.uploadLimits === null ? undefined : brainServerUploadLimits(facts.uploadLimits),
  );
  setContentTrashRetentionDays(facts.trashRetentionDays ?? undefined);
  setDeleteUndo(facts.serves.deleteUndo);
  setLegacyConflictRecords(false);
  setSetAsideBrainDatabase(undefined);
  setEarlierBrainDatabases(undefined);
  setAdvertisedServerCapabilities({
    linkGraph: facts.serves.linkGraph,
    agentThreads: facts.serves.agentThreads,
    search: { query: facts.serves.search },
  });
  setBrainRuntime(true);
  setObservedProtocolVersion(facts.protocolVersion);
  if (live !== null) applyLiveServerValues(pool, live);
  return { outcome: 'answered', info: live };
}
