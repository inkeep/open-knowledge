import { type BigIntStats, constants, lstatSync } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { join } from 'node:path';
import { type DocumentPath, isDocumentOverOpenByteLimit } from '@inkeep/openknowledge-core';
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

async function readIdentity(
  path: string,
  documentPath: string,
): Promise<IdentitySample | undefined> {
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
        title: extractPageTitle(content, documentPath),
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
  relPathOf: (documentPath: DocumentPath) => string | undefined,
): (paths: readonly DocumentPath[]) => Promise<ReadonlyMap<DocumentPath, DiskPageIdentity>> {
  const log = getLogger('local-folder-host');
  const cache = new Map<
    DocumentPath,
    Pick<IdentitySample, 'signature' | 'identity'> & { readonly relPath: string }
  >();
  const warned = new Set<DocumentPath>();
  const unreadable = (documentPath: DocumentPath, error: unknown): undefined => {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' && !warned.has(documentPath)) {
      warned.add(documentPath);
      log.warn(
        { err: error, documentPath },
        'A listed page kept its stored title and size because its file could not be read; the next listing tries again',
      );
    }
    return undefined;
  };
  const identify = async (documentPath: DocumentPath): Promise<DiskPageIdentity | undefined> => {
    const relPath = relPathOf(documentPath);
    if (relPath === undefined) {
      cache.delete(documentPath);
      return undefined;
    }
    const path = join(contentDir, relPath);
    let stats: BigIntStats;
    try {
      stats = await lstat(path, { bigint: true });
    } catch (error) {
      cache.delete(documentPath);
      return unreadable(documentPath, error);
    }
    if (!readable(stats)) return undefined;
    const signature = fileSignature(stats);
    const cached = cache.get(documentPath);
    if (cached?.relPath === relPath && cached.signature === signature) return cached.identity;
    let sample: IdentitySample | undefined;
    try {
      sample = await readIdentity(path, documentPath);
    } catch (error) {
      cache.delete(documentPath);
      return unreadable(documentPath, error);
    }
    if (sample === undefined) {
      cache.delete(documentPath);
      return undefined;
    }
    const { signature: observedSignature } = sample;
    const identity = isDocumentOverOpenByteLimit(sample.identity.size)
      ? {
          ...sample.identity,
          isCurrent: () => {
            if (relPathOf(documentPath) !== relPath) return false;
            try {
              const current = lstatSync(path, { bigint: true, throwIfNoEntry: false });
              return (
                current !== undefined &&
                readable(current) &&
                fileSignature(current) === observedSignature
              );
            } catch (error) {
              unreadable(documentPath, error);
              return false;
            }
          },
        }
      : sample.identity;
    warned.delete(documentPath);
    if (sample.cacheable)
      cache.set(documentPath, { relPath, signature: observedSignature, identity });
    else cache.delete(documentPath);
    return identity;
  };
  return async (paths) => {
    const identities = new Map<DocumentPath, DiskPageIdentity>();
    let next = 0;
    const readNext = async (): Promise<void> => {
      for (let index = next++; index < paths.length; index = next++) {
        const documentPath = paths[index];
        if (documentPath === undefined) continue;
        const identity = await identify(documentPath);
        if (identity !== undefined) identities.set(documentPath, identity);
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(DISK_READ_CONCURRENCY, paths.length) }, readNext),
    );
    return identities;
  };
}
