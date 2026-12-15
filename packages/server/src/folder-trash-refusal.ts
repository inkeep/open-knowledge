import type {
  CloudFolderUnsafeLocation,
  TrashItemRefusalReason,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { type FolderLocationProbes, unsafeFolderLocation } from './folder-admission.ts';

export interface TrashItemRefusal {
  readonly reason: TrashItemRefusalReason;
  readonly detail?: string;
}

const UNSAFE_FOLDER_KIND = {
  'home-directory': 'your home folder',
  'filesystem-root': 'the top of a drive',
  'system-directory': 'a system folder',
  'volume-root': 'the top of a disk, disk image or network share',
  'app-bundle': 'an app or a folder inside one',
  trash: 'already in the Trash',
  'settings-folder': 'a folder of settings or keys for your computer or its apps',
} as const satisfies Record<CloudFolderUnsafeLocation, string>;

export function extractTrashDetail(err: unknown): string | undefined {
  if (err === null || err === undefined) return undefined;
  if (err instanceof Error) {
    const localized = (err as Error & { localizedDescription?: unknown }).localizedDescription;
    if (typeof localized === 'string' && localized.length > 0) return localized;
    if (err.message.length > 0) return err.message;
    return undefined;
  }
  const stringified = String(err);
  return stringified.length > 0 ? stringified : undefined;
}

export function classifyTrashError(err: unknown): TrashItemRefusalReason {
  if (!(err instanceof Error)) return 'system-error';
  const code = (err as NodeJS.ErrnoException).code;
  if (code === 'EPERM' || code === 'EACCES') return 'permission-denied';
  if (code === 'ENOENT') return 'not-found';
  return 'system-error';
}

export function refuseUnsafeTrashLocation(
  probes: FolderLocationProbes,
  instead: string,
): (resolved: string) => TrashItemRefusal | null {
  return (resolved) => {
    let unsafe: CloudFolderUnsafeLocation | null;
    try {
      unsafe = unsafeFolderLocation(resolved, probes);
    } catch (err) {
      return { reason: classifyTrashError(err), detail: extractTrashDetail(err) };
    }
    if (unsafe === null) return null;
    return {
      reason: 'permission-denied',
      detail: `This folder is ${UNSAFE_FOLDER_KIND[unsafe]}, so OpenKnowledge did not move it to the Trash. ${instead}, and remove any files you no longer want yourself.`,
    };
  };
}
