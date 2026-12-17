import type { Document, Hocuspocus } from '@hocuspocus/server';
import type { LifecycleStatus } from '@inkeep/openknowledge-core';
import { LIFECYCLE_ROOT } from '@inkeep/openknowledge-core/constants/doc-lifecycle';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { documentClosingRefusal } from '../brain-work-budget.ts';
import { residentReadSelection } from '../resident-binding.ts';
import type {
  CollaborationPersistence,
  DocRegistry,
  SeedStrategy,
  StoredHeadVersion,
} from './providers.ts';

type ReadProfile = 'local' | 'cloud';

export type ReadDocResult =
  | {
      readonly ok: true;
      readonly content: string;
      readonly lifecycle: LifecycleStatus | null;
      readonly version?: StoredHeadVersion;
    }
  | { readonly ok: false; readonly reason: 'not-found' };

export interface DocReadOutcomeCounts {
  readonly hitLoaded: number;
  readonly hitStored: number;
  readonly notFound: number;
  readonly profile: ReadProfile;
}

export interface DocumentReadService {
  exists(documentPath: DocumentPath): boolean;
  admit(documentPath: DocumentPath): Promise<void>;
  readDoc(documentPath: DocumentPath): Promise<ReadDocResult>;
  counts(): DocReadOutcomeCounts;
}

export interface DocumentReadServiceDeps {
  readonly hocuspocus: Hocuspocus;
  readonly docRegistry: DocRegistry;
  readonly collaborationPersistence: CollaborationPersistence;
  readonly lifecycleOf: (
    document: Document | null,
    documentPath: DocumentPath,
  ) => LifecycleStatus | null;
  readonly admitFromDisk?: (documentPath: DocumentPath) => Promise<void>;
}

function profileForStrategy(strategy: SeedStrategy): ReadProfile {
  return strategy === 'file-is-truth' ? 'local' : 'cloud';
}

export function lifecycleFromDocumentMap(document: Document): LifecycleStatus | null {
  const lifecycleMap = document.getMap(LIFECYCLE_ROOT);
  const status = lifecycleMap.get('status');
  if (typeof status !== 'string' || status.length === 0) return null;
  const reason = lifecycleMap.get('reason');
  return { status, reason: typeof reason === 'string' ? reason : '' };
}

export function createDocumentReadService(deps: DocumentReadServiceDeps): DocumentReadService {
  const { hocuspocus, docRegistry, collaborationPersistence, lifecycleOf } = deps;
  const { admitFromDisk } = deps;
  const profile = profileForStrategy(collaborationPersistence.seedStrategy);
  const counts = { hitLoaded: 0, hitStored: 0, notFound: 0 };

  function exists(documentPath: DocumentPath): boolean {
    return (
      hocuspocus.documents.has(documentPath) || docRegistry.idForPath(documentPath) !== undefined
    );
  }

  async function admit(documentPath: DocumentPath): Promise<void> {
    if (docRegistry.published?.(documentPath) === false) throw documentClosingRefusal();
    if (admitFromDisk !== undefined && docRegistry.idForPath(documentPath) === undefined)
      await admitFromDisk(documentPath);
  }

  async function readDoc(documentPath: DocumentPath): Promise<ReadDocResult> {
    if (docRegistry.published?.(documentPath) === false) throw documentClosingRefusal();
    const loaded = hocuspocus.documents.get(documentPath);
    if (loaded) {
      const selection = residentReadSelection(
        collaborationPersistence.residentLifetimes,
        loaded,
        documentPath,
        docRegistry.idForPath(documentPath) !== undefined,
      );
      if (selection === 'unavailable') throw documentClosingRefusal();
      if (selection === 'resident') {
        counts.hitLoaded += 1;
        return {
          ok: true,
          content: loaded.getText('source').toString(),
          lifecycle: lifecycleOf(loaded, documentPath),
        };
      }
    }
    await admit(documentPath);
    const stored = await collaborationPersistence.readStoredHead(documentPath);
    if (!stored.ok) {
      counts.notFound += 1;
      return { ok: false, reason: 'not-found' };
    }
    counts.hitStored += 1;
    return {
      ok: true,
      content: stored.content,
      lifecycle: lifecycleOf(null, documentPath),
      version: stored.version,
    };
  }

  return {
    exists,
    admit,
    readDoc,
    counts: () => ({ ...counts, profile }),
  };
}
