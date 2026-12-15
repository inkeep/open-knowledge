import {
  acquireProcessLock,
  type LockKind,
  liveProcessLockFromText,
  markProcessLockDraining,
  ProcessLockCollisionError,
  type ProcessLockMetadata,
  readProcessLock,
  releaseProcessLock,
  retainProcessLock,
  updateProcessLockPort,
  waitForProcessLockDrain,
} from './process-lock.ts';

export type ServerLockMetadata = ProcessLockMetadata;

export class ServerLockCollisionError extends ProcessLockCollisionError {
  constructor(existing: ServerLockMetadata, lockPath: string) {
    super(existing, lockPath, 'server');
    this.name = 'ServerLockCollisionError';
  }
}

export function stopProcessCommand(pid: number | readonly number[]): string {
  const pids = typeof pid === 'number' ? [pid] : pid;
  return process.platform === 'win32'
    ? `taskkill /F ${pids.map((each) => `/PID ${each}`).join(' ')}`
    : `kill ${pids.join(' ')}`;
}

export function acquireServerLock(
  lockDir: string,
  init: {
    port: number;
    url?: string;
    readonly brainId?: string;
    worktreeRoot: string;
    kind?: LockKind;
    parentPid?: number;
    capabilities?: string[];
  },
): string {
  try {
    const handle = acquireProcessLock({ lockName: 'server', lockDir, metadata: init });
    return handle.lockPath;
  } catch (err) {
    if (err instanceof ProcessLockCollisionError && err.lockName === 'server') {
      throw new ServerLockCollisionError(err.existing, err.lockPath);
    }
    throw err;
  }
}

export function updateServerLockPort(lockDir: string, port: number, url?: string): void {
  updateProcessLockPort({ lockName: 'server', lockDir, port, url });
}

export function readServerLock(lockDir: string): ServerLockMetadata | null {
  return readProcessLock({ lockName: 'server', lockDir });
}

export function liveServerLockFromText(text: string): ServerLockMetadata | null {
  return liveProcessLockFromText(text);
}

export { serverLockClaimed } from './process-lock.ts';

export function lockAdvertisesUi(lock: Pick<ServerLockMetadata, 'capabilities'>): boolean {
  return !Array.isArray(lock.capabilities) || lock.capabilities.includes('ui');
}

export const V1_BRAIN_FAMILIES_CAPABILITY = 'v1-brain-families';

export function lockServesV1BrainFamilies(lock: Pick<ServerLockMetadata, 'capabilities'>): boolean {
  return (
    Array.isArray(lock.capabilities) && lock.capabilities.includes(V1_BRAIN_FAMILIES_CAPABILITY)
  );
}

export function releaseServerLock(lockDir: string, opts?: { deferUnlinkToExit?: boolean }): void {
  releaseProcessLock({ lockName: 'server', lockDir, ...opts });
}

export function retainServerLock(lockDir: string): () => void {
  return retainProcessLock({ lockName: 'server', lockDir });
}

export function markServerLockDraining(lockDir: string): void {
  markProcessLockDraining({ lockName: 'server', lockDir });
}

export function waitForServerLockDrain(
  lockDir: string,
  opts?: { timeoutMs?: number; pollIntervalMs?: number },
): Promise<'no-drain' | 'released' | 'timeout'> {
  return waitForProcessLockDrain({ lockName: 'server', lockDir, ...opts });
}
