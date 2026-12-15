import type { ReconcileMergeOutcome } from '@inkeep/openknowledge-core';
import type { LocalDiskNameHazard } from '@inkeep/openknowledge-core/asset-naming';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { FolderSyncPause } from '@inkeep/openknowledge-core/schemas/cc1';
import type { KeptBlockCounts } from './reconciliation.ts';

export interface AgentWriteTakeIn {
  readonly kind: 'taken-in';
  readonly mergeOutcome: ReconcileMergeOutcome;
  readonly keptBlocks?: KeptBlockCounts;
  readonly baseBytes: number;
  readonly diskBytes: number;
}

type AgentWriteIntakeRefusal = 'invalid-utf8' | 'document-identity-changed';

export type HeldPathKind = 'file' | 'folder' | 'folders';

export type FailedWriteKind = Exclude<HeldPathKind, 'folders'>;

type AgentWritePathHazard =
  | 'hard-link'
  | 'symlink'
  | 'name-clash'
  | 'file-type'
  | 'outside-file'
  | 'held-unreadable'
  | 'folder-moved-aside'
  | 'publication-failed'
  | LocalDiskNameHazard;

export type AgentWriteIntake =
  | { readonly kind: 'none' }
  | { readonly kind: 'deferred' }
  | { readonly kind: 'refused'; readonly reason: AgentWriteIntakeRefusal }
  | AgentWriteTakeIn;

export type AgentWriteSettle =
  | { readonly saved: true; readonly atSave?: AgentWriteTakeIn }
  | { readonly saved: false; readonly reason: 'held' | 'fenced' | 'late' }
  | { readonly saved: false; readonly reason: 'branch-paused'; readonly pause: FolderSyncPause }
  | {
      readonly saved: false;
      readonly reason: 'conflict';
      readonly intakeRefusal?: 'invalid-utf8';
    }
  | {
      readonly saved: false;
      readonly reason: 'path-held';
      readonly hazard: AgentWritePathHazard;
      readonly heldPath: string;
      readonly heldKind: HeldPathKind;
      readonly cause: string;
    }
  | {
      readonly saved: false;
      readonly reason: 'write-error';
      readonly heldPath: string;
      readonly heldKind: FailedWriteKind;
      readonly cause: string;
    };

export interface AgentWriteDisk {
  beforeWrite(path: DocumentPath, budgetMs: number): Promise<AgentWriteIntake>;
  afterWrite(
    path: DocumentPath,
    options: { readonly intake: boolean; readonly budgetMs: number },
  ): Promise<AgentWriteSettle>;
}
