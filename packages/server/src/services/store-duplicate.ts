import { isTextDocumentBareName } from '@inkeep/openknowledge-core';
import * as Y from 'yjs';
import type { RawWriterId } from '../agent-id.ts';
import type { AgentSessionManager } from '../agent-sessions.ts';
import {
  assertBrainMutationAuthority,
  type BrainActionAuthority,
} from '../brain-action-authority.ts';
import { getLogger } from '../runtime-logger.ts';
import type { ContentPathAdmission } from '../server-content-policy.ts';
import type { DocumentReadService } from '../storage/document-read-service.ts';
import type {
  CollaborationPersistence,
  DocFileSuffix,
  DocMutationAttribution,
  DocName,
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

type DuplicateRefusal = 'not-found' | 'type-mismatch' | 'already-exists' | 'reserved-name';

type DuplicateOutcome =
  | {
      readonly ok: true;
      readonly kind: 'file' | 'folder';
      readonly path: string;
      readonly duplicatedDocNames: readonly string[];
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

export type StoreDuplicate = (
  kind: 'file' | 'folder',
  path: string,
  attribution: DocMutationAttribution,
  authority?: BrainActionAuthority,
  suppliedWriterId?: RawWriterId,
  expectedDocId?: string,
) => Promise<DuplicateOutcome>;

interface StoreDuplicateRegistry {
  idForName: DocRegistry['idForName'];
  folderGraph: DocRegistry['folderGraph'];
  catalogSnapshot?: DocRegistry['catalogSnapshot'];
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
  readonly admit?: (names: readonly DocName[]) => Promise<{ finish(): Promise<void> }>;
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
    kind,
    sourcePath,
    attribution,
    authority,
    suppliedWriterId,
    expectedDocId,
  ) {
    assertBrainMutationAuthority(authority);
    const { registry } = deps;
    const docExists = (name: string) => registry.idForName(name) !== undefined;
    const folders = registry.folderGraph();
    const folderExists = (path: string) => folders.some((folder) => folder.path === path);

    const sources: { name: DocName; suffix: DocFileSuffix }[] = [];
    const sourceFolders: string[] = [];
    const sourceAssets: string[] = [];
    if (kind === 'file') {
      if (!docExists(sourcePath))
        return { ok: false, reason: folderExists(sourcePath) ? 'type-mismatch' : 'not-found' };
      if (expectedDocId !== undefined && registry.idForName(sourcePath) !== expectedDocId)
        return { ok: false, reason: 'not-found' };
      const suffixOf = new Map(
        (registry.catalogSnapshot?.() ?? []).map((entry) => [entry.name, entry.suffix]),
      );
      const suffix = suffixOf.get(sourcePath) ?? '.md';
      deps.admitContentPath?.(`${sourcePath}${suffix}`, 'entry');
      sources.push({ name: sourcePath, suffix });
    } else {
      if (!folderExists(sourcePath))
        return { ok: false, reason: docExists(sourcePath) ? 'type-mismatch' : 'not-found' };
      deps.admitContentPath?.(sourcePath, 'subtree');
      const suffixOf = new Map(
        (registry.catalogSnapshot?.() ?? []).map((entry) => [entry.name, entry.suffix]),
      );
      for (const folder of folders) {
        if (folder.path !== sourcePath && !folder.path.startsWith(`${sourcePath}/`)) continue;
        sourceFolders.push(folder.path);
        for (const name of folder.docs) sources.push({ name, suffix: suffixOf.get(name) ?? '.md' });
        for (const asset of folder.assets ?? [])
          if (asset.state === undefined) sourceAssets.push(asset.path);
      }
    }
    if (sources.length > maxDocs) return { ok: false, reason: 'too-large' };

    const linkedOnDisk = (path: string) => deps.findSymlink?.(path) !== undefined;
    const clashesWithSibling = (path: string) => registry.clashingSibling?.(path) !== undefined;
    const destinationTaken =
      kind === 'file'
        ? (name: string) => {
            const file = `${name}${sources[0]?.suffix ?? '.md'}`;
            return docExists(name) || clashesWithSibling(file) || linkedOnDisk(file);
          }
        : (path: string) =>
            folderExists(path) || docExists(path) || clashesWithSibling(path) || linkedOnDisk(path);
    const source = sources[0];
    const duplicateSourcePath =
      source?.suffix === '' && isTextDocumentBareName(sourcePath)
        ? `${sourcePath}.txt`
        : sourcePath;
    const destinationRoot =
      kind === 'file' && source?.suffix === ''
        ? nextAvailableDuplicateAssetPath(duplicateSourcePath, destinationTaken)
        : nextAvailableDuplicateDocName(sourcePath, destinationTaken).docName;
    const rebase = (path: string) =>
      kind === 'file' ? destinationRoot : destinationRoot + path.slice(sourcePath.length);

    const writes: StagedDocumentWrite[] = [];
    const nonemptyCopies = new Set<DocName>();
    for (const source of sources) {
      const read = await deps.readService.readDoc(source.name);
      if (!read.ok) return { ok: false, reason: 'not-found' };
      const bytes = new TextEncoder().encode(read.content).byteLength;
      if (bytes > maxDocBytes)
        return { ok: false, reason: 'too-large', size: { bytes, maxBytes: maxDocBytes } };
      writes.push({ documentName: rebase(source.name), update: seedUpdate(read.content) });
      if (read.content !== '') nonemptyCopies.add(rebase(source.name));
    }

    const createdDocs = sources.map((source) => ({
      name: rebase(source.name),
      suffix: source.suffix,
    }));
    const destinations = [
      ...sourceFolders.map(rebase),
      ...createdDocs.map(({ name, suffix }) => `${name}${suffix}`),
    ];
    refuseSymlinkedPaths(deps.findSymlink, 'destination', destinations);
    for (const destination of destinations) deps.admitContentPath?.(destination, 'entry');
    const catalog: ExecCatalogRequest = {
      origin: 'http',
      deletedDocs: [],
      deletedFolders: [],
      renamedDocs: [],
      createdFolders: sourceFolders.map(rebase),
      createdDocs,
      createdAssets: sourceAssets.map((path) => ({ from: path, to: rebase(path) })),
      attribution,
    };

    const owner = await deps.admit?.([
      ...createdDocs.map((entry) => entry.name),
      ...catalog.createdFolders,
      ...catalog.createdAssets.map((copy) => copy.to),
    ]);
    try {
      return await registry.runExecCommit<DuplicateOutcome>(async (plan) => {
        if (expectedDocId !== undefined && registry.idForName(sourcePath) !== expectedDocId)
          return { ok: false, reason: 'not-found' };
        if (!plan.ok && plan.reason === 'case-clash') {
          const clashed = createdDocs.find((entry) => entry.name === plan.subject);
          return {
            ok: false,
            reason: 'case-clash',
            path: clashed === undefined ? plan.subject : `${clashed.name}${clashed.suffix}`,
            clashesWith: plan.clashesWith,
          };
        }
        if (!plan.ok)
          return {
            ok: false,
            reason:
              plan.reason === 'duplicate' || plan.reason === 'name-collision'
                ? 'already-exists'
                : plan.reason === 'reserved-name'
                  ? 'reserved-name'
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
            created: createdDocs.map((entry) => entry.name),
            changedFolders: catalog.createdFolders,
            changedAssets: sourceAssets.map(rebase),
          });
          await unloadResidents(deps.residents, outcome.unsettled);
        });
        return {
          ok: true,
          kind,
          path: destinationRoot,
          duplicatedDocNames: createdDocs.map((entry) => entry.name).sort(),
        };
      }, catalog);
    } finally {
      await owner?.finish();
    }
  };
}
