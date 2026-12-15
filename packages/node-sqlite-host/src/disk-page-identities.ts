import { type BigIntStats, constants, lstatSync } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { join } from 'node:path';
import { isDocumentOverOpenByteLimit } from '@inkeep/openknowledge-core';
import { fileSignature } from '@inkeep/openknowledge-local-brain';
import {
  extractPageIcon,
  extractPageTitle,
  getLogger,
} from '@inkeep/openknowledge-server/storage-runtime';

const DISK_READ_CONCURRENCY = 16;
const READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

export interface DiskPageIdentity {
  readonly title: string;
  readonly icon?: string;
  readonly size: number;
  readonly isCurrent?: () => boolean;
}

interface IdentitySample {
  readonly signature: string;
  readonly identity: DiskPageIdentity;
  readonly cacheable: boolean;
}

const readable = (stats: BigIntStats): boolean => stats.isFile() && stats.nlink === 1n;

async function readIdentity(path: string, docName: string): Promise<IdentitySample | undefined> {
  const handle = await open(path, READ_FLAGS);
  try {
    const stats = await handle.stat({ bigint: true });
    if (!readable(stats)) return undefined;
    const initialSize = Number(stats.size);
    const startedOversized = isDocumentOverOpenByteLimit(initialSize);
    const data = startedOversized ? await handle.readFile() : await handle.readFile('utf8');
    const after = await handle.stat({ bigint: true });
    if (!readable(after)) return undefined;
    const signature = fileSignature(after);
    const cacheable = fileSignature(stats) === signature;
    const size = typeof data === 'string' ? initialSize : data.byteLength;
    if (
      !cacheable &&
      (!startedOversized ||
        !isDocumentOverOpenByteLimit(size) ||
        !isDocumentOverOpenByteLimit(Number(after.size)))
    ) {
      return undefined;
    }
    const content = typeof data === 'string' ? data : data.toString('utf8');
    const icon = extractPageIcon(content);
    return {
      signature,
      cacheable,
      identity: {
        title: extractPageTitle(content, docName),
        size,
        ...(icon === undefined ? {} : { icon }),
      },
    };
  } finally {
    await handle.close();
  }
}

export function createDiskPageIdentityReader(
  contentDir: string,
  relPathOf: (docName: string) => string | undefined,
): (docNames: readonly string[]) => Promise<ReadonlyMap<string, DiskPageIdentity>> {
  const log = getLogger('local-folder-host');
  const cache = new Map<
    string,
    Pick<IdentitySample, 'signature' | 'identity'> & { readonly relPath: string }
  >();
  const warned = new Set<string>();
  const unreadable = (docName: string, error: unknown): undefined => {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' && !warned.has(docName)) {
      warned.add(docName);
      log.warn(
        { err: error, docName },
        'A listed page kept its stored title and size because its file could not be read; the next listing tries again',
      );
    }
    return undefined;
  };
  const identify = async (docName: string): Promise<DiskPageIdentity | undefined> => {
    const relPath = relPathOf(docName);
    if (relPath === undefined) {
      cache.delete(docName);
      return undefined;
    }
    const path = join(contentDir, relPath);
    let stats: BigIntStats;
    try {
      stats = await lstat(path, { bigint: true });
    } catch (error) {
      cache.delete(docName);
      return unreadable(docName, error);
    }
    if (!readable(stats)) return undefined;
    const signature = fileSignature(stats);
    const cached = cache.get(docName);
    if (cached?.relPath === relPath && cached.signature === signature) return cached.identity;
    let sample: IdentitySample | undefined;
    try {
      sample = await readIdentity(path, docName);
    } catch (error) {
      cache.delete(docName);
      return unreadable(docName, error);
    }
    if (sample === undefined) {
      cache.delete(docName);
      return undefined;
    }
    const { signature: observedSignature } = sample;
    const identity = isDocumentOverOpenByteLimit(sample.identity.size)
      ? {
          ...sample.identity,
          isCurrent: () => {
            if (relPathOf(docName) !== relPath) return false;
            try {
              const current = lstatSync(path, { bigint: true, throwIfNoEntry: false });
              return (
                current !== undefined &&
                readable(current) &&
                fileSignature(current) === observedSignature
              );
            } catch (error) {
              unreadable(docName, error);
              return false;
            }
          },
        }
      : sample.identity;
    warned.delete(docName);
    if (sample.cacheable) cache.set(docName, { relPath, signature: observedSignature, identity });
    else cache.delete(docName);
    return identity;
  };
  return async (docNames) => {
    const identities = new Map<string, DiskPageIdentity>();
    let next = 0;
    const readNext = async (): Promise<void> => {
      for (let index = next++; index < docNames.length; index = next++) {
        const docName = docNames[index];
        if (docName === undefined) continue;
        const identity = await identify(docName);
        if (identity !== undefined) identities.set(docName, identity);
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(DISK_READ_CONCURRENCY, docNames.length) }, readNext),
    );
    return identities;
  };
}
