import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { StoredUploadListingState } from '@inkeep/openknowledge-core/uploads';
import type { ExecSearchLiteral } from '../../exec-search-literal.ts';
import type { DocumentCorpusReadService } from '../../storage/document-corpus-read-service.ts';
import type {
  CappedStoredHeads,
  CollaborationPersistence,
  StoredHeadResult,
  StoredHeadStat,
  StoredHeadVersion,
  SymlinkTreeEntry,
} from '../../storage/providers.ts';
import type { BrainCommandInput, BrainCommandResult } from '../brain-shell.ts';
import type { MovesReport, RemoteMovesInput, RunnerReport } from '../exec-report.ts';

export const REMOTE_SHELL_PROTOCOL = 4;

export const RUNNER_SLOT_WAIT_MS = 10_000;

export type { LineMatcherMode } from '../../line-matcher-modes.ts';

export function isReplicaOverloaded(error: unknown): boolean {
  return (error as { overloaded?: unknown } | null)?.overloaded === true;
}

type Registry = BrainCommandInput['store']['registry'];
type RecentlyWritten = Awaited<
  ReturnType<NonNullable<CollaborationPersistence['recentlyWrittenDocs']>>
>;

export interface RemoteShellTreeVersion {
  readonly feedId: string;
  readonly pos: number;
}

export interface RemoteShellHeldUpload {
  readonly uploadId: string;
  readonly assetId: string;
  readonly parentFolderId: string | null;
  readonly name: string;
  readonly nameFold: string;
  readonly ext: string;
  readonly byteLength: number;
  readonly state: StoredUploadListingState;
  readonly updatedAt: number;
}

export interface RemoteShellTreeRef {
  readonly version: RemoteShellTreeVersion;
  readonly uploads: readonly RemoteShellHeldUpload[];
}

export interface RemoteShellTree {
  readonly catalog: ReturnType<Registry['catalogSnapshot']>;
  readonly folders: ReturnType<Registry['folderGraph']>;
  readonly symlinks?: readonly SymlinkTreeEntry[];
}

type RemoteShellStat = Pick<StoredHeadStat, 'size' | 'modifiedAt' | 'version'>;

export interface RemoteShellReplica {
  tree(uploads: readonly RemoteShellHeldUpload[]): Promise<RemoteShellTree | undefined>;
  stats(
    names: readonly DocumentPath[],
  ): Promise<ReadonlyMap<DocumentPath, RemoteShellStat> | undefined>;
  mentions(texts: readonly string[], limit: number): Promise<CappedStoredHeads | undefined>;
}

export interface RemoteShellRequest {
  readonly protocol: number;
  readonly invocationId: string;
  readonly command: string;
  readonly stdin?: string;
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly tree: RemoteShellTreeRef | null;
  readonly connectionId?: string;
  readonly seen: readonly {
    readonly documentPath: DocumentPath;
    readonly version: StoredHeadVersion;
  }[];
  readonly recent: RecentlyWritten;
  readonly base: readonly (readonly [string, StoredHeadVersion])[];
  readonly expectedHeads: readonly (readonly [DocumentPath, StoredHeadVersion])[];
  readonly maxDocBytes: number;
  readonly linkCandidateCap?: number;
  readonly storesFiles?: boolean;
  readonly settlesHeads?: boolean;
  readonly pageGrowthLimit?: number;
  readonly deadlineAt?: number;
  readonly refuseUnreadOverwrites?: boolean;
  readonly report?: { readonly adviseReads: boolean };
}

export type RemoteShellReply =
  | {
      readonly protocol: number;
      readonly invocationId: string;
      readonly outcome: 'ran';
      readonly run: BrainCommandResult;
      readonly report?: RunnerReport;
      readonly searchMs?: number;
      readonly searchLiteral?: ExecSearchLiteral;
    }
  | RemoteShellBusyReply;

export interface RemoteMovesRequest {
  readonly protocol: number;
  readonly invocationId: string;
  readonly tree: RemoteShellTreeRef | null;
  readonly maxDocBytes: number;
  readonly linkCandidateCap?: number;
  readonly deadlineAt?: number;
  readonly moves: RemoteMovesInput;
}

export type RemoteMovesReply =
  | {
      readonly protocol: number;
      readonly invocationId: string;
      readonly outcome: 'ran';
      readonly moves: MovesReport;
    }
  | RemoteShellBusyReply;

export type RemoteShellBusyReason = 'read-service' | 'reader-retiring' | 'unavailable';

export interface RemoteShellBusyReply {
  readonly protocol: number;
  readonly invocationId: string;
  readonly outcome: 'busy';
  readonly reason?: RemoteShellBusyReason;
}

export interface RemoteShellMain {
  tree(): Promise<RemoteShellTree>;
  stats(
    names: readonly DocumentPath[],
  ): Promise<readonly (readonly [DocumentPath, RemoteShellStat])[]>;
  mentions(
    texts: readonly string[],
    limit: number,
  ): ReturnType<DocumentCorpusReadService['readStoredHeadsMentioning']>;
  asset(storedLeaf: string): Promise<Uint8Array>;
  assetHead(storedLeaf: string, byteLength: number): Promise<Uint8Array>;
  settledHead(name: DocumentPath): Promise<StoredHeadResult>;
}

const BUSY_MESSAGES = {
  runners: 'Every exec runner for this brain is busy.',
  'read-service': "This brain's read replica is overloaded.",
  'reader-retiring': 'This brain is clearing its previous read replica.',
  unavailable: 'The exec runner failed before the save.',
} satisfies Record<RemoteShellBusyReason | 'runners', string>;

export class RemoteShellBusyError extends Error {
  readonly reason: RemoteShellBusyReason | undefined;

  constructor(reason?: RemoteShellBusyReason) {
    super(BUSY_MESSAGES[reason ?? 'runners']);
    this.name = 'RemoteShellBusyError';
    this.reason = reason;
  }
}

export class RemoteShellTimeoutError extends Error {
  readonly waitedMs: number;

  constructor(waitedMs: number) {
    super(`The exec runner did not answer within ${Math.ceil(waitedMs / 1000)} seconds.`);
    this.name = 'RemoteShellTimeoutError';
    this.waitedMs = waitedMs;
  }
}

export class RemoteShellProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RemoteShellProtocolError';
  }
}
