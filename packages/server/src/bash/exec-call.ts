import { randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { contentAddressedAssetLeaf } from '@inkeep/openknowledge-core/uploads';
import type { RawWriterId } from '../agent-id.ts';
import { AgentSessionCapacityError, type AgentSessionIdentity } from '../agent-sessions.ts';
import type { BrainActionAccess } from '../brain-action-authority.ts';
import { BrainOpenRefusal, type BrainOpenStage } from '../brain-open-refusal.ts';
import type { ExecSearchLiteral } from '../exec-search-literal.ts';
import { AGENT_SESSION_CAPACITY_DETAIL } from '../http/agent-session-capacity.ts';
import type { LinkGraphReads } from '../link-graph-reads.ts';
import {
  createAssetMoveRewriteContext,
  rewriteAssetLinksForMoves,
} from '../managed-rename-rewrite.ts';
import type { WriteAdmission } from '../mutation-gate.ts';
import { type OperationAttributes, startOperation, traceOperation } from '../operation-tracing.ts';
import type { SettleReceivedEdits } from '../received-edits.ts';
import { getLogger } from '../runtime-logger.ts';
import type { StoreFileOps } from '../services/store-file-ops.ts';
import type { BrainCapacityReader } from '../storage/brain-capacity.ts';
import type { DocumentCorpusReadService } from '../storage/document-corpus-read-service.ts';
import type {
  AgentWriteAttribution,
  AssetStore,
  CollaborationPersistence,
  CommittedCommand,
  ExecCatalogPlan,
  ExecCatalogRequest,
  ResidentDocuments,
  StagedWriteFlash,
  StorageProviders,
  StoredHeadVersion,
} from '../storage/providers.ts';
import { StagedPublicationUnsettledError } from '../storage/providers.ts';
import { storedObjectBytes } from '../storage/stored-object-bytes.ts';
import { storedTextReader } from '../storage/stored-text-reader.ts';
import {
  BRAIN_ROOT,
  type BrainCommandInput,
  type BrainCommandResult,
  runBrainCommand,
} from './brain-shell.ts';
import {
  commitStagedChanges,
  type StagedCommitDeps,
  type StagedCommitOutcome,
  type StoredFileOutcome,
  stagesWrites,
} from './commit-staged.ts';
import { type BrainConnection, ConnectionViews } from './connection-views.ts';
import {
  type StagedStoredFile,
  type StoredAssetRef,
  type StoredFileDeps,
  textDigest,
} from './crdt-fs.ts';
import {
  corpusMentions,
  type FindBacklinks,
  type FindMentions,
  linkGraphBacklinks,
} from './exec-backlinks.ts';
import {
  type AdviseDocument,
  buildExecReport,
  type ExecReport,
  type MovesReport,
  type RemoteMovesInput,
  type RunnerReport,
} from './exec-report.ts';
import { execSearchOf } from './named-operands.ts';
import type { Refusal } from './refusals.ts';
import {
  type LineMatcherMode,
  RemoteShellBusyError,
  type RemoteShellBusyReason,
  RemoteShellTimeoutError,
  RUNNER_SLOT_WAIT_MS,
} from './remote-shell/contract.ts';
import { SearchClock } from './search-clock.ts';
import { SearchLiterals } from './search-literals.ts';

const log = getLogger('bash:exec-call');

export const EXEC_QUEUE_BOUND = 16;

export const EXEC_QUEUE_MAX_WAIT_MS = 10_000;

const SERVICE_ESTIMATE_WEIGHT = 0.2;

export class ExecQueue {
  private tail: Promise<unknown> = Promise.resolve();
  private admitted = 0;
  private serviceEstimateMs = 0;
  readonly waitingBound: number;
  readonly maxWaitMs: number;
  private readonly onEnter: (() => void) | undefined;

  constructor(
    waitingBound = EXEC_QUEUE_BOUND,
    maxWaitMs = EXEC_QUEUE_MAX_WAIT_MS,
    onEnter?: () => void,
  ) {
    if (!Number.isSafeInteger(waitingBound) || waitingBound < 0)
      throw new Error('Exec queue bound must be a non-negative safe integer.');
    if (!(maxWaitMs > 0)) throw new Error('Exec queue wait bound must be positive.');
    this.waitingBound = waitingBound;
    this.maxWaitMs = maxWaitMs;
    this.onEnter = onEnter;
  }

  estimatedWaitMs(): number {
    return this.admitted * this.serviceEstimateMs;
  }

  enter<T>(call: () => Promise<T>, expired?: () => T): Promise<T> | undefined {
    this.onEnter?.();
    const queued = startOperation('exec.queue', { queue_depth: this.admitted });
    const started = Date.now();
    if (
      this.admitted > this.waitingBound ||
      (expired !== undefined && this.admitted * this.serviceEstimateMs > this.maxWaitMs)
    ) {
      queued.end('refused');
      return undefined;
    }
    this.admitted += 1;
    const turn = this.tail
      .then(() => {
        const waited = Math.max(0, Date.now() - started);
        queued.set({ wait_ms: waited });
        if (expired !== undefined && waited > this.maxWaitMs) {
          queued.end('refused');
          return expired();
        }
        queued.end();
        const running = Date.now();
        return call().finally(() => {
          this.serviceEstimateMs +=
            SERVICE_ESTIMATE_WEIGHT * (Date.now() - running - this.serviceEstimateMs);
        });
      })
      .finally(() => {
        this.admitted -= 1;
      });
    this.tail = turn.catch(() => undefined);
    return turn;
  }
}

export interface ExecAssetLinks {
  link(path: string, stored: StoredAssetRef): Promise<string | undefined>;
}

export interface RemoteFollowUp {
  moves(input: RemoteMovesInput): Promise<MovesReport>;
  release(): void;
}

export interface RemoteShell {
  (
    input: BrainCommandInput,
    context: {
      readonly actionAccess?: BrainActionAccess;
      readonly agent: string;
      readonly onBehalfOf?: string | null;
      readonly report?: { readonly adviseReads: boolean };
      readonly lineMatcher?: LineMatcherMode;
    },
  ): Promise<
    BrainCommandResult & {
      readonly runnerReport?: RunnerReport;
      readonly followUp?: RemoteFollowUp;
      readonly searchMs?: number;
      readonly searchLiteral?: ExecSearchLiteral;
    }
  >;
  readonly drawLineMatcher?: () => LineMatcherMode;
}

type ExecSpan = { set(values: OperationAttributes): void };

export interface ExecCallDeps {
  readonly store: BrainCommandInput['store'];
  readonly shell?: RemoteShell;
  readonly adviseOnRunner?: boolean;
  readonly commit: StagedCommitDeps;
  readonly findCommittedCommand: NonNullable<CollaborationPersistence['findCommittedCommand']>;
  readonly views: ConnectionViews;
  readonly queue: ExecQueue;
  readonly advise: AdviseDocument;
  readonly backlinks?: FindBacklinks;
  readonly mentions?: FindMentions;
  readonly assetLinks?: ExecAssetLinks;
  readonly writeAdmission?: WriteAdmission;
  readonly readsAwaitOpen?: (
    paths: readonly string[],
    options: { readonly missedMore: boolean },
  ) => Promise<boolean>;
  readonly capacity?: BrainCapacityReader;
}

export interface ExecWritePresence {
  writing(documentName: string): void;
  settled(): void;
}

export interface ExecCallRequest {
  readonly actionAccess?: BrainActionAccess;
  readonly command: string;
  readonly stdin?: string;
  readonly cwd?: string;
  readonly rerun?: boolean;
  readonly advise?: boolean;
  readonly connectionId?: string;
  readonly derivedConnection?: boolean;
  readonly base?: ReadonlyMap<string, StoredHeadVersion>;
  readonly session?: string;
  readonly signal?: AbortSignal;
  readonly attribution: Omit<AgentWriteAttribution, 'session'>;
  readonly presence?: ExecWritePresence;
  readonly writerIdentity?: AgentSessionIdentity;
  readonly suppliedWriterId?: RawWriterId;
  readonly publishedPages?: readonly string[];
  readonly flash?: StagedWriteFlash;
  readonly expectedHeads?: readonly {
    readonly name: DocumentPath;
    readonly version: { readonly epoch: string; readonly seq: number };
  }[];
  readonly expectedFolders?: readonly {
    readonly path: string;
    readonly files: readonly string[];
  }[];
  readonly refuseUnreadOverwrites?: boolean;
  readonly deletes?: 'trash' | 'none';
  readonly enforceStorageQuota?: true;
  readonly limitWrittenFiles?: true;
}

type RefusedCommand = Extract<BrainCommandResult, { readonly refusal: Refusal }>;
type StagedCommand = Extract<BrainCommandResult, { readonly refusal: undefined }>;

interface DuplicateOf {
  readonly committedAt: string;
  readonly files: number;
  readonly changedSince?: number;
}

export type ExecCallOutcome =
  | {
      readonly kind: 'busy';
      readonly error:
        | { readonly code: 'brain-busy'; readonly message: string; readonly retryable: true }
        | {
            readonly code: 'brain-open-failed';
            readonly message: string;
            readonly retryable: false;
          };
    }
  | { readonly kind: 'duplicate'; readonly duplicateOf: DuplicateOf; readonly message: string }
  | { readonly kind: 'refused'; readonly run: RefusedCommand }
  | { readonly kind: 'ran'; readonly run: StagedCommand; readonly report: ExecReport };

function duplicate(earlier: CommittedCommand): ExecCallOutcome {
  const committedAt = new Date(earlier.committedAt).toISOString();
  const stale = earlier.changedSince ?? 0;
  return {
    kind: 'duplicate',
    duplicateOf: {
      committedAt,
      files: earlier.files,
      ...(stale > 0 ? { changedSince: stale } : {}),
    },
    message:
      `Not run: this connection already ran this exact command at ${committedAt}, and that ` +
      `call applied its change to ${earlier.files} file(s). ` +
      (stale > 0
        ? `${stale} of those file(s) changed after that run, so rerun: true would overwrite those edits. Read them first. `
        : '') +
      'Pass rerun: true only to apply it a second time.',
  };
}

function callerEnv(request: ExecCallRequest): Record<string, string> {
  return {
    OK_AGENT: request.attribution.actor,
    ...(request.connectionId === undefined ? {} : { OK_SESSION: request.connectionId }),
  };
}

function commandInputDigest(request: ExecCallRequest): string | undefined {
  const stdin = request.stdin === undefined ? undefined : textDigest(request.stdin);
  const cwd = posix.resolve(BRAIN_ROOT, request.cwd ?? '.');
  const base = [...(request.base ?? [])]
    .map(([path, { epoch, seq }]) => [path, epoch, seq] as const)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  if (cwd === BRAIN_ROOT && base.length === 0) return stdin;
  return textDigest(JSON.stringify([stdin ?? null, cwd, base]));
}

export async function runExecShellAndSave(
  deps: ExecCallDeps,
  request: ExecCallRequest,
  save: (
    commit: () => Promise<StagedCommitOutcome>,
    writes: boolean,
  ) => Promise<StagedCommitOutcome> = (commit) => commit(),
  traced: { readonly span?: ExecSpan; readonly lineMatcher?: LineMatcherMode } = {},
): Promise<ExecCallOutcome> {
  const { command, connectionId } = request;
  const stdinDigest = commandInputDigest(request);
  const member = request.attribution.onBehalfOf;
  const connection: BrainConnection | undefined =
    connectionId === undefined
      ? undefined
      : {
          id: connectionId,
          views:
            !member && deps.shell === undefined ? deps.views : deps.views.forMember(member || null),
        };
  const duplicateSince =
    connection && !request.rerun && !request.derivedConnection
      ? deps.views.windowStart()
      : undefined;
  if (connection && duplicateSince !== undefined) {
    const { onBehalfOf, actor } = request.attribution;
    const earlier = await deps.findCommittedCommand(
      connection.id,
      onBehalfOf ?? actor,
      command,
      duplicateSince,
      stdinDigest,
    );
    if (earlier) return duplicate(earlier);
  }
  const shell = deps.shell;
  const searchClock = shell === undefined ? new SearchClock() : undefined;
  const searchLiterals = shell === undefined ? new SearchLiterals() : undefined;
  const execute = (input: BrainCommandInput): ReturnType<RemoteShell> =>
    shell === undefined
      ? runBrainCommand({ ...input, searchClock, searchLiterals })
      : shell(input, {
          ...(request.actionAccess === undefined ? {} : { actionAccess: request.actionAccess }),
          agent: request.attribution.actor,
          onBehalfOf: request.attribution.onBehalfOf,
          ...(deps.adviseOnRunner === true
            ? { report: { adviseReads: request.advise === true } }
            : {}),
          ...(traced.lineMatcher === undefined ? {} : { lineMatcher: traced.lineMatcher }),
        });
  const { runnerReport, followUp, missed, missedMore, listed, searchMs, searchLiteral, ...run } =
    await traceOperation('exec.execute', {}, () =>
      execute({
        store: deps.store,
        command,
        stdin: request.stdin,
        cwd: request.cwd,
        connection,
        base: request.base,
        expectedHeads:
          request.expectedHeads === undefined
            ? undefined
            : new Map(request.expectedHeads.map(({ name, version }) => [name, version])),
        signal: request.signal,
        env: callerEnv(request),
        refuseUnreadOverwrites: request.refuseUnreadOverwrites,
      }),
    );
  const unloaded = [...(missed ?? []), ...(listed ?? [])];
  if (
    (unloaded.length > 0 || missedMore === true) &&
    deps.readsAwaitOpen !== undefined &&
    (await deps.readsAwaitOpen(unloaded, { missedMore: missedMore === true }))
  ) {
    followUp?.release();
    throw new ReadsAwaitOpen();
  }
  const searched = searchMs ?? searchClock?.searchedMs();
  if (searched !== undefined) traced.span?.set({ exec_search_spent_ms: Math.round(searched) });
  const literalShare = searchLiteral ?? searchLiterals?.share();
  if (literalShare !== undefined) traced.span?.set({ exec_search_literal: literalShare });
  const savedAndReported = async (): Promise<ExecCallOutcome> => {
    if (run.refusal) return { kind: 'refused', run };
    const [written] = run.changes.documents;
    let writing = false;
    const writes = stagesWrites(run.changes);
    const committed = await commitStagedChanges(
      deps.commit,
      {
        changes: run.changes,
        actionAccess: request.actionAccess,
        onAuthorizedWrite: () => {
          if (written === undefined || !request.presence) return;
          writing = true;
          request.presence.writing(written.path);
        },
        attribution: {
          ...request.attribution,
          session: request.session ?? connectionId ?? `exec-${randomUUID()}`,
        },
        command,
        ...(request.flash === undefined ? {} : { flash: request.flash }),
        ...(request.enforceStorageQuota === true ? { enforceStorageQuota: true } : {}),
        ...(request.limitWrittenFiles === true ? { limitWrittenFiles: true } : {}),
        stdinDigest,
        connection,
        writerIdentity: request.writerIdentity,
        suppliedWriterId: request.suppliedWriterId,
        publishedPages: request.publishedPages,
        keepaliveId: request.derivedConnection ? undefined : connectionId,
        duplicateSince,
        expectedHeads: request.expectedHeads,
        expectedFolders: request.expectedFolders,
        ...(request.deletes === undefined ? {} : { deletes: request.deletes }),
      },
      (commit) => save(() => traceOperation('exec.commit', {}, commit), writes),
    ).finally(() => {
      if (writing) request.presence?.settled();
    });
    if (committed.kind === 'duplicate') return duplicate(committed.duplicateOf);
    if (committed.kind === 'refused') {
      return {
        kind: 'refused',
        run: {
          ...run,
          exitCode: run.exitCode || 1,
          refusal: committed.refusal,
          changes: undefined,
        },
      };
    }
    const linked = new Set(run.changes.wrote.map((entry) => entry.path));
    const relinkedDocs = (committed.links?.rewritten ?? []).map((entry) => entry.documentPath);
    const relinked = relinkedDocs
      .filter((path) => !linked.has(path))
      .map((path) => ({ path, op: 'update' as const }));
    const ran = { ...run, changes: { ...run.changes, wrote: [...run.changes.wrote, ...relinked] } };
    const report = await buildExecReport(
      {
        ledger: deps.store.ledger,
        corpus: deps.store.corpus,
        advise: deps.advise,
        linkTargets: deps.store.registry,
        backlinks:
          deps.writeAdmission?.admitsNow({ signal: request.signal }) === false
            ? undefined
            : deps.backlinks,
        mentions: deps.mentions,
        ...(followUp === undefined ? {} : { remoteMoves: (input) => followUp.moves(input) }),
      },
      {
        reads: run.reads,
        documents: run.changes.documents,
        movedDocs: run.changes.movedDocs,
        renamedFolders: run.changes.catalog.renamedFolders,
        committed: committed.committed,
        createdPaths: committed.createdPaths,
        relinked: relinkedDocs,
        adviseReads: request.advise === true,
        ...(runnerReport === undefined ? {} : { runner: runnerReport }),
      },
    ).catch((error: unknown): ExecReport => {
      log.warn({ err: error }, 'exec committed but its enrichment and validation failed');
      return {
        enrichedPaths: [],
        readPathCount: 0,
        advisories: [],
        unvalidatedPaths: [],
        refusedReplays: [],
        unsearchedMoves: [],
        failedMoveChecks: [],
        failure: error instanceof Error ? error.message : String(error),
      };
    });
    const { links } = committed;
    return {
      kind: 'ran',
      run: ran,
      report:
        links === undefined
          ? report
          : {
              ...report,
              links: {
                movedPaths: [
                  ...run.changes.movedDocs.map((move) => move.from),
                  ...(run.changes.catalog.renamedSymlinks ?? []).map((link) => link.from),
                ],
                rewrittenPages: links.rewritten.length,
                skipped: links.skipped.map(({ documentPath, reason }) => ({
                  path: documentPath,
                  reason,
                })),
                ...(links.notRewritten === undefined ? {} : { notRewritten: links.notRewritten }),
              },
              ...(links.notRewritten === undefined ? { unsearchedMoves: [] } : {}),
            },
    };
  };
  try {
    return await savedAndReported();
  } finally {
    followUp?.release();
  }
}

interface ExecServer {
  readonly storage: StorageProviders | undefined;
  readonly storeFileOps: StoreFileOps;
  readonly residentDocuments: ResidentDocuments;
  readonly documentCorpusReadService: DocumentCorpusReadService;
  readonly adviseDocument: AdviseDocument;
  readonly linkCandidateCap?: number;
  readonly linkGraph?: LinkGraphReads;
  readonly storesFiles?: { readonly settleReceivedEdits: SettleReceivedEdits };
}

async function storeStagedFile(
  store: AssetStore,
  file: StagedStoredFile,
): Promise<StoredFileOutcome> {
  const stored = await store.put(contentAddressedAssetLeaf(file.sha256, file.assetClass), {
    kind: 'one-shot',
    stream: new Blob([Uint8Array.from(file.bytes)]).stream(),
    byteLength: file.bytes.byteLength,
    contentType: file.contentType,
    sha256: file.sha256,
  });
  if (stored.ok) return 'created';
  if (stored.reason === 'exists') return 'exists';
  throw new Error(`the file ${file.path} could not be stored: ${stored.reason}`);
}

export function brainExecDeps(
  server: ExecServer,
  maxDocBytes: number,
  execQueueBound = EXEC_QUEUE_BOUND,
): ExecCallDeps {
  const {
    storage,
    storeFileOps,
    residentDocuments,
    documentCorpusReadService,
    adviseDocument,
    storesFiles,
  } = server;
  const registry = storage?.docRegistry;
  const persistence = storage?.collaborationPersistence;
  const catalogSnapshot = registry?.catalogSnapshot;
  const runExecCommit = registry?.runExecCommit;
  const releaseStoredObjects = registry?.releaseStoredObjects;
  const { replayStoredState, recentlyWrittenDocs, commitStagedWrites, findCommittedCommand } =
    persistence ?? {};
  const { createDocument, createFolder, rename, delete: remove } = storeFileOps;
  if (
    !storage ||
    !registry ||
    !persistence ||
    !catalogSnapshot ||
    !replayStoredState ||
    !recentlyWrittenDocs ||
    !commitStagedWrites ||
    !findCommittedCommand ||
    !runExecCommit ||
    !storeFileOps.settleExecCommit ||
    !createDocument ||
    !createFolder ||
    !rename ||
    !remove
  ) {
    throw new Error('exec needs a store with the staged read and the transactional catalog commit');
  }
  let releaseStoredFiles: ((files: readonly StagedStoredFile[]) => Promise<void>) | undefined;
  if (storesFiles !== undefined) {
    if (!releaseStoredObjects)
      throw new Error(
        'exec stores files only on a store that can release the ones it does not commit',
      );
    releaseStoredFiles = (files) =>
      releaseStoredObjects.call(
        registry,
        files.map((file) => ({
          storedKey: contentAddressedAssetLeaf(file.sha256, file.assetClass),
          byteLength: file.bytes.byteLength,
        })),
      );
  }
  return {
    store: {
      registry: {
        catalogSnapshot: () => catalogSnapshot.call(registry),
        folderGraph: () => registry.folderGraph(),
        listSymlinks: () => registry.listSymlinks?.() ?? [],
      },
      corpus: documentCorpusReadService,
      ledger: {
        readStoredHead: (name) => persistence.readStoredHead(name),
        readStoredTextAt: storedTextReader((name, into, at) =>
          replayStoredState.call(persistence, name, into, at),
        ),
        recentlyWrittenDocs: (session, since) =>
          recentlyWrittenDocs.call(persistence, session, since),
      },
      maxDocBytes,
      createAssetMoveRewriteContext,
      rewriteAssetLinks: rewriteAssetLinksForMoves,
      ...(persistence.pageGrowthLimit === undefined
        ? {}
        : { pageGrowthLimit: persistence.pageGrowthLimit }),
      assets: {
        read: (storedLeaf) => storedObjectBytes(storage.assetStore, storedLeaf),
        readHead: (storedLeaf, byteLength) =>
          storedObjectBytes(storage.assetStore, storedLeaf, byteLength),
      },
      ...(storesFiles === undefined
        ? {}
        : {
            storesFiles: {
              settledHead: async (name) => {
                await storesFiles.settleReceivedEdits(name);
                return persistence.readStoredHead(name);
              },
            } satisfies Required<StoredFileDeps>,
          }),
      ...(server.linkCandidateCap === undefined
        ? {}
        : { linkCandidateCap: server.linkCandidateCap }),
    },
    commit: {
      runExecCommit: <T>(commit: (plan: ExecCatalogPlan) => Promise<T>, plan: ExecCatalogRequest) =>
        runExecCommit.call(registry, commit, plan) as Promise<T>,
      fileOps: {
        settleExecCommit: storeFileOps.settleExecCommit,
        rewriteRenameReferences: storeFileOps.rewriteRenameReferences,
        tallyRenameReferences: storeFileOps.tallyRenameReferences,
        createDocument,
        createFolder,
        rename,
        delete: remove,
      },
      ...(storeFileOps.findSymlink === undefined ? {} : { findSymlink: storeFileOps.findSymlink }),
      docsThroughLink: (linkPath) => {
        const target = registry.resolveLinkedPath?.(linkPath);
        if (target === undefined) return [];
        return registry
          .list()
          .filter((name) => name.startsWith(`${target}/`))
          .map((name) => name.slice(target.length + 1));
      },
      ...(storeFileOps.admitContentPath === undefined
        ? {}
        : { admitContentPath: storeFileOps.admitContentPath }),
      persistence: {
        commitStagedWrites: (commit) => commitStagedWrites.call(persistence, commit),
        replayStoredState: (name, into, at) => replayStoredState.call(persistence, name, into, at),
        unwrittenEmptyPageSeed: (name) => persistence.unwrittenEmptyPageSeed?.(name),
        ...(persistence.linkRenameWindows === undefined
          ? {}
          : { linkRenameWindows: persistence.linkRenameWindows }),
      },
      residents: residentDocuments,
      maxDocBytes,
      ...(storesFiles === undefined
        ? {}
        : {
            storeFile: (file: StagedStoredFile) => storeStagedFile(storage.assetStore, file),
            ...(releaseStoredFiles === undefined ? {} : { releaseStoredFiles }),
          }),
    },
    findCommittedCommand: (session, principal, command, since, stdinDigest) =>
      findCommittedCommand.call(persistence, session, principal, command, since, stdinDigest),
    views: new ConnectionViews(),
    queue: new ExecQueue(execQueueBound),
    advise: adviseDocument,
    backlinks:
      server.linkGraph === undefined ? async () => undefined : linkGraphBacklinks(server.linkGraph),
    mentions: corpusMentions(
      documentCorpusReadService,
      () => catalogSnapshot.call(registry),
      server.linkCandidateCap,
    ),
    ...(storage.capacity === undefined ? {} : { capacity: storage.capacity }),
  };
}

class SaveNotAdmitted extends Error {
  constructor() {
    super('The exec save was not admitted.');
    this.name = 'SaveNotAdmitted';
  }
}

const RUNNER_RETRY = `Retry after ${Math.ceil(RUNNER_SLOT_WAIT_MS / 1000)} seconds.`;
const RUNNER_BUSY = {
  runners: `Not run: this brain is already running as many execs as it can. Nothing was applied. ${RUNNER_RETRY}`,
  'read-service': `Not run: this brain has more reads in flight than it can serve. Nothing was applied. ${RUNNER_RETRY}`,
  'reader-retiring': `Not run: this brain is clearing its previous read replica. Nothing was applied. ${RUNNER_RETRY}`,
  unavailable: `Not saved: this exec stopped before it returned a result. Nothing was applied. ${RUNNER_RETRY} If it fails again, narrow the command to fewer files or a smaller search.`,
} as const satisfies Record<RemoteShellBusyReason | 'runners', string>;

function busy(message: string): ExecCallOutcome {
  return { kind: 'busy', error: { code: 'brain-busy', message, retryable: true } };
}

const NOT_SAVED: Readonly<Record<BrainOpenStage, string>> = {
  checking:
    'Not saved: this brain is still checking its files after opening, and that check did not finish while this exec waited to save. Nothing was applied. Run the same command again in a few seconds.',
  applying:
    'Not saved: this brain is still saving changes sent while it checked its files, and those did not finish while this exec waited to save. Nothing was applied. Run the same command again in a few seconds.',
  failed:
    "Not saved: this brain's stored copy of its files doesn't match them, so it accepts no changes. Nothing was applied, and the files on disk are unchanged.",
};

const NOT_READ: Readonly<Record<BrainOpenStage, string>> = {
  checking:
    'Not run: this command reads a file or lists a folder that this brain has not finished loading from disk, because it is still checking its files after opening, and that check did not finish while this exec waited. Nothing was applied. Run the same command again in a few seconds.',
  applying:
    'Not run: this command reads a file or lists a folder that this brain has not finished loading from disk, because it is still saving changes sent while it checked its files, and those did not finish while this exec waited. Nothing was applied. Run the same command again in a few seconds.',
  failed:
    "Not run: this command reads a file or lists a folder that this brain has not loaded from disk, and this brain cannot load it because its stored copy of the brain's files doesn't match them. Nothing was applied, and the files on disk are unchanged.",
};

function openRefused(refusal: BrainOpenRefusal, message: string): ExecCallOutcome {
  return refusal.opening
    ? { kind: 'busy', error: { code: 'brain-busy', message, retryable: true } }
    : { kind: 'busy', error: { code: 'brain-open-failed', message, retryable: false } };
}

function notAdmitted(refusal: BrainOpenRefusal): ExecCallOutcome {
  return openRefused(refusal, NOT_SAVED[refusal.stage]);
}

function notRead(refusal: BrainOpenRefusal): ExecCallOutcome {
  return openRefused(refusal, NOT_READ[refusal.stage]);
}

class ReadsAwaitOpen extends Error {
  override readonly name = 'ReadsAwaitOpen';
}

class TurnReleased {
  readonly ran: Promise<ExecCallOutcome>;

  constructor(ran: Promise<ExecCallOutcome>) {
    this.ran = ran;
  }
}

function admittedSave(
  admission: WriteAdmission | undefined,
  signal: AbortSignal | undefined,
  enter: () => Promise<StagedCommitOutcome>,
): Promise<StagedCommitOutcome> {
  return admission === undefined ? enter() : admission.admit(enter, { signal });
}

export async function runExecCall(
  deps: ExecCallDeps,
  request: ExecCallRequest,
): Promise<ExecCallOutcome> {
  return traceOperation('exec.call', {}, async (span) => {
    const first = await runExecCallOnce(deps, request, span);
    if (!(first instanceof ReadsAwaitOpen)) return first;
    if (deps.writeAdmission === undefined) throw first;
    span.set({ exec_awaited_open: true });
    try {
      await deps.writeAdmission.admit(async () => undefined, {
        operationId: 'exec_readWait',
        ...(request.signal === undefined ? {} : { signal: request.signal }),
      });
    } catch (error) {
      if (!(error instanceof BrainOpenRefusal)) throw error;
      const refused = notRead(error);
      span.set(outcomeAttributes(refused));
      return refused;
    }
    const second = await runExecCallOnce(deps, request, span);
    if (second instanceof ReadsAwaitOpen) throw second;
    return second;
  });
}

async function runExecCallOnce(
  deps: ExecCallDeps,
  request: ExecCallRequest,
  span: ExecSpan,
): Promise<ExecCallOutcome | ReadsAwaitOpen> {
  try {
    return await runTracedExecCall(deps, request, span);
  } catch (error) {
    if (error instanceof AgentSessionCapacityError) {
      span.set({ outcome: 'busy' });
      return busy(AGENT_SESSION_CAPACITY_DETAIL);
    }
    if (error instanceof StagedPublicationUnsettledError) {
      span.set({ outcome: 'busy' });
      return busy(error.message);
    }
    if (!(error instanceof ReadsAwaitOpen)) throw error;
    return error;
  }
}

function outcomeAttributes(result: ExecCallOutcome): OperationAttributes {
  if (result.kind === 'refused') return { outcome: 'refused', refusal: result.run.refusal.code };
  if (result.kind === 'busy' && result.error.code === 'brain-open-failed')
    return { outcome: 'refused', refusal: 'brain-open-failed' };
  return { outcome: result.kind };
}

async function runTracedExecCall(
  deps: ExecCallDeps,
  request: ExecCallRequest,
  span: ExecSpan,
): Promise<ExecCallOutcome> {
  const waitSeconds = Math.ceil(deps.queue.maxWaitMs / 1000);
  const retryAfter = () => {
    const seconds = Math.max(1, Math.ceil(deps.queue.estimatedWaitMs() / 1000));
    return `Retry after ${seconds} second${seconds === 1 ? '' : 's'}.`;
  };
  const search = execSearchOf(request.command);
  if (deps.shell !== undefined) {
    const lineMatcher = deps.shell.drawLineMatcher?.() ?? 'off';
    span.set({ exec_placement: 'runner', exec_search: search, exec_line_matcher: lineMatcher });
    let busyReason: RemoteShellBusyReason | 'runners' | 'timeout' | 'save-wait' | undefined;
    const result = await runExecShellAndSave(
      deps,
      request,
      (commit, writes) => {
        const enter = () =>
          deps.queue.enter(commit, () => {
            throw new SaveNotAdmitted();
          }) ?? Promise.reject(new SaveNotAdmitted());
        return writes ? admittedSave(deps.writeAdmission, request.signal, enter) : enter();
      },
      { span, lineMatcher },
    ).catch((error: unknown): ExecCallOutcome => {
      if (error instanceof BrainOpenRefusal) return notAdmitted(error);
      if (error instanceof RemoteShellBusyError) {
        busyReason = error.reason ?? 'runners';
        return busy(RUNNER_BUSY[busyReason]);
      }
      if (error instanceof RemoteShellTimeoutError) {
        busyReason = 'timeout';
        return busy(
          `Not saved: this exec did not finish within ${Math.ceil(error.waitedMs / 1000)} seconds, so its result was dropped. Nothing was applied. Narrow the command to fewer files or a smaller search before retrying.`,
        );
      }
      if (!(error instanceof SaveNotAdmitted)) throw error;
      busyReason = 'save-wait';
      return busy(
        `Not saved: this exec ran, but this brain's other saves did not finish within ${waitSeconds} seconds. Nothing was applied. ${retryAfter()}`,
      );
    });
    span.set({
      ...outcomeAttributes(result),
      ...(busyReason === undefined ? {} : { busy_reason: busyReason }),
    });
    return result;
  }
  span.set({ exec_placement: 'main', exec_search: search, exec_line_matcher: 'off' });
  const { writeAdmission } = deps;
  const released = Promise.withResolvers<void>();
  const savedLater = (commit: () => Promise<StagedCommitOutcome>) => {
    released.resolve();
    return admittedSave(
      writeAdmission,
      request.signal,
      () =>
        deps.queue.enter(commit, () => {
          throw new SaveNotAdmitted();
        }) ?? Promise.reject(new SaveNotAdmitted()),
    );
  };
  const turn = deps.queue.enter(
    () => {
      const ran = runExecShellAndSave(
        deps,
        request,
        (commit, writes) =>
          writes &&
          writeAdmission !== undefined &&
          !writeAdmission.admitsNow({ signal: request.signal })
            ? savedLater(commit)
            : commit(),
        { span },
      );
      return Promise.race([ran, released.promise.then(() => new TurnReleased(ran))]);
    },
    () =>
      busy(
        `Not run: this brain's other execs did not finish within ${waitSeconds} seconds, so this one was dropped before it started. Nothing was applied. ${retryAfter()}`,
      ),
  );
  const first =
    (await turn) ??
    busy(
      `Not run: this brain already has more exec work queued than it can start within ${waitSeconds} seconds. Nothing was applied. ${retryAfter()}`,
    );
  const result: ExecCallOutcome =
    first instanceof TurnReleased
      ? await first.ran.catch((error: unknown): ExecCallOutcome => {
          if (error instanceof BrainOpenRefusal) return notAdmitted(error);
          if (!(error instanceof SaveNotAdmitted)) throw error;
          return busy(
            `Not saved: this exec ran, but this brain's other saves did not finish within ${waitSeconds} seconds. Nothing was applied. ${retryAfter()}`,
          );
        })
      : first;
  span.set(outcomeAttributes(result));
  return result;
}
