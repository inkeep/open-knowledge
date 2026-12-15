import { lstatSync, readFileSync, type Stats } from 'node:fs';
import { dirname, join } from 'node:path';
import type { BrainOpenRefusalCode } from '@inkeep/openknowledge-core';
import { windowsSegmentHazard } from '@inkeep/openknowledge-core/asset-naming';
import {
  brainStateRoot,
  LOCAL_BRAIN_OPEN_ERROR_CODES,
} from '@inkeep/openknowledge-core/brain-discovery';
import {
  LOCAL_DIR,
  OPENKNOWLEDGE_DIR,
} from '@inkeep/openknowledge-core/constants/openknowledge-dir';
import {
  brainLocatorFileName,
  brainLocatorFileNames,
} from '@inkeep/openknowledge-core/constants/product';
import type { LocatorVersionCeiling } from '@inkeep/openknowledge-core/server';
import { isCanonicalBrainId as isCanonicalProjectId } from '@inkeep/openknowledge-sqlite-storage/brain-id';

export type BrainConversionState = 'converting' | 'converted';

export interface BrainLocatorConversion {
  readonly state: BrainConversionState;
  readonly projectUrl: string;
  readonly cloudProjectId: string;
  readonly attemptId: string;
  readonly at: string;
}

export type BrainLocator =
  | {
      readonly formatVersion: 1;
      readonly projectId: string;
      readonly generation: string;
      readonly conversion?: undefined;
    }
  | {
      readonly formatVersion: 2;
      readonly projectId: string;
      readonly generation: string;
      readonly conversion: BrainLocatorConversion;
    }
  | {
      readonly formatVersion: 3;
      readonly projectId: string;
      readonly generation: string;
      readonly conversion?: BrainLocatorConversion;
    };

export class NewerBrainLocatorError extends Error {
  readonly code = LOCAL_BRAIN_OPEN_ERROR_CODES.newerRelease;
  readonly formatVersion: number;

  constructor(formatVersion: number) {
    super(
      'A local brain was opened by a newer OpenKnowledge version; update OpenKnowledge to use it.',
    );
    this.name = 'NewerBrainLocatorError';
    this.formatVersion = formatVersion;
  }
}

export class InvalidBrainLocatorError extends Error {
  constructor() {
    super('Brain locator is invalid or unsupported');
    this.name = 'InvalidBrainLocatorError';
  }
}

export class UnrecognisedBrainIdError extends InvalidBrainLocatorError {
  readonly projectId: string;
  readonly conversion: BrainLocatorConversion | null;

  constructor(projectId: string, conversion: BrainLocatorConversion | null) {
    super();
    this.name = 'UnrecognisedBrainIdError';
    this.projectId = projectId;
    this.conversion = conversion;
  }
}

// oxlint-disable-next-line ok/no-raw-uuid-validator -- a locator generation token is compared, never looked up, so it stays a UUID
const GENERATION_TOKEN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function isBrainId(value: unknown): value is string {
  return (
    isCanonicalProjectId(value) &&
    (process.platform !== 'win32' || windowsSegmentHazard(value) === null)
  );
}

export function isBrainGeneration(value: unknown): value is string {
  return typeof value === 'string' && GENERATION_TOKEN.test(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 4096;
}

export function parseLocatorConversion(value: unknown): BrainLocatorConversion | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  if (
    (record.state !== 'converting' && record.state !== 'converted') ||
    !nonEmptyString(record.projectUrl) ||
    !nonEmptyString(record.cloudProjectId) ||
    !nonEmptyString(record.attemptId) ||
    !nonEmptyString(record.at)
  )
    return null;
  return {
    state: record.state,
    projectUrl: record.projectUrl,
    cloudProjectId: record.cloudProjectId,
    attemptId: record.attemptId,
    at: record.at,
  };
}

export function parseBrainLocator(value: unknown, ceiling: LocatorVersionCeiling): BrainLocator {
  if (!value || typeof value !== 'object') throw new InvalidBrainLocatorError();
  const formatVersion = 'formatVersion' in value ? value.formatVersion : undefined;
  if (
    typeof formatVersion === 'number' &&
    Number.isInteger(formatVersion) &&
    formatVersion > ceiling
  )
    throw new NewerBrainLocatorError(formatVersion);
  if (
    (formatVersion !== 1 && formatVersion !== 2 && formatVersion !== 3) ||
    !('projectId' in value) ||
    typeof value.projectId !== 'string' ||
    !('generation' in value) ||
    !isBrainGeneration(value.generation)
  ) {
    throw new InvalidBrainLocatorError();
  }
  const identity = { projectId: value.projectId, generation: value.generation };
  const recorded = 'conversion' in value ? value.conversion : undefined;
  const conversion =
    formatVersion === 1 || recorded === undefined ? null : parseLocatorConversion(recorded);
  let locator: BrainLocator;
  if (formatVersion === 1) locator = { formatVersion: 1, ...identity };
  else if (conversion !== null) locator = { formatVersion, ...identity, conversion };
  else if (formatVersion === 3 && recorded === undefined)
    locator = { formatVersion: 3, ...identity };
  else throw new InvalidBrainLocatorError();
  if (!isBrainId(identity.projectId))
    throw new UnrecognisedBrainIdError(identity.projectId, conversion);
  return locator;
}

export function locatorWithConversion(
  locator: BrainLocator,
  conversion: BrainLocatorConversion | null,
): BrainLocator {
  const identity = { projectId: locator.projectId, generation: locator.generation };
  if (locator.formatVersion === 3)
    return conversion
      ? { formatVersion: 3, ...identity, conversion }
      : { formatVersion: 3, ...identity };
  return conversion
    ? { formatVersion: 2, ...identity, conversion }
    : { formatVersion: 1, ...identity };
}

export function brainLocatorPath(folder: string): string {
  const directory = join(brainStateRoot(folder), OPENKNOWLEDGE_DIR, LOCAL_DIR);
  return join(directory, locatorFileNameIn(directory) ?? brainLocatorFileName());
}

export function isMissingPathError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

export class UnsafeBrainMetadataError extends Error {
  readonly code = 'unsafe-brain-metadata' satisfies BrainOpenRefusalCode;
  readonly path: string;

  constructor(path: string) {
    super(
      `OpenKnowledge did not open the folder because ${path} is a symbolic link or is not a folder, and OpenKnowledge does not read or write brain files through it. Replace it with a real folder, then open the folder again.`,
    );
    this.name = 'UnsafeBrainMetadataError';
    this.path = path;
  }
}

export class UnreadableBrainMetadataError extends Error {
  readonly code = 'unreadable-brain-metadata' satisfies BrainOpenRefusalCode;
  readonly path: string;

  constructor(path: string, cause: NodeJS.ErrnoException) {
    super(
      `OpenKnowledge did not open the folder because it is not allowed to read ${path} (${cause.code}). Make sure your account can read it, then open the folder again.`,
      { cause },
    );
    this.name = 'UnreadableBrainMetadataError';
    this.path = path;
  }
}

export function refuseUnreadable(path: string, error: unknown): void {
  const denied = error as NodeJS.ErrnoException | null;
  if (denied?.code === 'EACCES' || denied?.code === 'EPERM')
    throw new UnreadableBrainMetadataError(path, denied);
}

function presentIn(directory: string, name: string): boolean {
  try {
    lstatSync(join(directory, name));
    return true;
  } catch (error) {
    return !isMissingPathError(error);
  }
}

export function locatorFileNameIn(directory: string): string | null {
  const [name, earlier] = brainLocatorFileNames();
  if (presentIn(directory, name)) return name;
  if (presentIn(directory, earlier)) return earlier;
  return presentIn(directory, name) ? name : null;
}

export function renamedLocatorName(directory: string, name: string, error: unknown): string | null {
  const [brainName, earlier] = brainLocatorFileNames();
  return name === earlier && isMissingPathError(error) && presentIn(directory, brainName)
    ? brainName
    : null;
}

export function earlierLocatorDirectory(folder: string): string | null {
  if (brainStateRoot(folder) === folder) return null;
  let directory = folder;
  try {
    for (const segment of [OPENKNOWLEDGE_DIR, LOCAL_DIR]) {
      directory = join(directory, segment);
      if (!lstatSync(directory).isDirectory()) return null;
    }
  } catch (error) {
    if (isMissingPathError(error)) return null;
    refuseUnreadable(dirname(directory), error);
    throw error;
  }
  return directory;
}

export function readLocatorFileSync(path: string, ceiling: LocatorVersionCeiling): BrainLocator {
  let stat: Stats;
  try {
    stat = lstatSync(path);
  } catch (error) {
    if (!isMissingPathError(error)) refuseUnreadable(dirname(path), error);
    throw error;
  }
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Project locator is unsafe');
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    refuseUnreadable(path, error);
    throw error;
  }
  return parseBrainLocator(JSON.parse(text), ceiling);
}

export function readBrainLocatorSync(
  folder: string,
  ceiling: LocatorVersionCeiling,
): BrainLocator | null {
  const current = readLocatorUnderSync(brainStateRoot(folder), ceiling);
  if (current !== null || earlierLocatorDirectory(folder) === null) return current;
  try {
    const earlier = readLocatorUnderSync(folder, ceiling);
    return earlier && locatorWithConversion(earlier, null);
  } catch (error) {
    if (error instanceof UnrecognisedBrainIdError)
      throw new UnrecognisedBrainIdError(error.projectId, null);
    throw error;
  }
}

export function checkedLocatorDirectory(stateRoot: string): string | null {
  let path = stateRoot;
  try {
    for (const segment of [OPENKNOWLEDGE_DIR, LOCAL_DIR]) {
      path = join(path, segment);
      const stat = lstatSync(path);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new UnsafeBrainMetadataError(path);
    }
    return path;
  } catch (error) {
    if (isMissingPathError(error)) return null;
    refuseUnreadable(dirname(path), error);
    throw error;
  }
}

function readLocatorUnderSync(
  stateRoot: string,
  ceiling: LocatorVersionCeiling,
): BrainLocator | null {
  const directory = checkedLocatorDirectory(stateRoot);
  if (directory === null) return null;
  try {
    const name = locatorFileNameIn(directory);
    if (name === null) return null;
    const read = (file: string): BrainLocator =>
      readLocatorFileSync(join(directory, file), ceiling);
    try {
      return read(name);
    } catch (error) {
      const renamed = renamedLocatorName(directory, name, error);
      if (renamed === null) throw error;
      return read(renamed);
    }
  } catch (error) {
    if (isMissingPathError(error)) return null;
    refuseUnreadable(dirname(directory), error);
    throw error;
  }
}
