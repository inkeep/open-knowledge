import type { BrainServerStatus } from '@inkeep/openknowledge-core/public-api';
import { ALL_FILE_OPS_CAPABILITIES } from '@inkeep/openknowledge-core/schemas/api';
import { brainServerUploadLimits } from '@inkeep/openknowledge-core/uploads';
import type { ProviderPool } from '../editor/provider-pool';
import { isCloudHost, isDesktopPage } from './brain-capabilities';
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
  readServerStatus,
  type ServerRead,
  settleServerRead,
  takeOpeningServerStatus,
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

type ServerInfoOutcome = ServerRead<unknown>['outcome'];

export function refreshServerInfo(
  pool: ProviderPool,
  signal?: AbortSignal,
): Promise<ServerInfoOutcome> {
  return applyServerInfoRead(pool, () => readServerStatus(signal), signal);
}

async function applyServerInfoRead(
  pool: ProviderPool,
  readStatus: () => Promise<ServerRead<BrainServerStatus>>,
  signal?: AbortSignal,
): Promise<ServerInfoOutcome> {
  const reportSkillsRevision = startServerSkillsRevisionRead();
  let skillsRevision: string | undefined;
  try {
    const applied = await applyShownBrainServer(pool, readStatus, signal);
    if (signal?.aborted) return 'stopped';
    if (applied.outcome === 'answered')
      skillsRevision = applied.answer?.skillsRevision ?? undefined;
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
  retryDelaysMs: readonly [number, ...number[]] = SERVER_INFO_RETRY_DELAYS_MS,
): () => void {
  const stopController = new AbortController();
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  const attempt = (failures: number): void => {
    const readStatus =
      failures === 0 ? takeOpeningServerStatus : () => readServerStatus(stopController.signal);
    void applyServerInfoRead(pool, readStatus, stopController.signal).then((outcome) => {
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

function applyLiveServerValues(pool: ProviderPool, status: BrainServerStatus): void {
  setRebuildBackup(status.rebuildBackup ?? undefined);
  setFolderSync(status.folderSync ?? undefined);
  const decoded: Record<string, Uint8Array> = {};
  for (const [documentPath, svBase64] of Object.entries(status.savedStateVectors)) {
    try {
      decoded[documentPath] = base64ToBytes(svBase64);
    } catch {}
  }
  pool.observeDiskAckBatch(decoded);
}

async function applyShownBrainServer(
  pool: ProviderPool,
  readStatus: () => Promise<ServerRead<BrainServerStatus>>,
  signal?: AbortSignal,
): Promise<ServerRead<BrainServerStatus | null>> {
  const onDesktop = isDesktopPage();
  const [server, status] = await Promise.all([
    settleServerRead(() => readShownBrainServer(signal), signal),
    onDesktop && getShownBrain()?.kind === 'cloud' ? null : readStatus(),
  ]);
  if (signal?.aborted) return { outcome: 'stopped' };
  for (const read of [server, status])
    if (read !== null && 'problem' in read) console.warn(JSON.stringify(read.problem));
  if (server.outcome !== 'answered') return server;
  if (!onDesktop && status !== null && status.outcome !== 'answered') return status;
  const live = status?.outcome === 'answered' ? status.answer : null;
  const notices = onDesktop ? null : live;
  const { answer: facts } = server;
  const editorOpenByteLimit = facts.editorOpenByteLimit ?? null;
  pool.setExpectedServerInstanceId(facts.serverInstanceId);
  pool.setRecoveryDocumentCreation({ editorOpenByteLimit });
  setServerInstanceId(facts.serverInstanceId);
  observeServerVersion({
    runtimeVersion: facts.runtimeVersion,
    protocolVersion: facts.protocolVersion,
  });
  setStoreOwnsDocIdentity(true);
  setFileOpsCapabilities({ ...ALL_FILE_OPS_CAPABILITIES, upload: facts.serves.uploads });
  setUploadLimits(
    facts.uploadLimits === null ? undefined : brainServerUploadLimits(facts.uploadLimits),
  );
  setContentTrashRetentionDays(
    onDesktop || !isCloudHost() ? (facts.trashRetentionDays ?? undefined) : undefined,
  );
  setDeleteUndo(facts.serves.deleteUndo);
  setLegacyConflictRecords(notices?.legacyConflictRecords === true);
  setSetAsideBrainDatabase(notices?.setAsideBrainDatabase ?? undefined);
  setEarlierBrainDatabases(
    notices?.earlierBrainDatabases.length ? notices.earlierBrainDatabases : undefined,
  );
  setAdvertisedServerCapabilities({
    ...(onDesktop || live === null ? {} : { brainCapabilities: { localFs: live.localFiles } }),
    linkGraph: facts.serves.linkGraph,
    agentThreads: facts.serves.agentThreads,
    search: { query: facts.serves.search },
  });
  setBrainRuntime(true);
  setObservedProtocolVersion(facts.protocolVersion);
  if (live !== null) applyLiveServerValues(pool, live);
  return { outcome: 'answered', answer: live };
}
