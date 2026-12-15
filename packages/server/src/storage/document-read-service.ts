import type { Document, Hocuspocus } from '@hocuspocus/server';
import type { LifecycleStatus } from '@inkeep/openknowledge-core';
import { LIFECYCLE_ROOT } from '@inkeep/openknowledge-core/constants/doc-lifecycle';
import { documentClosingRefusal } from '../brain-work-budget.ts';
import type { DocExtensions } from '../doc-extensions.ts';
import { residentReadSelection } from '../resident-binding.ts';
import type {
  CollaborationPersistence,
  DocName,
  DocRegistry,
  SeedStrategy,
  StoredHeadVersion,
} from './providers.ts';

type ReadProfile = 'local' | 'cloud';

export type ReadDocResult =
  | {
      readonly ok: true;
      readonly content: string;
      readonly docExt: string;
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
  exists(docName: DocName): boolean;
  admit(docName: DocName): Promise<void>;
  readDoc(docName: DocName): Promise<ReadDocResult>;
  counts(): DocReadOutcomeCounts;
}

export interface DocumentReadServiceDeps {
  readonly docExtensions: Pick<DocExtensions, 'getDocExtension'>;
  readonly hocuspocus: Hocuspocus;
  readonly docRegistry: DocRegistry;
  readonly collaborationPersistence: CollaborationPersistence;
  readonly lifecycleOf: (document: Document | null, docName: DocName) => LifecycleStatus | null;
  readonly admitFromDisk?: (docName: DocName) => Promise<void>;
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
  const { docExtensions, hocuspocus, docRegistry, collaborationPersistence, lifecycleOf } = deps;
  const { admitFromDisk } = deps;
  const profile = profileForStrategy(collaborationPersistence.seedStrategy);
  const counts = { hitLoaded: 0, hitStored: 0, notFound: 0 };

  function exists(docName: DocName): boolean {
    return hocuspocus.documents.has(docName) || docRegistry.idForName(docName) !== undefined;
  }

  async function admit(docName: DocName): Promise<void> {
    if (docRegistry.published?.(docName) === false) throw documentClosingRefusal();
    if (admitFromDisk !== undefined && docRegistry.idForName(docName) === undefined)
      await admitFromDisk(docName);
  }

  async function readDoc(docName: DocName): Promise<ReadDocResult> {
    if (docRegistry.published?.(docName) === false) throw documentClosingRefusal();
    const loaded = hocuspocus.documents.get(docName);
    if (loaded) {
      const selection = residentReadSelection(
        collaborationPersistence.residentLifetimes,
        loaded,
        docName,
        docRegistry.idForName(docName) !== undefined,
      );
      if (selection === 'unavailable') throw documentClosingRefusal();
      if (selection === 'resident') {
        counts.hitLoaded += 1;
        return {
          ok: true,
          content: loaded.getText('source').toString(),
          docExt: docExtensions.getDocExtension(docName),
          lifecycle: lifecycleOf(loaded, docName),
        };
      }
    }
    await admit(docName);
    const stored = await collaborationPersistence.readStoredHead(docName);
    if (!stored.ok) {
      counts.notFound += 1;
      return { ok: false, reason: 'not-found' };
    }
    counts.hitStored += 1;
    return {
      ok: true,
      content: stored.content,
      docExt: docExtensions.getDocExtension(docName),
      lifecycle: lifecycleOf(null, docName),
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
