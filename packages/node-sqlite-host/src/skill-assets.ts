import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, lstatSync } from 'node:fs';
import { join, posix, relative } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { isReservedBrainStatePath } from '@inkeep/openknowledge-core';
import { cloudStateDirectoryMode } from '@inkeep/openknowledge-core/constants/openknowledge-user-home';
import { getLocalDir, getLogger, LocalAssetStore } from '@inkeep/openknowledge-server';
import {
  type BrainRuntimeOptions,
  brainNotInSync,
  operationProblem,
} from '@inkeep/openknowledge-server/brain-runtime';
import {
  tracedLinkSync,
  tracedMkdirSync,
  tracedRenameSync,
  tracedUnlinkSync,
} from '@inkeep/openknowledge-server/fs-traced';

export interface FolderSkillAssetsOptions {
  readonly contentDir: string;
  readonly brainDir: string;
  readonly uploadStagingDir: string;
  readonly assertContentPath: (absolutePath: string) => void;
  readonly isSkillFolderFile: (relPath: string) => boolean;
  readonly hold: (relPath: string) => Promise<() => void>;
  readonly storedSha256: (relPath: string) => string | undefined;
  readonly settleProjection: () => Promise<boolean>;
}

type SkillAssetWriter = NonNullable<BrainRuntimeOptions['writeSkillAsset']>;

const log = getLogger('folder-skill-assets');

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

async function regularFileSha256(path: string, skillPath: string): Promise<string | undefined> {
  try {
    if (!lstatSync(path).isFile()) return undefined;
    const hash = createHash('sha256');
    await pipeline(createReadStream(path), hash);
    return hash.digest('hex');
  } catch (error) {
    log.warn(
      {
        event: 'skill-asset.aside-read-failed',
        code: (error as NodeJS.ErrnoException).code,
        path: skillPath,
      },
      '[folder-skill-assets] the set-aside skill file could not be read, so it is put back unchanged',
    );
    return undefined;
  }
}

function changedOnDisk(path: string) {
  return operationProblem(409, 'concurrent-operation', `Skill file changed on disk: ${path}`);
}

function containedSegments(path: string): readonly string[] {
  const segments = path.split('/');
  if (
    path.startsWith('/') ||
    segments.some(
      (segment) =>
        segment === '' ||
        segment === '.' ||
        segment === '..' ||
        segment.includes('\\') ||
        segment.includes('\0'),
    ) ||
    isReservedBrainStatePath(path)
  )
    throw operationProblem(400, 'path-escape', `Skill file path is not a content path: ${path}`);
  return segments;
}

function refuseAliasedAncestors(contentDir: string, segments: readonly string[]): void {
  let dir = contentDir;
  for (const segment of segments.slice(0, -1)) {
    dir = join(dir, segment);
    let stat: ReturnType<typeof lstatSync>;
    try {
      stat = lstatSync(dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    if (stat.isSymbolicLink() || !stat.isDirectory())
      throw operationProblem(
        400,
        'symlink-refused',
        'Skill file folders must be real folders inside the brain.',
      );
  }
}

interface SetAside {
  readonly absolute: string;
  readonly preserved: string;
}

function setAside(brainDir: string, absolute: string, path: string): SetAside {
  let isFile: boolean;
  try {
    isFile = lstatSync(absolute).isFile();
  } catch {
    isFile = false;
  }
  if (!isFile) throw changedOnDisk(path);
  const dir = join(getLocalDir(brainDir), 'skill-files-replaced');
  tracedMkdirSync(dir, { recursive: true, mode: cloudStateDirectoryMode(dir) });
  const aside = join(dir, `skill-file-${randomUUID()}`);
  try {
    tracedRenameSync(absolute, aside);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw changedOnDisk(path);
    throw error;
  }
  return { absolute: aside, preserved: relative(brainDir, aside) };
}

function putBack(aside: string, absolute: string): void {
  try {
    tracedLinkSync(aside, absolute);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code !== 'EPERM' && code !== 'EACCES' && code !== 'ENOTSUP') throw error;
    if (lstatSync(absolute, { throwIfNoEntry: false }) !== undefined) throw error;
    tracedRenameSync(aside, absolute);
    return;
  }
  tracedUnlinkSync(aside);
}

function restore(aside: SetAside, absolute: string, path: string): void {
  try {
    putBack(aside.absolute, absolute);
  } catch (error) {
    log.error(
      {
        event: 'skill-asset.restore-failed',
        code: (error as NodeJS.ErrnoException).code,
        path,
        preserved: aside.preserved,
      },
      '[folder-skill-assets] the previous skill file could not be put back',
    );
    throw operationProblem(
      500,
      'storage-error',
      `The previous version of ${path} could not be put back; it is kept at ${aside.preserved}.`,
    );
  }
}

function discard(aside: SetAside, path: string): void {
  try {
    tracedUnlinkSync(aside.absolute);
  } catch (error) {
    log.warn(
      {
        event: 'skill-asset.aside-cleanup-failed',
        code: (error as NodeJS.ErrnoException).code,
        path,
        preserved: aside.preserved,
      },
      '[folder-skill-assets] the replaced skill file could not be removed from local state',
    );
  }
}

export function createFolderSkillAssetWriter(options: FolderSkillAssetsOptions): SkillAssetWriter {
  const store = new LocalAssetStore({
    contentDir: options.contentDir,
    uploadStagingDir: options.uploadStagingDir,
  });
  return async ({ path, bytes, authorized }) => {
    const segments = containedSegments(path);
    options.assertContentPath(join(options.contentDir, path));
    refuseAliasedAncestors(options.contentDir, segments);
    if (!(await options.settleProjection())) throw brainNotInSync();
    if (!options.isSkillFolderFile(path))
      throw operationProblem(
        400,
        'invalid-request',
        `Skill file is not inside a skill folder: ${path}`,
      );
    const sha256 = sha256Hex(bytes);
    const previous = options.storedSha256(path);
    const absolute = join(options.contentDir, path);
    const release = await options.hold(posix.dirname(path));
    let created = false;
    try {
      if (!authorized())
        throw operationProblem(403, 'forbidden', 'The skill file write is no longer authorized.');
      refuseAliasedAncestors(options.contentDir, segments);
      const aside = previous === undefined ? undefined : setAside(options.brainDir, absolute, path);
      try {
        if (aside !== undefined && (await regularFileSha256(aside.absolute, path)) !== previous)
          throw changedOnDisk(path);
        const put = await store.put(path, {
          kind: 'one-shot',
          stream: new Blob([Uint8Array.from(bytes)]).stream(),
          byteLength: bytes.byteLength,
          contentType: 'application/octet-stream',
          sha256,
        });
        if (!put.ok) {
          if (put.reason === 'exists') throw changedOnDisk(path);
          log.warn(
            { event: 'skill-asset.put-refused', reason: put.reason },
            '[folder-skill-assets] the skill file could not be stored',
          );
          throw operationProblem(500, 'storage-error', `Skill file write refused: ${put.reason}`);
        }
      } catch (error) {
        if (aside !== undefined) restore(aside, absolute, path);
        throw error;
      }
      if (aside !== undefined) discard(aside, path);
      created = previous === undefined;
    } finally {
      release();
    }
    await options.settleProjection();
    if (options.storedSha256(path) === sha256) return;
    if (created && (await store.readSha256(path)) === sha256) await store.delete(path);
    throw operationProblem(
      503,
      'brain-busy',
      `Skill file is stored but not in the brain catalog yet: ${path}`,
    );
  };
}
