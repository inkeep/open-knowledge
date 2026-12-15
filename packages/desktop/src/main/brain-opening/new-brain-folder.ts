import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { sanitizeFolderName } from '@inkeep/openknowledge-core';
import { type BrainIdentity, parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import type {
  BrainCreateCheckAnswer,
  BrainCreateCheckRequest,
  BrainCreateRequest,
} from '@inkeep/openknowledge-core/shell-bridge';
import type { FolderOwnerLookup } from '@inkeep/openknowledge-local-brain';
import { folderState, tracedMkdirSync } from '@inkeep/openknowledge-server';
import type { PreparedFolder } from './brain-opener.ts';
import { cloudBrainOf } from './cloud-brain-of.ts';

export type NewBrainFlowKind = 'create-new-default' | 'create-new-customized';

export interface NewBrainCreated {
  readonly parent: string;
  readonly flowKind: NewBrainFlowKind;
}

export interface NewBrainFolderDeps {
  readonly lookupFolderOwner: (folder: string) => Promise<FolderOwnerLookup>;
  readonly created: (created: NewBrainCreated) => void;
}

export interface NewBrainFolders {
  prepareFolder(request: BrainCreateRequest): Promise<PreparedFolder>;
  furnishNewBrain(folder: string, request: BrainCreateRequest): Promise<void>;
}

function nearestExisting(path: string): string {
  let at = path;
  while (!existsSync(at) && dirname(at) !== at) at = dirname(at);
  return at;
}

export type NewBrainFolderDecision =
  | { readonly kind: 'free'; readonly folder: string }
  | {
      readonly kind: 'refused';
      readonly reason: 'invalid-args' | 'discovery-failed' | 'target-not-empty';
      readonly message: string;
    }
  | {
      readonly kind: 'refused';
      readonly reason: 'nested-project';
      readonly message: string;
      readonly brain: BrainIdentity;
      readonly folder: string;
    };

type EnclosingOwner = Extract<FolderOwnerLookup, { readonly kind: 'local-brain' | 'cloud-folder' }>;

function enclosingBrainOf(owner: EnclosingOwner): BrainIdentity | null {
  if (owner.kind === 'cloud-folder') {
    const cloud = cloudBrainOf(owner.projectUrl);
    return cloud === null ? null : { host: 'cloud', ...cloud };
  }
  const brainId = parseDeviceBrainId(owner.projectId);
  return brainId === undefined ? null : { host: 'device', brainId };
}

function assertNeverFolderOwner(owner: never): never {
  throw new Error(`Unhandled folder owner kind: ${JSON.stringify(owner as unknown)}`);
}

export async function decideNewBrainFolder(
  request: BrainCreateCheckRequest,
  lookupFolderOwner: (folder: string) => Promise<FolderOwnerLookup>,
): Promise<NewBrainFolderDecision> {
  const name = sanitizeFolderName(request.name);
  if (name.length === 0)
    return { kind: 'refused', reason: 'invalid-args', message: 'name is empty after sanitization' };
  const target = resolve(request.parent, name);
  const owner = await lookupFolderOwner(nearestExisting(target));
  if (owner.kind === 'unreadable')
    return { kind: 'refused', reason: 'discovery-failed', message: owner.detail };
  if (owner.kind === 'refused')
    return { kind: 'refused', reason: 'discovery-failed', message: owner.message };
  if (owner.kind === 'local-brain' || owner.kind === 'cloud-folder') {
    const brain = enclosingBrainOf(owner);
    if (brain === null)
      return {
        kind: 'refused',
        reason: 'discovery-failed',
        message: `The brain that holds ${owner.folder} is recorded under a name this app cannot read`,
      };
    return {
      kind: 'refused',
      reason: 'nested-project',
      message: `Cannot create a brain inside an existing brain: ${owner.folder}`,
      brain,
      folder: owner.folder,
    };
  }
  if (owner.kind === 'untied') {
    if (folderState(target) === 'exists-nonempty')
      return {
        kind: 'refused',
        reason: 'target-not-empty',
        message: `Target folder is not empty: ${target}`,
      };
    return { kind: 'free', folder: target };
  }
  return assertNeverFolderOwner(owner);
}

export async function checkNewBrainFolder(
  request: BrainCreateCheckRequest,
  lookupFolderOwner: (folder: string) => Promise<FolderOwnerLookup>,
): Promise<BrainCreateCheckAnswer> {
  const decided = await decideNewBrainFolder(request, lookupFolderOwner);
  if (decided.kind === 'free') return { kind: 'free' };
  if (decided.reason === 'nested-project')
    return { kind: 'nested-project', brain: decided.brain, folder: decided.folder };
  return { kind: decided.reason };
}

export function createNewBrainFolders(deps: NewBrainFolderDeps): NewBrainFolders {
  return {
    async prepareFolder(request) {
      const decided = await decideNewBrainFolder(request, deps.lookupFolderOwner);
      if (decided.kind === 'refused')
        return { kind: 'refused', reason: decided.reason, message: decided.message };
      try {
        tracedMkdirSync(decided.folder, { recursive: true });
      } catch (error) {
        return {
          kind: 'refused',
          reason: 'mkdir-failed',
          message: `Failed to create directory ${decided.folder}: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
      return { kind: 'prepared', folder: decided.folder };
    },

    async furnishNewBrain(_folder, request) {
      deps.created({ parent: request.parent, flowKind: 'create-new-default' });
    },
  };
}
