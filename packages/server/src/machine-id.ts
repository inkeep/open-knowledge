import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';
import {
  atomicTempPath,
  machineIdFilePath,
  readMachineId,
  readPublishedMachineId,
  withFileLockSync,
} from '@inkeep/openknowledge-core/server';
import {
  tracedLinkSync,
  tracedMkdirSync,
  tracedRenameSync,
  tracedRmSync,
  tracedWriteFileSync,
} from './fs-traced.ts';
import { getLogger } from './logger.ts';

export { machineIdFilePath } from '@inkeep/openknowledge-core/server';

const cachedMachineIds = new Map<string, string>();

function removeStagingFile(stagingPath: string): void {
  try {
    tracedRmSync(stagingPath, { force: true });
  } catch (err) {
    getLogger('machine-id').warn(
      { path: stagingPath, err },
      `Could not remove ${stagingPath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function publishMachineId(filePath: string, minted: string): string {
  tracedMkdirSync(dirname(filePath), { recursive: true });
  const stagingPath = atomicTempPath(filePath);
  try {
    tracedWriteFileSync(stagingPath, `${minted}\n`, { encoding: 'utf-8', mode: 0o600, flag: 'wx' });
    try {
      tracedLinkSync(stagingPath, filePath);
      return minted;
    } catch {}
    return withFileLockSync(`${filePath}.lock`, () => {
      const published = readPublishedMachineId(filePath);
      if (published !== null) return published;
      tracedRenameSync(stagingPath, filePath);
      return minted;
    });
  } finally {
    removeStagingFile(stagingPath);
  }
}

export function getMachineId(homedirOverride?: string): string {
  const filePath = machineIdFilePath(homedirOverride);
  const cached = homedirOverride === undefined ? cachedMachineIds.get(filePath) : undefined;
  if (cached !== undefined) return cached;

  const minted = randomUUID();
  let id: string;
  try {
    id = readMachineId(homedirOverride) ?? publishMachineId(filePath, minted);
  } catch (err) {
    id = minted;
    getLogger('machine-id').warn(
      { path: filePath, err },
      `Failed to persist ${filePath} — using an ephemeral per-process id; ` +
        `lock ownership checks will fail closed (collision) instead of recognizing this machine: ` +
        `${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (homedirOverride === undefined) cachedMachineIds.set(filePath, id);
  return id;
}
