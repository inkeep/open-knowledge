import type {
  BrainEntry,
  BrainReadVersion,
  DocumentMetadataResult,
} from '@inkeep/openknowledge-core/brain-reads';

export class BrainReadStoreError extends Error {
  readonly code: 'RESOURCE_EXHAUSTED' | 'PRECONDITION_FAILED' | 'SERVICE_UNAVAILABLE';

  constructor(code: BrainReadStoreError['code'], message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ProjectReadStoreError';
    this.code = code;
  }
}

export type BrainReadStore = {
  catalog(): Promise<{ revision: string; entries: BrainEntry[] }>;
  read(request: {
    documentId: string;
    source: 'persisted' | 'mirror';
    version?: BrainReadVersion;
  }): Promise<
    | { status: 'ok'; text: string; version: BrainReadVersion }
    | { status: 'not-found' }
    | { status: 'mirror-unavailable' }
    | {
        status: 'version-unavailable';
        requestedVersion: BrainReadVersion;
        currentVersion: BrainReadVersion | null;
      }
  >;
  metadata(documentIds: string[]): Promise<DocumentMetadataResult[]>;
  prefetch?(documentIds: string[]): Promise<Pick<BrainReadStore, 'read'>>;
  candidates(input: {
    texts: string[];
    revision: string;
    documentIds: string[];
  }): Promise<{ revision: string; documentIds: string[]; coverage?: 'incomplete' }>;
};
