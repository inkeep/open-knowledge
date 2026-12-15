import type { BigIntStats } from 'node:fs';
import { lstat, open, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import { atomicTempPath } from '@inkeep/openknowledge-core/server';
import { createNewFile } from '@inkeep/openknowledge-native-config';
import { ensureDirectoryInRoot } from './binding-safety/root-directory.ts';
import type { SafetyPermit } from './binding-safety/safety-model.ts';
import { isErrno, isMissingEntry } from './errno.ts';
import { fileIdOf } from './file-id.ts';
import { getDaemonLogger } from './logger.ts';
import type { FileObservation } from './publication.ts';
import type { StagingCopies } from './staging-copies.ts';

type DownloadResult =
  | { readonly kind: 'occupied' }
  | { readonly kind: 'created'; readonly file: FileObservation | null };

export async function downloadDocument(
  destination: string,
  cloudBytes: Uint8Array,
  staging: StagingCopies,
  boundFolder: string,
  permit: SafetyPermit,
): Promise<DownloadResult> {
  try {
    await lstat(destination);
    return { kind: 'occupied' };
  } catch (error) {
    if (!isErrno(error, 'ENOENT')) throw error;
  }
  await ensureDirectoryInRoot(permit, boundFolder, dirname(destination));
  const stage = atomicTempPath(destination);
  staging.begin(stage);
  let identity: BigIntStats | undefined;
  let occupiedStage = false;
  let outcome: { result: DownloadResult } | { error: unknown };
  try {
    const handle = await permit
      .cross(() => open(stage, 'wx', 0o600))
      .catch((error: unknown) => {
        occupiedStage = isErrno(error, 'EEXIST');
        throw error;
      });
    try {
      identity = await handle.stat({ bigint: true });
      staging.created(stage, fileIdOf(identity));
      await permit.cross(() => handle.writeFile(cloudBytes));
      await permit.cross(() => handle.sync());
    } catch (error) {
      try {
        await handle.close();
      } catch (closeError) {
        getDaemonLogger('document-download').warn(
          { err: closeError },
          'Could not close the staged document download',
        );
      }
      throw error;
    }
    await handle.close();
    const staged = await lstat(stage, { bigint: true });
    if (!staged.isFile() || staged.dev !== identity.dev || staged.ino !== identity.ino)
      throw new Error('Staged document was replaced before publication');
    if (!permit.cross(() => createNewFile(stage, destination)))
      outcome = { result: { kind: 'occupied' } };
    else {
      let placed: BigIntStats | null;
      try {
        placed = await lstat(destination, { bigint: true });
      } catch (error) {
        if (!isErrno(error, 'ENOENT')) throw error;
        placed = null;
      }
      let file: FileObservation | null = null;
      if (
        placed?.isFile() &&
        placed.dev === staged.dev &&
        placed.ino === staged.ino &&
        placed.size === staged.size &&
        placed.mtimeNs === staged.mtimeNs
      )
        file = {
          fileIdentity: `${placed.dev}:${placed.ino}`,
          size: Number(placed.size),
          mtimeNs: String(placed.mtimeNs),
          ctimeNs: String(placed.ctimeNs),
        };
      outcome = { result: { kind: 'created', file } };
    }
  } catch (error) {
    outcome = { error };
  }
  try {
    if (!occupiedStage) {
      const remaining = await lstat(stage, { bigint: true });
      if (identity === undefined) throw new Error('Staged document identity is unavailable');
      if (remaining.isFile() && remaining.dev === identity.dev && remaining.ino === identity.ino)
        await unlink(stage);
    }
    staging.end(stage);
  } catch (error) {
    if (isMissingEntry(error)) staging.end(stage);
    else {
      getDaemonLogger('document-download').warn(
        { err: error },
        'Could not remove the staged document download',
      );
      if (!('error' in outcome)) throw error;
    }
  }
  if ('error' in outcome) throw outcome.error;
  return outcome.result;
}
