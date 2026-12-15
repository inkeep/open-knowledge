import { lstatSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { OPENKNOWLEDGE_DIR } from '@inkeep/openknowledge-core';
import { brainLockDir, brainStateRoot } from '@inkeep/openknowledge-core/brain-discovery';
import type { LocalBrainSource } from '@inkeep/openknowledge-core/server';
import type { FolderOwnerLookup } from '@inkeep/openknowledge-local-brain';
import {
  isAlwaysSkipFile,
  type RejectionReason,
  tracedMkdirSync,
  tracedRmdirSync,
  tracedRmSync,
} from '@inkeep/openknowledge-server';
import {
  type BrainFolderSetup,
  checkBrainFolderPlace,
  moveRetiredConfigFolderAtOpen,
  nearestExistingFolder,
  setUpBrainFolder,
} from '../commands/brain-folder-location.ts';

export interface FolderMade {
  readonly firstMade: string | null;
  readonly setUp: string | null;
}

export type FolderPreparation =
  | { readonly kind: 'not-a-folder' }
  | { readonly kind: 'unreadable'; readonly detail: string }
  | { readonly kind: 'missing' }
  | { readonly kind: 'not-empty' }
  | { readonly kind: 'brain'; readonly brainId: string; readonly projectRoot: string }
  | { readonly kind: 'owner-unreadable'; readonly detail: string }
  | { readonly kind: 'cloud-folder'; readonly folder: string; readonly projectUrl: string }
  | { readonly kind: 'inside-brain'; readonly projectDir: string }
  | { readonly kind: 'unsafe'; readonly reason: RejectionReason }
  | { readonly kind: 'not-created'; readonly detail: string }
  | { readonly kind: 'setup-failed'; readonly detail: string; readonly undone: boolean }
  | { readonly kind: 'ready'; readonly projectRoot: string; readonly made: FolderMade };

export interface FolderPreparationRequest {
  readonly folder: string;
  readonly source: LocalBrainSource;
}

export interface FolderPreparationDeps {
  readonly lookupOwner: (folder: string) => Promise<FolderOwnerLookup>;
  readonly setUp?: (folder: string) => Promise<BrainFolderSetup>;
}

type FolderState = 'missing' | 'not-a-folder' | 'empty' | 'has-files';

function errorDetail(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function holdsFiles(name: string): boolean {
  return name !== OPENKNOWLEDGE_DIR && !isAlwaysSkipFile(name);
}

function folderState(folder: string): FolderState {
  const stat = statSync(folder, { throwIfNoEntry: false });
  if (stat === undefined) return 'missing';
  if (!stat.isDirectory()) return 'not-a-folder';
  return readdirSync(folder).some(holdsFiles) ? 'has-files' : 'empty';
}

function setUpToMake(folder: string): string | null {
  const stateRoot = brainStateRoot(folder);
  const outside = stateRoot === folder ? [] : [stateRoot];
  for (const candidate of [...outside, join(stateRoot, OPENKNOWLEDGE_DIR)])
    if (lstatSync(candidate, { throwIfNoEntry: false }) === undefined) return candidate;
  return null;
}

function servedByAServer(folder: string): boolean {
  return (
    lstatSync(join(brainLockDir(folder), 'server.lock'), { throwIfNoEntry: false }) !== undefined
  );
}

export function undoBrainFolder(folder: string, made: FolderMade): { readonly undone: boolean } {
  if (made.setUp !== null) {
    if (servedByAServer(folder)) return { undone: false };
    try {
      tracedRmSync(made.setUp, { recursive: true, force: true });
    } catch {
      return { undone: false };
    }
  }
  if (made.firstMade === null) return { undone: true };
  for (let at = folder; ; at = dirname(at)) {
    try {
      tracedRmdirSync(at);
    } catch {
      return { undone: false };
    }
    if (at === made.firstMade || dirname(at) === at) return { undone: true };
  }
}

function assertNeverFolderOwner(owner: never): never {
  throw new Error(`Unhandled folder owner kind: ${JSON.stringify(owner as unknown)}`);
}

function ownerRefusal(owner: FolderOwnerLookup, state: FolderState): FolderPreparation | undefined {
  switch (owner.kind) {
    case 'untied':
      return undefined;
    case 'unreadable':
      return { kind: 'owner-unreadable', detail: owner.detail };
    case 'refused':
      return { kind: 'owner-unreadable', detail: owner.message };
    case 'cloud-folder':
      return { kind: 'cloud-folder', folder: owner.folder, projectUrl: owner.projectUrl };
    case 'local-brain':
      return state !== 'missing' && owner.folder === owner.asked
        ? { kind: 'brain', brainId: owner.projectId, projectRoot: owner.folder }
        : { kind: 'inside-brain', projectDir: owner.folder };
    default:
      return assertNeverFolderOwner(owner);
  }
}

function setupRefusal(setup: Exclude<BrainFolderSetup, { kind: 'ready' }>): FolderPreparation {
  return setup.kind === 'inside-brain'
    ? { kind: 'inside-brain', projectDir: setup.brainRoot }
    : { kind: 'unsafe', reason: setup.reason };
}

export async function prepareBrainFolder(
  request: FolderPreparationRequest,
  deps: FolderPreparationDeps,
): Promise<FolderPreparation> {
  const { folder, source } = request;
  let state: FolderState;
  try {
    state = folderState(folder);
  } catch (error) {
    return { kind: 'unreadable', detail: errorDetail(error) };
  }
  if (state === 'not-a-folder') return { kind: 'not-a-folder' };
  if (state === 'missing' && source === 'existing') return { kind: 'missing' };
  let existing: string;
  try {
    existing = nearestExistingFolder(folder);
  } catch (error) {
    return { kind: 'unreadable', detail: errorDetail(error) };
  }
  const owned = ownerRefusal(await deps.lookupOwner(existing), state);
  if (owned !== undefined) return owned;
  if (state === 'has-files' && source === 'new') return { kind: 'not-empty' };
  try {
    const place = await checkBrainFolderPlace(folder);
    if (place.kind !== 'clear') return setupRefusal(place);
  } catch (error) {
    return { kind: 'unreadable', detail: errorDetail(error) };
  }
  let firstMade: string | null = null;
  if (state === 'missing') {
    try {
      firstMade = tracedMkdirSync(folder, { recursive: true }) ?? null;
    } catch (error) {
      return { kind: 'not-created', detail: errorDetail(error) };
    }
  }
  let made: FolderMade;
  try {
    moveRetiredConfigFolderAtOpen(folder);
    made = { firstMade, setUp: setUpToMake(folder) };
  } catch (error) {
    const { undone } = undoBrainFolder(folder, { firstMade, setUp: null });
    return { kind: 'setup-failed', detail: errorDetail(error), undone };
  }
  const setUp = deps.setUp ?? setUpBrainFolder;
  let setup: BrainFolderSetup;
  try {
    setup = await setUp(folder);
  } catch (error) {
    const { undone } = undoBrainFolder(folder, made);
    return { kind: 'setup-failed', detail: errorDetail(error), undone };
  }
  if (setup.kind === 'ready')
    return {
      kind: 'ready',
      projectRoot: setup.brainRoot,
      made: setup.initialized ? made : { firstMade, setUp: null },
    };
  undoBrainFolder(folder, made);
  return setupRefusal(setup);
}
