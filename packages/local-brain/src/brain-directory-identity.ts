import { statKeepsBirthTimesNow } from '@inkeep/openknowledge-daemon';
import { folderVolumeUuid } from '@inkeep/openknowledge-native-config';
import type { RootIdentity } from './inventory.ts';

export interface BrainDirectoryIdentity {
  readonly path: string;
  readonly inode: string;
  readonly device: string;
  readonly volumeUuid: string | null;
  readonly birth: string | null;
}

function readVolumeUuid(path: string): string | null {
  try {
    return folderVolumeUuid(path);
  } catch {
    return null;
  }
}

export function readBrainDirectoryIdentity(root: RootIdentity): BrainDirectoryIdentity {
  return {
    path: root.path,
    inode: root.inode,
    device: root.device,
    volumeUuid: process.platform === 'darwin' ? readVolumeUuid(root.path) : null,
    birth: root.birth !== undefined && statKeepsBirthTimesNow() ? root.birth : null,
  };
}

function secondPart(identity: BrainDirectoryIdentity, platform: NodeJS.Platform): string | null {
  switch (platform) {
    case 'win32':
      return identity.device === '0' ? null : identity.device;
    case 'darwin':
      return identity.volumeUuid;
    case 'linux':
      return identity.birth;
    default:
      return null;
  }
}

interface DirectoryComparisonOptions {
  readonly recorded: BrainDirectoryIdentity;
  readonly current: BrainDirectoryIdentity;
  readonly platform?: NodeJS.Platform;
  readonly readsBirthTimesNow?: () => boolean;
}

export function compareBrainDirectories(
  options: DirectoryComparisonOptions,
): 'same' | 'different' | 'cannot-tell' {
  const {
    recorded,
    current,
    platform = process.platform,
    readsBirthTimesNow = statKeepsBirthTimesNow,
  } = options;
  const held = secondPart(recorded, platform);
  const read = secondPart(current, platform);
  if (held === null) {
    if (recorded.path !== current.path) return 'cannot-tell';
    if (recorded.inode === current.inode) return 'same';
  }
  if (read === null || (platform === 'linux' && !readsBirthTimesNow())) return 'cannot-tell';
  if (recorded.inode !== current.inode) {
    if (platform === 'linux' && (held === null || held === read)) return 'cannot-tell';
    return 'different';
  }
  return held === read ? 'same' : 'different';
}

export type BrainDirectoryComparison =
  | 'full-match'
  | 'same-without-second-part'
  | 'different'
  | 'cannot-tell';

export function compareRecordedDirectory(
  options: DirectoryComparisonOptions,
): BrainDirectoryComparison {
  const comparison = compareBrainDirectories(options);
  if (comparison !== 'same') return comparison;
  return secondPart(options.recorded, options.platform ?? process.platform) === null
    ? 'same-without-second-part'
    : 'full-match';
}
