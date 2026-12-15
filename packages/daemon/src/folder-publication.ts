import { randomUUID } from 'node:crypto';
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainOpenRefusalCode } from '@inkeep/openknowledge-core';
import { publishFile } from '@inkeep/openknowledge-native-config';
import { tracedRename, tracedRm, tracedWriteFile } from '@inkeep/openknowledge-server/fs-traced';
import { isErrno } from './errno.ts';

export const NO_REPLACE_PUBLICATION_UNSUPPORTED = 'no-replace-publication-unsupported';

export function refusesNoReplacePublication(error: unknown): error is Error {
  return error instanceof Error && isErrno(error, NO_REPLACE_PUBLICATION_UNSUPPORTED);
}

export class UnsupportedBrainFilesystemError extends Error {
  readonly code = 'unsupported-project-filesystem' satisfies BrainOpenRefusalCode;
  readonly path: string;

  constructor(folder: string, directory: string, cause: Error) {
    super(
      `OpenKnowledge did not open ${folder} because the drive that holds ${directory} cannot add a file without risking replacing another (${cause.message}): it supports neither hard links nor renames that refuse to replace. On Linux, exFAT and FAT32 drives work, but FUSE mounts without hard links do not; on macOS, exFAT and FAT drives do not. Move ${folder} to a drive formatted as APFS, ext4 or NTFS, then open it again.`,
      { cause },
    );
    this.name = 'UnsupportedBrainFilesystemError';
    this.path = folder;
  }
}

export async function probeContentFolderPublication(folder: string): Promise<void> {
  const prefix = join(folder, `.ok-publication-${randomUUID()}`);
  const source = `${prefix}.tmp`;
  const target = `${prefix}.probe.tmp`;
  try {
    await tracedWriteFile(source, '', { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (isErrno(error, 'EROFS') || isErrno(error, 'EACCES') || isErrno(error, 'EPERM')) return;
    if (!isErrno(error, 'EEXIST')) await tracedRm(source, { force: true });
    throw error;
  }
  try {
    const staged = lstatSync(source, { bigint: true });
    try {
      await tracedRename(source, target, async () => {
        publishFile(source, target, false);
      });
    } catch (error) {
      if (!refusesNoReplacePublication(error)) throw error;
      throw new UnsupportedBrainFilesystemError(folder, folder, error);
    } finally {
      const published = lstatSync(target, { bigint: true, throwIfNoEntry: false });
      if (published?.dev === staged.dev && published.ino === staged.ino)
        await tracedRm(target, { force: true });
    }
  } finally {
    await tracedRm(source, { force: true });
  }
}
