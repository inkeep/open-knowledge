import type { DocumentPath } from '@inkeep/openknowledge-core';
import {
  getLogger,
  type RenamedAssetMapping,
  type RenamedFolderMapping,
  rewriteStoreRenameReferences,
  storeRenameReferenceDeps,
} from '@inkeep/openknowledge-server';
import { withFileSystemIntake } from '@inkeep/openknowledge-server/brain-action-authority';
import {
  type DocLifetime,
  type ResidentRemoval,
  unloadResidents,
  type WriterActor,
} from '@inkeep/openknowledge-server/storage-runtime';
import type { BrainStorageBundle as ProjectStorageBundle } from '@inkeep/openknowledge-sqlite-storage/brain-storage';
import type { BrainDb as ProjectDb } from '@inkeep/openknowledge-sqlite-storage/db/contract';
import { createRenameCandidateReader } from '@inkeep/openknowledge-sqlite-storage/persistence/rename-candidates';
import type * as Y from 'yjs';
import { movedFolderPath, pathCovers } from './folder-projector.ts';

const log = getLogger('local-moved-references');

export interface LocalMoves {
  readonly docs: { readonly from: DocumentPath; readonly to: DocumentPath }[];
  readonly assets: RenamedAssetMapping[];
  readonly folders: RenamedFolderMapping[];
  readonly keepOwnLinks: DocumentPath[];
}

export type RewriteMovedReferences = (moves: LocalMoves) => Promise<void>;

export function noMoves(): LocalMoves {
  return { docs: [], assets: [], folders: [], keepOwnLinks: [] };
}

function follow<Path extends string>(origins: Map<Path, Path>, from: Path, to: Path): boolean {
  const origin = origins.get(from);
  origins.delete(from);
  if ((origin ?? from) !== to) origins.set(to, origin ?? from);
  return origin !== undefined;
}

export class UnrewrittenMoves {
  readonly #docs = new Map<DocumentPath, DocumentPath>();
  readonly #assets = new Map<string, string>();
  readonly #folders = new Map<string, string>();
  readonly #keepOwnLinks = new Set<DocumentPath>();

  doc(from: DocumentPath, to: DocumentPath, ownLinks: 'rebase' | 'keep'): void {
    this.#keepOwnLinks.delete(from);
    const chained = follow(this.#docs, from, to);
    if (ownLinks === 'keep' && !chained) this.#keepOwnLinks.add(to);
  }

  asset({ fromPath, toPath }: RenamedAssetMapping): void {
    follow(this.#assets, fromPath, toPath);
  }

  folder({ fromFolder, toFolder }: RenamedFolderMapping): void {
    const move = { from: fromFolder, to: toFolder };
    const inside = [...this.#folders].filter(
      ([current]) => current !== fromFolder && pathCovers(fromFolder, current),
    );
    for (const [current, origin] of inside) {
      this.#folders.delete(current);
      const carried = movedFolderPath(move, current);
      if (carried !== origin) this.#folders.set(carried, origin);
    }
    let holder: readonly [string, string] | undefined;
    for (const entry of this.#folders)
      if (
        pathCovers(entry[0], fromFolder) &&
        (holder === undefined || entry[0].length > holder[0].length)
      )
        holder = entry;
    const origin =
      holder === undefined
        ? fromFolder
        : movedFolderPath({ from: holder[0], to: holder[1] }, fromFolder);
    this.#folders.delete(fromFolder);
    if (origin !== toFolder) this.#folders.set(toFolder, origin);
  }

  take(): LocalMoves {
    const moves: LocalMoves = {
      docs: [...this.#docs].map(([to, from]) => ({ from, to })),
      assets: [...this.#assets].map(([toPath, fromPath]) => ({ fromPath, toPath })),
      folders: [...this.#folders].map(([toFolder, fromFolder]) => ({ fromFolder, toFolder })),
      keepOwnLinks: [...this.#keepOwnLinks],
    };
    this.#docs.clear();
    this.#assets.clear();
    this.#folders.clear();
    this.#keepOwnLinks.clear();
    return moves;
  }
}

function hasMoves(moves: LocalMoves): boolean {
  return moves.docs.length > 0 || moves.assets.length > 0 || moves.folders.length > 0;
}

const UNBOUNDED_RENAME_BUDGET = {
  pages: Number.POSITIVE_INFINITY,
  bytes: Number.POSITIVE_INFINITY,
} as const;

export function movedReferenceRewriter(options: {
  readonly db: ProjectDb;
  readonly storage: Pick<ProjectStorageBundle, 'docRegistry' | 'collaborationPersistence'>;
  readonly bindingId: string;
  readonly writer?: WriterActor;
  readonly residents: () => ReadonlyMap<string, Y.Doc>;
  readonly unloadResident: (
    path: DocumentPath,
    removal?: ResidentRemoval,
    removed?: DocLifetime,
  ) => Promise<void>;
  readonly holdDocument?: (docId: string) => boolean;
}): RewriteMovedReferences {
  const { storage, holdDocument } = options;
  const fencedCandidates = createRenameCandidateReader({
    db: options.db,
    registry: storage.docRegistry,
  });
  const attribution = {
    actor: 'file-system',
    session: `filesync:${options.bindingId}`,
    summary: undefined,
    ...(options.writer === undefined ? {} : { writer: options.writer }),
  };
  return async (moves) => {
    if (!hasMoves(moves)) return;
    const documents = options.residents();
    const deps = storeRenameReferenceDeps({
      docRegistry: storage.docRegistry,
      persistence: storage.collaborationPersistence,
      documents,
      candidates: { fencedCandidates, renameBudget: UNBOUNDED_RENAME_BUDGET },
      unloadResidents: (unsettled) =>
        unloadResidents(
          { open: async (name) => documents.get(name), unload: options.unloadResident },
          unsettled,
        ),
      ...(holdDocument === undefined
        ? {}
        : {
            rewritesPage: (path: DocumentPath) => {
              const docId = storage.docRegistry.idForPath(path);
              return docId === undefined || !holdDocument(docId);
            },
          }),
    });
    if (deps === undefined) throw new Error('Local storage cannot rewrite links to moved files');
    const report = await withFileSystemIntake(() =>
      rewriteStoreRenameReferences(
        deps,
        moves.docs,
        moves.assets,
        moves.folders,
        attribution,
        undefined,
        new Set(moves.keepOwnLinks),
      ),
    );
    if (report.skipped.length > 0 || report.notRewritten !== undefined)
      log.warn(
        {
          movedPages: moves.docs.length,
          movedAttachments: moves.assets.length,
          movedFolders: moves.folders.length,
          rewrittenPages: report.rewritten.length,
          skippedPages: report.skipped.length,
          ...(report.notRewritten === undefined
            ? {}
            : { notRewritten: report.notRewritten.reason }),
        },
        'links to files moved outside the app were not all rewritten',
      );
  };
}
