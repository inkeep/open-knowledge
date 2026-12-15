import { createHash } from 'node:crypto';
import { createReadStream, readFileSync } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { atomicWriteFileSync } from '@inkeep/openknowledge-core/server';
import { type AssetHold, type HoldReason, type PathFold, pathFold } from './asset-model.ts';
import { isMissingEntry } from './errno.ts';

export const LOCAL_ONLY_FILE = 'local-only.json';

const ACKNOWLEDGED_REASONS: ReadonlySet<HoldReason> = new Set([
  'too-large',
  'unsupported-file',
  'empty-file',
]);

export interface LocalOnlyFile {
  readonly relPath: string;
  readonly size: number;
  readonly mtimeMs: number;
  readonly sha256: string | null;
}

export interface LocalOnlyFiles {
  covers(hold: AssetHold): boolean;
  keeps(relPath: string): boolean;
}

function sha256Of(path: string): Promise<string> {
  return new Promise((settle, fail) => {
    const hash = createHash('sha256');
    createReadStream(path)
      .on('data', (chunk) => hash.update(chunk))
      .on('error', fail)
      .on('end', () => settle(hash.digest('hex')));
  });
}

export async function describeLocalOnlyFiles(
  folder: string,
  relPaths: readonly string[],
): Promise<LocalOnlyFile[]> {
  const described: LocalOnlyFile[] = [];
  for (const relPath of relPaths) {
    const absPath = join(folder, relPath);
    let stats: Awaited<ReturnType<typeof lstat>>;
    try {
      stats = await lstat(absPath);
    } catch (err) {
      if (isMissingEntry(err)) continue;
      throw err;
    }
    if (!stats.isFile()) continue;
    described.push({
      relPath,
      size: stats.size,
      mtimeMs: stats.mtimeMs,
      sha256: await sha256Of(absPath),
    });
  }
  return described;
}

export function writeLocalOnlyFiles(
  stateDir: string,
  files: readonly LocalOnlyFile[],
  kept: readonly string[] = [],
): void {
  atomicWriteFileSync(
    join(stateDir, LOCAL_ONLY_FILE),
    `${JSON.stringify({ version: 1, files, kept }, null, 2)}\n`,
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

function cloudKey(relPath: string): string {
  return pathFold(relPath).toLowerCase();
}

export function readLocalOnlyFiles(stateDir: string): LocalOnlyFiles {
  const byFold = new Map<PathFold, LocalOnlyFile>();
  const kept = new Set<string>();
  try {
    const parsed = JSON.parse(readFileSync(join(stateDir, LOCAL_ONLY_FILE), 'utf-8')) as {
      version?: unknown;
      files?: unknown;
      kept?: unknown;
    };
    if (parsed.version === 1 && Array.isArray(parsed.files)) {
      for (const raw of parsed.files) {
        const entry = parseEntry(raw);
        if (entry !== null) byFold.set(pathFold(entry.relPath), entry);
      }
    }
    if (parsed.version === 1 && Array.isArray(parsed.kept)) {
      for (const relPath of parsed.kept) {
        if (typeof relPath === 'string' && relPath.length > 0) kept.add(cloudKey(relPath));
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
      return kept.has(cloudKey(relPath));
    },
  };
}
