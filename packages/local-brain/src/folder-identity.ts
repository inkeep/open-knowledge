import { type BigIntStats, lstatSync } from 'node:fs';
import { dirname } from 'node:path';
import { birthsAgree, knownBirth } from '@inkeep/openknowledge-daemon';

type BirthWitness = Pick<BigIntStats, 'dev' | 'birthtimeNs' | 'ctimeNs'>;

type FolderStat = BirthWitness & Pick<BigIntStats, 'ino'>;

export interface FolderIdentity {
  readonly device: string;
  readonly inode: string;
  readonly birth: string | null;
}

export function folderIdentityOf(
  folder: FolderStat,
  root: BirthWitness,
  platform: NodeJS.Platform = process.platform,
): FolderIdentity {
  return {
    device: String(folder.dev),
    inode: String(folder.ino),
    birth: platform === 'linux' ? knownBirth(folder, root) : null,
  };
}

export function brainFolderIdentity(
  folder: FolderStat,
  rootPath: string,
  root = lstatSync(rootPath, { bigint: true }),
  platform: NodeJS.Platform = process.platform,
): FolderIdentity {
  let identity = folderIdentityOf(folder, root, platform);
  if (
    platform !== 'linux' ||
    root.dev !== folder.dev ||
    folder.birthtimeNs <= 0n ||
    folder.birthtimeNs !== folder.ctimeNs
  )
    return identity;

  let path = rootPath;
  while (identity.birth === null) {
    const parent = dirname(path);
    if (parent === path) break;
    let ancestor: BigIntStats;
    try {
      ancestor = lstatSync(parent, { bigint: true });
    } catch {
      break;
    }
    if (ancestor.dev !== root.dev || !ancestor.isDirectory()) break;
    identity = folderIdentityOf(folder, ancestor, platform);
    path = parent;
  }
  return identity;
}

export function holdsRecordedFolder(
  observed: FolderIdentity | undefined,
  recorded: FolderIdentity,
): boolean {
  return (
    observed !== undefined &&
    observed.device === recorded.device &&
    observed.inode === recorded.inode &&
    birthsAgree(observed.birth, recorded.birth)
  );
}
