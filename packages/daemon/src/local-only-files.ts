import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFileSync } from '@inkeep/openknowledge-core/server';
import {
  type AssetHold,
  cloudNameFold,
  type HoldReason,
  type PathFold,
  pathFold,
} from './asset-model.ts';
import { isMissingEntry } from './errno.ts';

export const LOCAL_ONLY_FILE = 'local-only.json';

const ACKNOWLEDGED_REASONS: ReadonlySet<HoldReason> = new Set([
  'too-large',
  'unsupported-file',
  'empty-file',
]);

interface LocalOnlyFile {
  readonly relPath: string;
  readonly size: number;
  readonly mtimeMs: number;
  readonly sha256: string | null;
}

export interface LocalOnlyFiles {
  covers(hold: AssetHold): boolean;
  keeps(relPath: string): boolean;
}

export function writeLocalOnlyFiles(
  stateDir: string,
  kept: readonly string[],
  moved: readonly { readonly relPath: string }[],
): void {
  const keptNames = new Set(kept.map(cloudNameFold));
  const keptPaths = new Set(kept.map(pathFold));
  const movedTwins = moved
    .filter(
      ({ relPath }) => keptNames.has(cloudNameFold(relPath)) && !keptPaths.has(pathFold(relPath)),
    )
    .map(({ relPath }) => relPath);
  atomicWriteFileSync(
    join(stateDir, LOCAL_ONLY_FILE),
    `${JSON.stringify({ version: 1, files: [], kept, movedTwins }, null, 2)}\n`,
    { mode: 0o600 },
  );
}

function parseEntry(value: unknown): LocalOnlyFile | null {
  if (typeof value !== 'object' || value === null) return null;
  const entry = value as Record<string, unknown>;
  if (typeof entry.relPath !== 'string' || entry.relPath.length === 0) return null;
  if (typeof entry.size !== 'number' || typeof entry.mtimeMs !== 'number') return null;
  if (entry.sha256 !== null && typeof entry.sha256 !== 'string') return null;
  return {
    relPath: entry.relPath,
    size: entry.size,
    mtimeMs: entry.mtimeMs,
    sha256: entry.sha256,
  };
}

export function readLocalOnlyFiles(stateDir: string): LocalOnlyFiles {
  const byFold = new Map<PathFold, LocalOnlyFile>();
  const kept = new Set<string>();
  const movedTwins = new Set<PathFold>();
  try {
    const parsed = JSON.parse(readFileSync(join(stateDir, LOCAL_ONLY_FILE), 'utf-8')) as {
      version?: unknown;
      files?: unknown;
      kept?: unknown;
      movedTwins?: unknown;
    };
    if (parsed.version === 1 && Array.isArray(parsed.files)) {
      for (const raw of parsed.files) {
        const entry = parseEntry(raw);
        if (entry === null) continue;
        byFold.set(pathFold(entry.relPath), entry);
        kept.add(cloudNameFold(entry.relPath));
      }
    }
    if (parsed.version === 1 && Array.isArray(parsed.kept)) {
      for (const relPath of parsed.kept) {
        if (typeof relPath === 'string' && relPath.length > 0) kept.add(cloudNameFold(relPath));
      }
    }
    if (parsed.version === 1 && Array.isArray(parsed.movedTwins)) {
      for (const relPath of parsed.movedTwins) {
        if (typeof relPath === 'string') movedTwins.add(pathFold(relPath));
      }
    }
  } catch (err) {
    if (!isMissingEntry(err) && !(err instanceof SyntaxError)) throw err;
  }
  return {
    covers(hold) {
      if (!ACKNOWLEDGED_REASONS.has(hold.reason)) return false;
      const entry = byFold.get(pathFold(hold.relPath));
      if (entry === undefined) return false;
      const { fingerprint } = hold;
      if (fingerprint.kind === 'bytes') return entry.sha256 === fingerprint.sha256;
      if (fingerprint.kind === 'stat')
        return entry.size === fingerprint.hints.size && entry.mtimeMs === fingerprint.hints.mtimeMs;
      return false;
    },
    keeps(relPath) {
      return kept.has(cloudNameFold(relPath)) && !movedTwins.has(pathFold(relPath));
    },
  };
}
