import type { BrainReadClient } from '@inkeep/openknowledge-core/brain-reads';
import type { LineMatcherFactory } from 'just-bash/browser';
import {
  createAssetMoveRewriteContext,
  rewriteAssetLinksForMoves,
} from '../../managed-rename-rewrite.ts';
import { getLogger } from '../../runtime-logger.ts';
import type { AssetStore } from '../../storage/providers.ts';
import { storedObjectBytes } from '../../storage/stored-object-bytes.ts';
import { type RecalledTexts, recalledTexts, withBrainReadTexts } from '../brain-read-text.ts';
import {
  type BrainCommandInput,
  type BrainCommandResult,
  runBrainCommand,
} from '../brain-shell.ts';
import { ConnectionViews } from '../connection-views.ts';
import { corpusMentions } from '../exec-backlinks.ts';
import { checkMovesOnRunner, type RunnerReport, reportOnRunner } from '../exec-report.ts';
import { SearchClock } from '../search-clock.ts';
import { SearchLiterals } from '../search-literals.ts';
import {
  REMOTE_SHELL_PROTOCOL,
  type RemoteMovesReply,
  type RemoteMovesRequest,
  type RemoteShellMain,
  type RemoteShellReplica,
  type RemoteShellReply,
  type RemoteShellRequest,
  type RemoteShellTree,
  type RemoteShellTreeRef,
} from './contract.ts';
import { stagedAdvice, storeAdvisor } from './write-advice.ts';

const log = getLogger('exec-runner');
const RUNNER_READ_BUDGET = { files: Number.POSITIVE_INFINITY, bytes: Number.POSITIVE_INFINITY };

class TextReadOnMainError extends Error {
  constructor() {
    super('A runner reads page text through the project read contract, not from main.');
    this.name = 'TextReadOnMainError';
  }
}

function textReadOnMain(): Promise<never> {
  return Promise.reject(new TextReadOnMainError());
}

class AssetNotInCatalogError extends Error {
  readonly code = 'FORBIDDEN';

  constructor() {
    super('The command asked for an asset outside its catalog.');
    this.name = 'AssetNotInCatalogError';
  }
}

type RunnerStoreRequest = Pick<
  RemoteShellRequest,
  'recent' | 'maxDocBytes' | 'linkCandidateCap' | 'storesFiles' | 'settlesHeads' | 'pageGrowthLimit'
>;

function catalogAssets(tree: RemoteShellTree, assets: AssetStore) {
  const leaves = new Set(
    tree.folders.flatMap((folder) =>
      (folder.assets ?? []).flatMap((asset) =>
        asset.storedLeaf === undefined ? [] : [asset.storedLeaf],
      ),
    ),
  );
  const admitted = (storedLeaf: string) => {
    if (!leaves.has(storedLeaf)) throw new AssetNotInCatalogError();
    return storedLeaf;
  };
  return {
    read: (storedLeaf: string) => storedObjectBytes(assets, admitted(storedLeaf)),
    readHead: (storedLeaf: string, byteLength: number) =>
      storedObjectBytes(assets, admitted(storedLeaf), byteLength),
  };
}

export function runnerStore(
  request: RunnerStoreRequest,
  tree: RemoteShellTree,
  main: RemoteShellMain,
  replica?: RemoteShellReplica,
  assets?: AssetStore,
): BrainCommandInput['store'] {
  return {
    registry: {
      catalogSnapshot: () => tree.catalog,
      folderGraph: () => tree.folders,
      listSymlinks: () => tree.symlinks ?? [],
    },
    corpus: {
      statStoredHeads: async (names) =>
        (await replica?.stats(names)) ?? new Map(await main.stats(names)),
      readMirroredHead: textReadOnMain,
      readStoredHeadsMentioning: async (texts, options) =>
        (await replica?.mentions(texts, options.limit)) ?? main.mentions(texts, options.limit),
    },
    ledger: {
      readStoredHead: textReadOnMain,
      readStoredTextAt: textReadOnMain,
      recentlyWrittenDocs: async () => request.recent,
    },
    maxDocBytes: request.maxDocBytes,
    createAssetMoveRewriteContext,
    rewriteAssetLinks: rewriteAssetLinksForMoves,
    assets:
      assets === undefined
        ? {
            read: (storedLeaf) => main.asset(storedLeaf),
            readHead: (storedLeaf, byteLength) => main.assetHead(storedLeaf, byteLength),
          }
        : catalogAssets(tree, assets),
    ...(request.linkCandidateCap === undefined
      ? {}
      : { linkCandidateCap: request.linkCandidateCap }),
    ...(request.storesFiles === true
      ? {
          storesFiles:
            request.settlesHeads === true ? { settledHead: (name) => main.settledHead(name) } : {},
        }
      : {}),
    ...(request.pageGrowthLimit === undefined ? {} : { pageGrowthLimit: request.pageGrowthLimit }),
  };
}

export async function runRemoteShellRequest(
  request: RemoteShellRequest,
  deps: {
    readonly main: RemoteShellMain;
    readonly reads: BrainReadClient;
    readonly replica?: RemoteShellReplica;
    readonly assets?: AssetStore;
    readonly now?: () => number;
    readonly lineMatcherFactory?: LineMatcherFactory;
  },
): Promise<RemoteShellReply> {
  const now = deps.now ?? Date.now;
  const tree = await treeAt(request.tree, deps);
  const views = new ConnectionViews(now);
  if (request.connectionId !== undefined) {
    const listed = new Set<string>(tree.catalog.map((entry) => entry.path));
    views.remember(
      request.connectionId,
      request.seen.filter((seen) => listed.has(seen.documentPath)),
    );
  }
  const recalled = recalledTexts();
  const searchClock = new SearchClock();
  const searchLiterals = new SearchLiterals();
  const run = await runBrainCommand({
    store: runnerStore(request, tree, deps.main, deps.replica, deps.assets),
    projectReads: deps.reads,
    recalledTexts: recalled,
    readBudget: RUNNER_READ_BUDGET,
    command: request.command,
    ...(request.stdin === undefined ? {} : { stdin: request.stdin }),
    ...(request.cwd === undefined ? {} : { cwd: request.cwd }),
    ...(request.env === undefined ? {} : { env: request.env }),
    base: new Map(request.base),
    expectedHeads: new Map(request.expectedHeads),
    searchClock,
    searchLiterals,
    ...(request.connectionId === undefined
      ? {}
      : {
          connection: {
            id: request.connectionId,
            views: {
              windowStart: () => views.windowStart(),
              lastSeen: (connection, path) => views.lastSeen(connection, path),
              seenBy: (connection) => views.seenBy(connection),
              mark: () => views.mark(),
              remember: () => {},
            },
          },
        }),
    ...(request.deadlineAt === undefined
      ? {}
      : { deadlineMs: Math.max(1, request.deadlineAt - now()) }),
    ...(request.refuseUnreadOverwrites === undefined
      ? {}
      : { refuseUnreadOverwrites: request.refuseUnreadOverwrites }),
    ...(deps.lineMatcherFactory === undefined
      ? {}
      : { lineMatcherFactory: deps.lineMatcherFactory }),
  });
  const searchLiteral = searchLiterals.share();
  const report =
    request.report !== undefined && run.refusal === undefined
      ? await reportStagedRun(request, request.report, tree, run, { ...deps, now, recalled })
      : undefined;
  return {
    protocol: REMOTE_SHELL_PROTOCOL,
    invocationId: request.invocationId,
    outcome: 'ran',
    run,
    ...(report === undefined ? {} : { report }),
    searchMs: Math.round(searchClock.searchedMs()),
    ...(searchLiteral === undefined ? {} : { searchLiteral }),
  };
}

async function treeAt(
  ref: RemoteShellTreeRef | null,
  deps: { readonly main: Pick<RemoteShellMain, 'tree'>; readonly replica?: RemoteShellReplica },
): Promise<RemoteShellTree> {
  return (
    (ref === null ? undefined : await deps.replica?.tree(ref.uploads)) ?? (await deps.main.tree())
  );
}

function startReportDeadline(deadlineAt: number | undefined, now: () => number) {
  const controller = new AbortController();
  const timer =
    deadlineAt === undefined
      ? undefined
      : setTimeout(
          () => controller.abort(new DOMException('The report deadline expired.', 'TimeoutError')),
          Math.max(1, deadlineAt - now()),
        );
  return {
    signal: controller.signal,
    expired: () => deadlineAt !== undefined && now() >= deadlineAt,
    [Symbol.dispose]() {
      clearTimeout(timer);
    },
  };
}

async function reportStagedRun(
  request: RemoteShellRequest,
  report: NonNullable<RemoteShellRequest['report']>,
  tree: RemoteShellTree,
  run: Extract<BrainCommandResult, { readonly refusal: undefined }>,
  deps: {
    readonly main: RemoteShellMain;
    readonly reads: BrainReadClient;
    readonly replica?: RemoteShellReplica;
    readonly now: () => number;
    readonly recalled: RecalledTexts;
  },
): Promise<RunnerReport | undefined> {
  using deadline = startReportDeadline(request.deadlineAt, deps.now);
  const store = runnerStore(request, tree, deps.main, deps.replica);
  return await reportOnRunner(
    {
      ledger: withBrainReadTexts(store, deps.reads, deadline.signal, { recalled: deps.recalled })
        .ledger,
      ...stagedAdvice(tree, run.changes),
    },
    { reads: run.reads, documents: run.changes.documents, adviseReads: report.adviseReads },
    deadline.expired,
  ).catch((error: unknown) => {
    log.warn(
      { err: error },
      'exec runner could not report the pages it read and wrote; main checks them',
    );
    return undefined;
  });
}

export async function runRemoteMovesRequest(
  request: RemoteMovesRequest,
  deps: {
    readonly main: RemoteShellMain;
    readonly reads: BrainReadClient;
    readonly replica?: RemoteShellReplica;
    readonly now?: () => number;
  },
): Promise<RemoteMovesReply> {
  using deadline = startReportDeadline(request.deadlineAt, deps.now ?? Date.now);
  const tree = await treeAt(request.tree, deps);
  const store = runnerStore({ ...request, recent: [] }, tree, deps.main, deps.replica);
  const moves = await checkMovesOnRunner(
    {
      ledger: withBrainReadTexts(store, deps.reads, deadline.signal).ledger,
      advise: storeAdvisor(
        tree.catalog.map((entry) => entry.path),
        { folderGraph: () => tree.folders, catalogSnapshot: () => tree.catalog },
      ),
      mentions: corpusMentions(store.corpus, () => tree.catalog, request.linkCandidateCap),
    },
    request.moves,
  );
  return {
    protocol: REMOTE_SHELL_PROTOCOL,
    invocationId: request.invocationId,
    outcome: 'ran',
    moves,
  };
}
