import { statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import {
  brainStateRoot,
  hasBrainSettingsCopy,
  hasExternalBrainState,
} from '@inkeep/openknowledge-core/brain-discovery';
import {
  OPENKNOWLEDGE_BRAIN_MARKER,
  RETIRED_HYPHENATED_CONFIG_DIR,
} from '@inkeep/openknowledge-core/constants/openknowledge-dir';
import type { CloudFolderPolicyRootFailureReason } from '@inkeep/openknowledge-core/desktop-bridge';

const ANCESTOR_WALK_DEPTH_LIMIT = 30;

export const BRAIN_POLICY_ROOT_FAILURE_MESSAGES = {
  unreadable:
    'The brain root could not be checked. Restore access to the brain folder and try again.',
  'depth-limit': `No OpenKnowledge brain was found within ${ANCESTOR_WALK_DEPTH_LIMIT} folders, including the synced folder. Choose a folder closer to the filesystem root.`,
  'invalid-root': 'The brain root must be an absolute folder path.',
  'outside-project': 'The synced folder must be inside its brain root.',
} as const satisfies Record<CloudFolderPolicyRootFailureReason, string>;

export class BrainPolicyRootError extends Error {
  readonly reason: CloudFolderPolicyRootFailureReason;

  constructor(reason: CloudFolderPolicyRootFailureReason, cause?: unknown) {
    super(BRAIN_POLICY_ROOT_FAILURE_MESSAGES[reason], { cause });
    this.name = 'ProjectPolicyRootError';
    this.reason = reason;
  }
}

function isMarkerFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    throw err;
  }
}

export function isProjectRoot(dir: string): boolean {
  if (hasExternalBrainState(dir) || hasBrainSettingsCopy(dir)) return true;
  return (
    isMarkerFile(resolve(brainStateRoot(dir), OPENKNOWLEDGE_BRAIN_MARKER)) ||
    isMarkerFile(resolve(brainStateRoot(dir), RETIRED_HYPHENATED_CONFIG_DIR, 'config.yml'))
  );
}

export interface FindEnclosingBrainRootResult {
  readonly rootPath: string;
  readonly distance: number;
}

export function findEnclosingBrainRoot(
  dir: string,
  options: { onUnreadable?: 'skip' | 'throw' } = {},
): FindEnclosingBrainRootResult | null {
  let cursor = resolve(dir);
  let distance = 0;
  while (distance < ANCESTOR_WALK_DEPTH_LIMIT) {
    let hit = false;
    try {
      hit = isProjectRoot(cursor);
    } catch (error) {
      if (options.onUnreadable === 'throw') throw new BrainPolicyRootError('unreadable', error);
      hit = false;
    }
    if (hit) {
      return { rootPath: cursor, distance };
    }
    const parent = dirname(cursor);
    if (parent === cursor) return null;
    cursor = parent;
    distance += 1;
  }
  if (options.onUnreadable === 'throw') throw new BrainPolicyRootError('depth-limit');
  return null;
}

export function resolveBrainPolicyRoot(folder: string): string {
  return findEnclosingBrainRoot(folder, { onUnreadable: 'throw' })?.rootPath ?? resolve(folder);
}
