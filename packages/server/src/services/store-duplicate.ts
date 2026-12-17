import { isTextDocumentBareName } from '@inkeep/openknowledge-core';
import { type DocumentPath, storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import * as Y from 'yjs';
import type { RawWriterId } from '../agent-id.ts';
import type { AgentSessionManager } from '../agent-sessions.ts';
import {
  assertBrainMutationAuthority,
  type BrainActionAuthority,
} from '../brain-action-authority.ts';
import { isSupportedDocFile } from '../doc-extensions.ts';
import { getLogger } from '../runtime-logger.ts';
import type { ContentPathAdmission } from '../server-content-policy.ts';
import type { DocumentReadService } from '../storage/document-read-service.ts';
import type {
  CollaborationPersistence,
  DocMutationAttribution,
  DocRegistry,
  ExecCatalogRequest,
  ResidentDocuments,
  StagedDocumentWrite,
} from '../storage/providers.ts';
import { unloadResidents } from '../storage/providers.ts';
import { refuseSymlinkedPaths, type SymlinkFinder } from '../symlinked-path-refusal.ts';
import {
  nextAvailableDuplicateAssetPath,
  nextAvailableDuplicateDocName,
} from './duplicate-name.ts';
import type { ExecCommitSettlement } from './exec-settlement.ts';
import type { LifecycleCleanupFailure } from './lifecycle-cleanup.ts';

type DuplicateRefusal =
  | 'not-found'
  | 'type-mismatch'
  | 'already-exists'
  | 'reserved-name'
  | 'invalid-name';

type DuplicateOutcome =
  | {
      readonly ok: true;
      readonly kind: 'file' | 'folder';
      readonly path: string;
      readonly duplicatedDocNames: readonly DocumentPath[];
    }
  | { readonly ok: false; readonly reason: DuplicateRefusal }
  | {
      readonly ok: false;
      readonly reason: 'too-large';
      readonly size?: { readonly bytes: number; readonly maxBytes: number };
    }
  | {
      readonly ok: false;
      readonly reason: 'case-clash';
      readonly path: string;
      readonly clashesWith: string;
    };

export type DuplicateSource =
  | {
      readonly kind: 'file';
      readonly path: DocumentPath;
      readonly assertContent?: (content: string) => void;
    }
  | { readonly kind: 'folder'; readonly path: string; readonly assertFolder?: () => void };

export type StoreDuplicate = (
  source: DuplicateSource,
  attribution: DocMutationAttribution,
  authority?: BrainActionAuthority,
  suppliedWriterId?: RawWriterId,
  expectedDocId?: string,
) => Promise<DuplicateOutcome>;

interface StoreDuplicateRegistry {
  idForPath: DocRegistry['idForPath'];
  folderGraph: DocRegistry['folderGraph'];
  resolvePath: DocRegistry['resolvePath'];
  clashingSibling?: DocRegistry['clashingSibling'];
  runExecCommit: NonNullable<DocRegistry['runExecCommit']>;
}

export interface StoreDuplicateDeps {
  readonly registry: StoreDuplicateRegistry;
  readonly readService: Pick<DocumentReadService, 'readDoc'>;
  readonly persistence: Required<Pick<CollaborationPersistence, 'commitStagedWrites'>>;
  readonly residents: ResidentDocuments;
  readonly agentCreates: Pick<AgentSessionManager, 'recordAgentCreate'>;
  readonly settle?: (
    settlement: ExecCommitSettlement,
  ) => Promise<readonly LifecycleCleanupFailure[]>;
  readonly maxDocBytes?: number;
  readonly maxDocs?: number;
  readonly admit?: (created: {
    readonly documents: readonly DocumentPath[];
    readonly namespaces: readonly string[];
  }) => Promise<{ finish(): Promise<void> }>;
  readonly findSymlink?: SymlinkFinder;
  readonly admitContentPath?: ContentPathAdmission;
}

const log = getLogger('services:store-duplicate');

const STORE_DUPLICATE_MAX_DOCS = 64;

function seedUpdate(text: string): Uint8Array {
  const doc = new Y.Doc();
  try {
    doc.getText('source').insert(0, text);
    return Y.encodeStateAsUpdate(doc);
  } finally {
    doc.destroy();
  }
}

async function afterCommit(work: () => Promise<void>): Promise<void> {
  try {
    await work();
  } catch (error) {
    log.warn(
      { err: error },
      'the duplicate committed, but settling the file tree and open documents afterwards failed',
    );
  }
}

export function createStoreDuplicate(deps: StoreDuplicateDeps): StoreDuplicate {
  const maxDocBytes = deps.maxDocBytes ?? Number.POSITIVE_INFINITY;
  const maxDocs = deps.maxDocs ?? STORE_DUPLICATE_MAX_DOCS;

  return async function duplicatePath(
    duplicated,
    attribution,
    authority,
    suppliedWriterId,
    expectedDocId,
  ) {
    assertBrainMutationAuthority(authority);
    const { registry } = deps;
    const { kind, path: sourcePath } = duplicated;
    const docExists = (path: string) => registry.resolvePath(path).ok;
    const folders = registry.folderGraph();
    const folderExists = (path: string) => folders.some((folder) => folder.path === path);

    const sources: DocumentPath[] = [];
    const sourceFolders: string[] = [];
    const sourceAssets: string[] = [];
    if (duplicated.kind === 'file') {
      if (registry.idForPath(duplicated.path) === undefined)
        return { ok: false, reason: folderExists(sourcePath) ? 'type-mismatch' : 'not-found' };
      if (expectedDocId !== undefined && registry.idForPath(duplicated.path) !== expectedDocId)
        return { ok: false, reason: 'not-found' };
      deps.admitContentPath?.(sourcePath, 'entry');
      sources.push(duplicated.path);
    } else {
      if (!folderExists(sourcePath))
        return { ok: false, reason: docExists(sourcePath) ? 'type-mismatch' : 'not-found' };
      deps.admitContentPath?.(sourcePath, 'subtree');
      for (const folder of folders) {
        if (folder.path !== sourcePath && !folder.path.startsWith(`${sourcePath}/`)) continue;
        sourceFolders.push(folder.path);
        sources.push(...folder.docs);
        for (const asset of folder.assets ?? [])
          if (asset.state === undefined) sourceAssets.push(asset.path);
      }
    }
    if (sources.length > maxDocs) return { ok: false, reason: 'too-large' };

    const linkedOnDisk = (path: string) => deps.findSymlink?.(path) !== undefined;
    const clashesWithSibling = (path: string) => registry.clashingSibling?.(path) !== undefined;
    const destinationTaken = (path: string) =>
      folderExists(path) || docExists(path) || clashesWithSibling(path) || linkedOnDisk(path);
    const destinationRoot =
      kind === 'file'
        ? nextAvailableDuplicateAssetPath(
            !isSupportedDocFile(sourcePath) && isTextDocumentBareName(sourcePath)
              ? `${sourcePath}.txt`
              : sourcePath,
            destinationTaken,
          )
        : nextAvailableDuplicateDocName(sourcePath, destinationTaken).docName;
    const rebase = (path: string) =>
      kind === 'file' ? destinationRoot : destinationRoot + path.slice(sourcePath.length);
    const rebaseDocument = (path: DocumentPath) => storedDocumentPath(rebase(path));

    const writes: StagedDocumentWrite[] = [];
    const nonemptyCopies = new Set<DocumentPath>();
    let assertSource = duplicated.kind === 'folder' ? duplicated.assertFolder : undefined;
    for (const source of sources) {
      const read = await deps.readService.readDoc(source);
      if (!read.ok) return { ok: false, reason: 'not-found' };
      const bytes = new TextEncoder().encode(read.content).byteLength;
      if (bytes > maxDocBytes)
        return { ok: false, reason: 'too-large', size: { bytes, maxBytes: maxDocBytes } };
      if (duplicated.kind === 'file')
        assertSource = duplicated.assertContent?.bind(null, read.content);
      writes.push({ documentName: rebaseDocument(source), update: seedUpdate(read.content) });
      if (read.content !== '') nonemptyCopies.add(rebaseDocument(source));
    }

    const createdDocs = sources.map(rebaseDocument);
    const destinations = [...sourceFolders.map(rebase), ...createdDocs];
    refuseSymlinkedPaths(deps.findSymlink, 'destination', destinations);
    for (const destination of destinations) deps.admitContentPath?.(destination, 'entry');
    const catalog: ExecCatalogRequest = {
      ...(assertSource && { assertSource }),
      origin: 'http',
      deletedDocs: [],
      deletedFolders: [],
      renamedDocs: [],
      createdFolders: sourceFolders.map(rebase),
      createdDocs,
      createdAssets: sourceAssets.map((path) => ({ from: path, to: rebase(path) })),
      attribution,
    };

    const owner = await deps.admit?.({
      documents: createdDocs,
      namespaces: [...catalog.createdFolders, ...catalog.createdAssets.map((copy) => copy.to)],
    });
    try {
      return await registry.runExecCommit<DuplicateOutcome>(async (plan) => {
        if (
          expectedDocId !== undefined &&
          duplicated.kind === 'file' &&
          registry.idForPath(duplicated.path) !== expectedDocId
        )
          return { ok: false, reason: 'not-found' };
        if (!plan.ok && plan.reason === 'case-clash')
          return {
            ok: false,
            reason: 'case-clash',
            path: plan.subject,
            clashesWith: plan.clashesWith,
          };
        if (!plan.ok)
          return {
            ok: false,
            reason:
              plan.reason === 'duplicate' || plan.reason === 'name-collision'
                ? 'already-exists'
                : plan.reason === 'reserved-name' || plan.reason === 'invalid-name'
                  ? plan.reason
                  : 'not-found',
          };
        const outcome = await deps.persistence.commitStagedWrites({
          writes,
          attribution,
          authority,
          command: `duplicate ${kind} ${sourcePath}`,
          residentDocument: deps.residents.open,
          catalog: { sql: (connection) => plan.sql(connection as never), lineage: plan.docIds },
        });
        if (outcome.kind === 'duplicate') return { ok: false, reason: 'already-exists' };
        if (suppliedWriterId !== undefined)
          for (const [name, { id }] of plan.docIds)
            if (nonemptyCopies.has(name)) deps.agentCreates.recordAgentCreate(id, suppliedWriterId);
        await afterCommit(async () => {
          plan.settle();
          await deps.settle?.({
            deleted: [],
            renamed: [],
            created: createdDocs,
            changedFolders: catalog.createdFolders,
            changedAssets: sourceAssets.map(rebase),
          });
          await unloadResidents(deps.residents, outcome.unsettled);
        });
        return {
          ok: true,
          kind,
          path: destinationRoot,
          duplicatedDocNames: [...createdDocs].sort(),
        };
      }, catalog);
    } finally {
      await owner?.finish();
    }
  };
}
