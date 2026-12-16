import { randomUUID } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  type BrainOpenRefusalCode,
  type DesktopProductName,
  resolveDesktopProductName,
} from '@inkeep/openknowledge-core';
import { publishFile } from '@inkeep/openknowledge-native-config';
import {
  getLocalDir,
  getLogger,
  PROTOCOL_VERSION,
  RUNTIME_VERSION,
  readStateManifest,
  STATE_MANIFEST_FILENAME,
  StateManifestError,
  type StateManifestRecord,
  tracedMkdir,
  tracedRename,
  tracedRm,
  tracedWriteFile,
} from '@inkeep/openknowledge-server';
import { activeBinding, type DatabaseInspectionFailure } from './folder-databases.ts';
import type { RootIdentity } from './inventory.ts';
import {
  type BrainLocator,
  isBrainGeneration,
  isBrainId,
  isMissingPathError,
  publishBrainLocator,
  readBrainLocator,
  replaceBrainLocator,
} from './locator.ts';
import { importMappingPath, readImportMapping, writeImportMapping } from './mapping.ts';
import { brainDatabasePath } from './state-root.ts';

export interface ConvergeOptions {
  readonly projectDir: string;
  readonly channel?: DesktopProductName;
}

export interface ConvergeTarget {
  readonly root: RootIdentity;
  readonly stateRoot: string;
  readonly lockDir: string;
  readonly projectDir: string;
  readonly channel: DesktopProductName;
}

type BrainIdentity = Pick<BrainLocator, 'projectId' | 'generation'>;

interface ConvergedBrainNotes {
  readonly setAsideProjectId?: string;
  readonly earlierProjectIds?: readonly string[];
}

export interface RecordedConvergedBrain extends BrainIdentity, ConvergedBrainNotes {}

export interface SetAsideDatabase {
  readonly path: string;
  readonly onThisOpen: boolean;
}

function unreadableBrainMessage(
  folder: string,
  databasePath: string,
  reason: DatabaseInspectionFailure,
  detail: string,
): string {
  const found = `${detail.trim().replace(/[.\s]+$/, '')}.`;
  const kept =
    "OpenKnowledge does not open the folder until it can read that database, so it never replaces the folder's project with a new one. Do not delete the database: it holds this folder's project.";
  return reason === 'newer-schema'
    ? `The OpenKnowledge database recorded for ${folder} was written by a newer version of OpenKnowledge: ${databasePath}. ${found} Update OpenKnowledge, then open the folder again. ${kept}`
    : `OpenKnowledge cannot read the database recorded for ${folder}: ${databasePath}. ${found} Make sure that file exists, is a regular file and can be read, then open the folder again. ${kept}`;
}

export class ConvergedBrainUnreadableError extends Error {
  readonly code = 'converged-brain-unreadable' satisfies BrainOpenRefusalCode;
  readonly folder: string;
  readonly databasePath: string;
  readonly reason: DatabaseInspectionFailure;
  readonly detail: string;

  constructor(
    folder: string,
    databasePath: string,
    reason: DatabaseInspectionFailure,
    detail: string,
  ) {
    super(unreadableBrainMessage(folder, databasePath, reason, detail));
    this.name = 'ConvergedBrainUnreadableError';
    this.folder = folder;
    this.databasePath = databasePath;
    this.reason = reason;
    this.detail = detail;
  }
}

const CONVERGED_LOCATOR_VERSION = 3;
const CONVERGED_STATE_SCHEMA_VERSION = 2;
const CONVERGIBLE_STATE_SCHEMA_VERSIONS: readonly number[] = [0, 1, CONVERGED_STATE_SCHEMA_VERSION];

export function convergeTarget(
  options: ConvergeOptions,
  root: RootIdentity,
  stateRoot: string,
): ConvergeTarget {
  const brainDir = resolve(options.projectDir);
  const lockDir = getLocalDir(brainDir);
  readConvergibleManifest(lockDir);
  return {
    root,
    stateRoot,
    lockDir,
    projectDir: brainDir,
    channel: options.channel ?? resolveDesktopProductName(),
  };
}

function readConvergibleManifest(lockDir: string): StateManifestRecord | undefined {
  const read = readStateManifest(lockDir);
  if (read.status === 'absent') return undefined;
  const { manifest } = read;
  if (!CONVERGIBLE_STATE_SCHEMA_VERSIONS.includes(manifest.stateSchemaVersion)) {
    const path = join(lockDir, STATE_MANIFEST_FILENAME);
    throw new StateManifestError({
      kind: 'incompatible',
      path,
      message: `State manifest at ${path} declares stateSchemaVersion=${manifest.stateSchemaVersion}, which this OpenKnowledge version does not support; refusing to open the folder.`,
    });
  }
  return manifest;
}

function sameIdentity(left: BrainIdentity, right: BrainIdentity): boolean {
  return left.projectId === right.projectId && left.generation === right.generation;
}

function brainIdOf(value: unknown): string | undefined {
  return value && typeof value === 'object' && 'projectId' in value && isBrainId(value.projectId)
    ? value.projectId
    : undefined;
}

function notesOf(entry: object): ConvergedBrainNotes {
  const setAsideBrainId = 'setAside' in entry ? brainIdOf(entry.setAside) : undefined;
  const earlier =
    'earlierProjects' in entry && Array.isArray(entry.earlierProjects)
      ? entry.earlierProjects.map(brainIdOf)
      : [];
  const earlierBrainIds = earlier.filter((brainId) => brainId !== undefined);
  return {
    ...(setAsideBrainId === undefined ? {} : { setAsideProjectId: setAsideBrainId }),
    ...(earlierBrainIds.length === 0 ? {} : { earlierProjectIds: earlierBrainIds }),
  };
}

function brainEntry(identity: BrainIdentity, notes: ConvergedBrainNotes): object {
  return {
    projectId: identity.projectId,
    generation: identity.generation,
    ...(notes.setAsideProjectId === undefined
      ? {}
      : { setAside: { projectId: notes.setAsideProjectId } }),
    ...(notes.earlierProjectIds === undefined || notes.earlierProjectIds.length === 0
      ? {}
      : { earlierProjects: notes.earlierProjectIds.map((brainId) => ({ projectId: brainId })) }),
  };
}

export function recordedConvergedBrain(target: ConvergeTarget): RecordedConvergedBrain | undefined {
  const manifest = readConvergibleManifest(target.lockDir);
  if (manifest === undefined) return undefined;
  const entry = convergedBrainsOf(manifest)[target.channel];
  if (!isBrainIdentity(entry)) return undefined;
  return { projectId: entry.projectId, generation: entry.generation, ...notesOf(entry) };
}

export async function recordEarlierBrains(
  target: ConvergeTarget,
  identity: BrainIdentity,
  earlierBrainIds: readonly string[],
): Promise<void> {
  await recordConvergedBrain(target.lockDir, target.channel, identity, {
    earlierProjectIds: earlierBrainIds,
  });
}

export async function recordedEarlierDatabases(
  target: ConvergeTarget,
  recorded: RecordedConvergedBrain,
  current: BrainIdentity,
): Promise<string[]> {
  if (!sameIdentity(recorded, current)) return [];
  const paths: string[] = [];
  for (const brainId of recorded.earlierProjectIds ?? []) {
    if (brainId === current.projectId || brainId === recorded.setAsideProjectId) continue;
    const path = brainDatabasePath(target.stateRoot, brainId);
    if (await mayStillExist(path)) paths.push(path);
  }
  return paths;
}

async function mayStillExist(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (isMissingPathError(error)) return false;
    getLogger('local-brain').warn(
      { err: error, outcome: 'kept-database-unchecked', databasePath: path },
      'Could not check whether a kept database still exists; it is still reported',
    );
    return true;
  }
}

function setAsideNotes(
  recorded: RecordedConvergedBrain,
  strayBrainId: string,
): ConvergedBrainNotes {
  const previous = recorded.setAsideProjectId;
  const earlier = recorded.earlierProjectIds ?? [];
  return previous === undefined || previous === strayBrainId || earlier.includes(previous)
    ? { setAsideProjectId: strayBrainId }
    : { setAsideProjectId: strayBrainId, earlierProjectIds: [...earlier, previous] };
}

async function recordedSetAside(
  target: ConvergeTarget,
  recorded: RecordedConvergedBrain,
): Promise<SetAsideDatabase | undefined> {
  if (recorded.setAsideProjectId === undefined) return undefined;
  const path = brainDatabasePath(target.stateRoot, recorded.setAsideProjectId);
  return (await mayStillExist(path)) ? { path, onThisOpen: false } : undefined;
}

async function existingStray(
  target: ConvergeTarget,
  recorded: BrainIdentity,
  candidates: readonly (BrainIdentity | null)[],
): Promise<string | undefined> {
  for (const stray of candidates) {
    if (stray === null || sameIdentity(stray, recorded)) continue;
    if (await mayStillExist(brainDatabasePath(target.stateRoot, stray.projectId)))
      return stray.projectId;
  }
  return undefined;
}

export async function restoreConvergedBrain(
  target: ConvergeTarget,
  nativeBinding: string | undefined,
): Promise<SetAsideDatabase | undefined> {
  const recorded = recordedConvergedBrain(target);
  if (recorded === undefined) return undefined;
  const mappingPath = importMappingPath(target.stateRoot, target.root);
  const mapping = await readImportMapping(mappingPath, CONVERGED_LOCATOR_VERSION);
  const locator = await readBrainLocator(target.root, CONVERGED_LOCATOR_VERSION);
  const mappingMatches = mapping !== null && sameIdentity(mapping, recorded);
  const locatorMatches = locator !== null && sameIdentity(locator, recorded);
  if (mappingMatches && locatorMatches) return recordedSetAside(target, recorded);
  const databasePath = brainDatabasePath(target.stateRoot, recorded.projectId);
  const binding = activeBinding(databasePath, recorded.projectId, nativeBinding, target.root);
  if (binding.state === 'uninspectable') {
    const refusal = new ConvergedBrainUnreadableError(
      target.root.path,
      databasePath,
      binding.reason,
      binding.detail,
    );
    getLogger('local-brain').error(
      { outcome: 'converged-brain-unreadable', reason: binding.reason, databasePath },
      refusal.message,
    );
    throw refusal;
  }
  if (binding.state !== 'bound' || binding.rootPath !== target.root.path) return undefined;
  const strayBrainId = await existingStray(target, recorded, [locator, mapping]);
  if (strayBrainId !== undefined)
    await recordConvergedBrain(
      target.lockDir,
      target.channel,
      recorded,
      setAsideNotes(recorded, strayBrainId),
    );
  const converged = {
    formatVersion: CONVERGED_LOCATOR_VERSION,
    projectId: recorded.projectId,
    generation: recorded.generation,
  } as const;
  if (!mappingMatches)
    await writeImportMapping(mappingPath, converged, {
      replace: mapping !== null,
      ceiling: CONVERGED_LOCATOR_VERSION,
    });
  if (locator === null)
    await publishBrainLocator(target.root, converged, CONVERGED_LOCATOR_VERSION);
  else if (!locatorMatches)
    await replaceBrainLocator(target.root, converged, CONVERGED_LOCATOR_VERSION, locator);
  if (strayBrainId === undefined) return recordedSetAside(target, recorded);
  return { path: brainDatabasePath(target.stateRoot, strayBrainId), onThisOpen: true };
}

export async function convergeFolder(
  target: ConvergeTarget,
  identity: BrainIdentity,
): Promise<void> {
  const converged = {
    formatVersion: CONVERGED_LOCATOR_VERSION,
    projectId: identity.projectId,
    generation: identity.generation,
  } as const;
  const mappingPath = importMappingPath(target.stateRoot, target.root);
  const mapping = await readImportMapping(mappingPath, CONVERGED_LOCATOR_VERSION);
  if (mapping?.formatVersion !== CONVERGED_LOCATOR_VERSION || !sameIdentity(mapping, identity))
    await writeImportMapping(mappingPath, converged, {
      replace: mapping !== null,
      ceiling: CONVERGED_LOCATOR_VERSION,
    });
  const locator = await readBrainLocator(target.root, CONVERGED_LOCATOR_VERSION);
  if (!locator) return;
  if (!sameIdentity(locator, identity)) throw new Error('Project locator identity does not match');
  if (locator.formatVersion !== CONVERGED_LOCATOR_VERSION)
    await replaceBrainLocator(
      target.root,
      locator.conversion ? { ...converged, conversion: locator.conversion } : converged,
      CONVERGED_LOCATOR_VERSION,
    );
  await recordConvergedBrain(target.lockDir, target.channel, identity);
}

function isBrainIdentity(entry: unknown): entry is BrainIdentity {
  return (
    !!entry &&
    typeof entry === 'object' &&
    'projectId' in entry &&
    isBrainId(entry.projectId) &&
    'generation' in entry &&
    isBrainGeneration(entry.generation)
  );
}

function convergedBrainsOf(manifest: StateManifestRecord): Record<string, unknown> {
  const recorded = 'convergedProjects' in manifest ? manifest.convergedProjects : undefined;
  return recorded && typeof recorded === 'object' && !Array.isArray(recorded)
    ? { ...recorded }
    : {};
}

async function recordConvergedBrain(
  lockDir: string,
  channel: DesktopProductName,
  identity: BrainIdentity,
  notes: ConvergedBrainNotes = {},
): Promise<void> {
  const manifest = readConvergibleManifest(lockDir);
  const at = new Date().toISOString();
  const writer = { runtimeVersion: RUNTIME_VERSION, protocolVersion: PROTOCOL_VERSION };
  if (manifest === undefined) {
    await tracedMkdir(lockDir, { recursive: true, mode: 0o700 });
    await publishStateManifest(
      lockDir,
      {
        stateSchemaVersion: CONVERGED_STATE_SCHEMA_VERSION,
        createdAt: at,
        createdBy: writer,
        convergedProjects: { [channel]: brainEntry(identity, notes) },
      },
      false,
    );
    return;
  }
  const brains = convergedBrainsOf(manifest);
  const current = brains[channel];
  const sameBrain = isBrainIdentity(current) && sameIdentity(current, identity);
  const kept = sameBrain ? notesOf(current) : {};
  const brain = brainEntry(identity, { ...kept, ...notes });
  if (
    manifest.stateSchemaVersion === CONVERGED_STATE_SCHEMA_VERSION &&
    sameBrain &&
    JSON.stringify(brainEntry(current, kept)) === JSON.stringify(brain)
  )
    return;
  brains[channel] = brain;
  await publishStateManifest(
    lockDir,
    {
      ...manifest,
      stateSchemaVersion: CONVERGED_STATE_SCHEMA_VERSION,
      convergedProjects: brains,
      lastWriteBy: { ...writer, at },
    },
    true,
  );
}

async function publishStateManifest(
  lockDir: string,
  manifest: StateManifestRecord & { readonly convergedProjects?: object },
  replace: boolean,
): Promise<void> {
  const target = join(lockDir, STATE_MANIFEST_FILENAME);
  const temporary = join(lockDir, `.state-${randomUUID()}.tmp`);
  await tracedWriteFile(temporary, JSON.stringify(manifest, null, 2), {
    flag: 'wx',
    mode: 0o600,
    flush: true,
  });
  try {
    await tracedRename(temporary, target, async () => {
      publishFile(temporary, target, replace);
    });
  } finally {
    await tracedRm(temporary, { force: true });
  }
}
