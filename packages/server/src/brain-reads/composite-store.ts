import type {
  BrainReadVersion,
  DocumentMetadataResult,
} from '@inkeep/openknowledge-core/brain-reads';
import type { BrainReadStore } from './store.ts';

export type BrainReadAuthority = Pick<BrainReadStore, 'metadata'>;

type ReplicaMetadataAtLeastPinned = Pick<BrainReadStore, 'metadata'>;

export type BrainReadListing = Pick<BrainReadStore, 'catalog' | 'candidates'>;

export type BrainTextCopy = {
  read(documentId: string, version: BrainReadVersion): Promise<string | undefined>;
};

export type CompositeBrainReadStoreOptions = {
  readonly authority: BrainReadAuthority;
  readonly replica?: ReplicaMetadataAtLeastPinned;
  readonly listing: BrainReadListing;
  readonly copy: BrainTextCopy;
  readonly fallback: BrainReadStore['read'];
  readonly catchUp?: (documentId: string, version: BrainReadVersion) => Promise<void>;
};

type MetadataLookup = (
  from: BrainReadAuthority,
) => Promise<Map<string, DocumentMetadataResult>> | undefined;

export function createCompositeBrainReadStore(
  options: CompositeBrainReadStoreOptions,
): BrainReadStore {
  const { authority, listing, copy, fallback, catchUp } = options;
  const replica = options.replica ?? authority;
  async function metadataFor(
    request: Parameters<BrainReadStore['read']>[0],
    prefetched: MetadataLookup,
  ) {
    const from = request.source === 'mirror' ? replica : authority;
    return (
      (await prefetched(from))?.get(request.documentId) ??
      (await from.metadata([request.documentId]))[0]
    );
  }
  async function readCopy(documentId: string, version: BrainReadVersion) {
    const text = await copy.read(documentId, version);
    if (text !== undefined || catchUp === undefined) return text;
    await catchUp(documentId, version);
    return copy.read(documentId, version);
  }
  async function read(
    request: Parameters<BrainReadStore['read']>[0],
    prefetched: MetadataLookup,
  ): ReturnType<BrainReadStore['read']> {
    const metadata = await metadataFor(request, prefetched);
    if (metadata?.status !== 'ok') return { status: 'not-found' };
    if (request.source === 'mirror') {
      const version = metadata.mirror?.version;
      if (version === undefined) return { status: 'mirror-unavailable' };
      const text = await readCopy(request.documentId, version);
      return text === undefined
        ? { status: 'mirror-unavailable' }
        : { status: 'ok', text, version };
    }
    const current = metadata.persistedVersion;
    if (current === null) return { status: 'not-found' };
    const version = request.version ?? current;
    if (version.epoch !== current.epoch || version.seq > current.seq)
      return {
        status: 'version-unavailable',
        requestedVersion: version,
        currentVersion: current,
      };
    const text = await readCopy(request.documentId, version);
    if (text !== undefined) return { status: 'ok', text, version };
    return fallback({ documentId: request.documentId, source: 'persisted', version });
  }
  return {
    catalog: () => listing.catalog(),
    metadata: (documentIds) => authority.metadata(documentIds),
    candidates: (input) => listing.candidates(input),
    async prefetch(documentIds) {
      const batches = new Map<BrainReadAuthority, Promise<Map<string, DocumentMetadataResult>>>();
      const prefetched: MetadataLookup = (from) => {
        let batch = batches.get(from);
        if (batch === undefined) {
          batch = from
            .metadata(documentIds)
            .then((results) => new Map(results.map((result) => [result.documentId, result])));
          batches.set(from, batch);
        }
        return batch;
      };
      return { read: (request) => read(request, prefetched) };
    },
    read: (request) => read(request, () => undefined),
  };
}
