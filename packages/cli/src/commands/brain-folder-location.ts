import { existsSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { currentSetUpCommand } from '@inkeep/openknowledge-core';
import {
  OPENKNOWLEDGE_DIR,
  RETIRED_HYPHENATED_CONFIG_DIR,
} from '@inkeep/openknowledge-core/constants/openknowledge-dir';
import type { CloudFolderUnsafeLocation } from '@inkeep/openknowledge-core/desktop-bridge';
import {
  discoverBrain,
  initContent,
  isProjectRoot,
  type RejectionReason,
  unsafeFolderLocation,
} from '@inkeep/openknowledge-server';
import { moveRetiredBrainConfigFolder } from '@inkeep/openknowledge-server/retired-home-move';
import { describeIgnoredConfigFolder } from '../retired-homes-at-start.ts';

export class UnsafeBrainFolderError extends Error {
  readonly brainRoot: string;
  readonly location: CloudFolderUnsafeLocation;

  constructor(brainRoot: string, location: CloudFolderUnsafeLocation, message: string) {
    super(message);
    this.name = 'UnsafeBrainFolderError';
    this.brainRoot = brainRoot;
    this.location = location;
  }
}

const NOT_A_BRAIN_TO_START = {
  'home-directory': 'your home directory',
  'filesystem-root': 'the top of a drive',
  'system-directory': 'a system folder',
} as const satisfies Partial<Record<CloudFolderUnsafeLocation, string>>;

function refusedToStart(
  location: CloudFolderUnsafeLocation,
): location is keyof typeof NOT_A_BRAIN_TO_START {
  return Object.hasOwn(NOT_A_BRAIN_TO_START, location);
}

function locationRefusedToStart(brainRoot: string): keyof typeof NOT_A_BRAIN_TO_START | null {
  const location = unsafeFolderLocation(brainRoot);
  return location !== null && refusedToStart(location) ? location : null;
}

export function refuseExistingBrainToStart(brainRoot: string): void {
  const location = locationRefusedToStart(brainRoot);
  if (location === null) return;
  throw new UnsafeBrainFolderError(
    brainRoot,
    location,
    `Refusing to start the OpenKnowledge brain at ${brainRoot}: it is ${NOT_A_BRAIN_TO_START[location]}.\n` +
      `  Move its notes into a folder of their own, then run '${currentSetUpCommand()}' there.`,
  );
}

export type BrainFolderSetup =
  | { readonly kind: 'ready'; readonly brainRoot: string; readonly initialized: boolean }
  | { readonly kind: 'inside-brain'; readonly brainRoot: string }
  | { readonly kind: 'refused'; readonly reason: RejectionReason };

export type BrainFolderPlace =
  | { readonly kind: 'clear' }
  | { readonly kind: 'inside-brain'; readonly brainRoot: string }
  | { readonly kind: 'refused'; readonly reason: RejectionReason };

export function nearestExistingFolder(folder: string): string {
  for (let at = folder; ; at = dirname(at))
    if (statSync(at, { throwIfNoEntry: false }) !== undefined || dirname(at) === at) return at;
}

export async function checkBrainFolderPlace(folder: string): Promise<BrainFolderPlace> {
  const existing = nearestExistingFolder(folder);
  if (existing !== folder) {
    const unsafe = unsafeFolderLocation(
      join(realpathSync.native(existing), relative(existing, folder)),
      { isVolumeRoot: () => false },
    );
    if (unsafe !== null) return { kind: 'refused', reason: unsafe };
  }
  const discovery = await discoverBrain(existing, { dirSizeProbe: null });
  switch (discovery.kind) {
    case 'fresh':
      return { kind: 'clear' };
    case 'managed':
    case 'managed-requires-confirmation':
      return existing === folder && discovery.projectDir === discovery.pickedPath
        ? { kind: 'clear' }
        : { kind: 'inside-brain', brainRoot: discovery.projectDir };
    case 'rejected':
      return existing === folder || discovery.reason === 'unreadable'
        ? { kind: 'refused', reason: discovery.reason }
        : { kind: 'clear' };
  }
}

const RETIRED_CONFIG_ANCESTOR_LIMIT = 64;

function enclosingRetiredConfigFolder(folder: string): string | null {
  let cursor = dirname(resolve(folder));
  for (let depth = 0; depth < RETIRED_CONFIG_ANCESTOR_LIMIT; depth++) {
    if (existsSync(join(cursor, OPENKNOWLEDGE_DIR, 'config.yml'))) return null;
    if (existsSync(join(cursor, RETIRED_HYPHENATED_CONFIG_DIR, 'config.yml'))) return cursor;
    const parent = dirname(cursor);
    if (parent === cursor) return null;
    cursor = parent;
  }
  return null;
}

export function moveRetiredConfigFolderAtOpen(
  folder: string,
  warn: (message: string) => void = (message) => process.stderr.write(`${message}\n`),
): void {
  const enclosing = enclosingRetiredConfigFolder(folder);
  for (const each of enclosing === null ? [folder] : [enclosing, folder]) {
    const { move, ignoredBy } = moveRetiredBrainConfigFolder(each);
    if (ignoredBy !== null) warn(describeIgnoredConfigFolder(ignoredBy));
    const retired = join(each, RETIRED_HYPHENATED_CONFIG_DIR);
    const current = join(each, OPENKNOWLEDGE_DIR);
    if (move.kind === 'failed')
      warn(
        `Could not move ${retired} to ${current} (${move.code}). Until it moves, this brain opens without the settings in ${retired}.`,
      );
    if (move.kind === 'held')
      warn(
        move.holders.every((holder) => holder.kind === 'server')
          ? `${retired} was not moved to ${current} because an earlier version of OpenKnowledge is still serving ${each}. Quit it, then open this brain again.`
          : `${retired} was not moved to ${current} because it could not be checked whether an earlier version of OpenKnowledge is still serving ${each}. Quit every earlier version, then open this brain again.`,
      );
    if (move.kind === 'both-exist')
      warn(
        `Both ${current} and ${retired} exist. This version uses only ${current} and leaves ${retired}, which an earlier version used, as it is. Copy any settings you still need from it.`,
      );
  }
}

export async function setUpBrainFolder(folder: string): Promise<BrainFolderSetup> {
  moveRetiredConfigFolderAtOpen(folder);
  const place = await checkBrainFolderPlace(folder);
  if (place.kind !== 'clear') return place;
  const initialized = !isProjectRoot(folder);
  if (initialized) initContent(folder);
  return { kind: 'ready', brainRoot: realpathSync.native(folder), initialized };
}
