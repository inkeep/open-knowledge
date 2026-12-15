import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { localBrainDirectory } from '@inkeep/openknowledge-core/brain-discovery';
import type { LocatorVersionCeiling } from '@inkeep/openknowledge-core/server';
import { readBrainSummary } from './brain-summary.ts';
import {
  type BrainLocatorConversion,
  isBrainId,
  NewerBrainLocatorError,
  parseLocatorConversion,
  readBrainLocatorSync,
  UnrecognisedBrainIdError,
} from './locator-read.ts';

const RECORDS_DIRECTORY = 'converted';

export type BrainConversion = BrainLocatorConversion;

export interface BrainConversionRecord extends BrainConversion {
  readonly version: 1;
  readonly root: string;
  readonly device: string;
  readonly inode: string;
  readonly localProjectId: string;
}

export interface BrainConversionStatus extends BrainConversion {
  readonly root: string;
  readonly localProjectId: string | null;
  readonly source: 'record' | 'locator';
}

export function recordsDirectory(stateRoot: string): string {
  return join(stateRoot, RECORDS_DIRECTORY);
}

export function conversionRecordPath(stateRoot: string, rootRealpath: string): string {
  return join(
    recordsDirectory(stateRoot),
    `${createHash('sha256').update(rootRealpath).digest('hex')}.json`,
  );
}

function parseRecord(value: unknown): BrainConversionRecord | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  const conversion = parseLocatorConversion(raw);
  if (
    !conversion ||
    raw.version !== 1 ||
    typeof raw.root !== 'string' ||
    typeof raw.device !== 'string' ||
    typeof raw.inode !== 'string' ||
    typeof raw.localProjectId !== 'string'
  )
    return null;
  return {
    version: 1,
    ...conversion,
    root: raw.root,
    device: raw.device,
    inode: raw.inode,
    localProjectId: raw.localProjectId,
  };
}

function readRecordFile(path: string): BrainConversionRecord | null {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink()) return null;
    return parseRecord(JSON.parse(readFileSync(path, 'utf8')));
  } catch {
    return null;
  }
}

interface ProbedRoot {
  readonly path: string;
  readonly device?: string;
  readonly inode?: string;
}

function probeRoot(root: string): ProbedRoot {
  try {
    const path = realpathSync(root);
    const stat = lstatSync(path, { bigint: true });
    if (!stat.isDirectory()) return { path };
    return { path, device: String(stat.dev), inode: String(stat.ino) };
  } catch {
    return { path: resolve(root) };
  }
}

interface RecordedLocator {
  readonly projectId: string;
  readonly conversion?: BrainLocatorConversion | null;
}

function readLocatorSync(rootPath: string, ceiling: LocatorVersionCeiling): RecordedLocator | null {
  try {
    return readBrainLocatorSync(rootPath, ceiling);
  } catch (error) {
    if (error instanceof NewerBrainLocatorError) throw error;
    if (error instanceof UnrecognisedBrainIdError)
      return { projectId: error.projectId, conversion: error.conversion };
    return null;
  }
}

interface FoundRecord {
  readonly path: string;
  readonly record: BrainConversionRecord;
}

export function recordedBrainConversion(
  stateRoot: string,
  brainId: string,
): BrainConversion | 'unreadable' | null {
  const directory = recordsDirectory(stateRoot);
  let names: string[];
  try {
    names = readdirSync(directory);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return null;
    return 'unreadable';
  }
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const path = join(directory, name);
    const record = readRecordFile(path);
    if (record?.localProjectId === brainId) return conversionOf(record);
    if (!record) {
      const summary = readBrainSummary(localBrainDirectory(stateRoot, brainId));
      if (
        summary?.brainId !== brainId ||
        conversionRecordPath(stateRoot, summary.rootPath) === path
      )
        return 'unreadable';
    }
  }
  return null;
}

export function findRecord(
  stateRoot: string,
  probed: ProbedRoot,
  localBrainId: string | null,
): FoundRecord | null {
  const direct = conversionRecordPath(stateRoot, probed.path);
  const record = readRecordFile(direct);
  if (record && record.root === probed.path) return { path: direct, record };
  if (probed.device === undefined || probed.inode === undefined || localBrainId === null)
    return null;
  let names: string[];
  try {
    names = readdirSync(recordsDirectory(stateRoot));
  } catch {
    return null;
  }
  for (const name of names.sort()) {
    if (!name.endsWith('.json')) continue;
    const path = join(recordsDirectory(stateRoot), name);
    const candidate = readRecordFile(path);
    if (
      candidate &&
      candidate.device === probed.device &&
      candidate.inode === probed.inode &&
      candidate.localProjectId === localBrainId
    )
      return { path, record: candidate };
  }
  return null;
}

export function conversionOf(record: BrainConversionRecord): BrainConversion {
  return {
    state: record.state,
    projectUrl: record.projectUrl,
    cloudProjectId: record.cloudProjectId,
    attemptId: record.attemptId,
    at: record.at,
  };
}

export function conversionStatusSync(
  root: string,
  stateRoot: string,
  ceiling: LocatorVersionCeiling,
): BrainConversionStatus | null {
  const probed = probeRoot(root);
  const locator = readLocatorSync(probed.path, ceiling);
  const found = findRecord(stateRoot, probed, locator?.projectId ?? null);
  const recorded: BrainConversionStatus[] = [];
  if (found)
    recorded.push({
      ...conversionOf(found.record),
      root: probed.path,
      localProjectId: found.record.localProjectId,
      source: 'record',
    });
  if (locator?.conversion)
    recorded.push({
      ...locator.conversion,
      root: probed.path,
      localProjectId: locator.projectId,
      source: 'locator',
    });
  return recorded.find(isFinishableOrFinished) ?? null;
}

function isFinishableOrFinished(conversion: BrainConversionStatus): boolean {
  return conversion.state === 'converted' || isBrainId(conversion.localProjectId);
}

export function isConversionOf(conversion: BrainConversionStatus, brainId: string): boolean {
  return conversion.localProjectId === null || conversion.localProjectId === brainId;
}
