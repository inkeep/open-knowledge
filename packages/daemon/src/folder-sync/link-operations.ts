import type { FolderSyncOperationRefusalReason } from '@inkeep/openknowledge-core/public-api';
import { ManifestBuilder, ManifestProblemError, pathSubjects, SnapshotIndex } from './manifest.ts';
import { effectFor, type FolderSyncSession, targetPath } from './session.ts';

interface LinkChange {
  readonly path: string;
  readonly from: string | null;
  readonly to: string | null;
  readonly replaceFolders: readonly string[];
}

export type LinkSyncOutcome =
  | { readonly kind: 'applied' }
  | { readonly kind: 'cloud-differs'; readonly target: string | null }
  | { readonly kind: 'waiting' }
  | { readonly kind: 'folder-not-empty' }
  | { readonly kind: 'refused'; readonly reason: FolderSyncOperationRefusalReason };

const RESNAPSHOT_REASONS: ReadonlySet<FolderSyncOperationRefusalReason> = new Set([
  'stale_version',
  'identity_changed',
  'destination_conflict',
  'parent_changed',
  'batch_sealed',
]);

export class FolderSyncLinks {
  readonly #session: FolderSyncSession;

  constructor(session: FolderSyncSession) {
    this.#session = session;
  }

  sync(change: LinkChange): Promise<LinkSyncOutcome> {
    const { path, from, to } = change;
    return this.#session.exclusive(async (identity) => {
      const view = new SnapshotIndex(
        (await this.#session.api.snapshot(identity, pathSubjects([path, ...change.replaceFolders])))
          .entries,
      );
      const entry = view.at(path);
      if (entry === undefined || entry.kind === 'unavailable' || entry.kind === 'missing')
        return { kind: 'waiting' };
      const cloud = entry.kind === 'symlink' ? entry.target : null;
      const occupied = entry.kind !== 'symlink' && entry.kind !== 'absent';
      const builder = new ManifestBuilder(view);
      try {
        if (to !== null && cloud === to && !occupied) return { kind: 'applied' };
        if (cloud !== from) return { kind: 'cloud-differs', target: cloud };
        if (occupied) {
          if (
            from !== null ||
            to === null ||
            entry.kind !== 'folder' ||
            !change.replaceFolders.includes(path)
          )
            return { kind: 'waiting' };
          for (const folder of change.replaceFolders) builder.deleteFolder(folder);
        }
        if (cloud !== null) builder.deleteSymlink(path, cloud);
        if (to !== null) builder.createSymlink(path, to);
      } catch (error) {
        if (error instanceof ManifestProblemError) return { kind: 'waiting' };
        throw error;
      }
      const operations = builder.operations();
      const permits = new Map(
        operations.map((operation) => [
          operation.operationId,
          this.#session.gate.require(effectFor(operation.kind), {
            relPath: targetPath(operation),
          }),
        ]),
      );
      const result = await this.#session.runAutomatic(
        identity,
        operations.map((operation) => ({ operation, sourcePath: null })),
        {
          admit: (op) =>
            permits.get(op.operationId) ??
            this.#session.gate.require(effectFor(op.kind), { relPath: targetPath(op.operation) }),
          content: async () => ({ kind: 'none' }),
        },
      );
      if (result.kind === 'applied') return { kind: 'applied' };
      if (result.reason === 'folder_not_empty') return { kind: 'folder-not-empty' };
      if (RESNAPSHOT_REASONS.has(result.reason)) return { kind: 'waiting' };
      return { kind: 'refused', reason: result.reason };
    });
  }
}
