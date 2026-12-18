import { randomUUID } from 'node:crypto';
import { BrainActionDeniedError } from '@inkeep/openknowledge-core/public-api';
import type { BrainActionAccess, BrainActionAuthority } from '../../brain-action-authority.ts';
import { getLogger } from '../../runtime-logger.ts';
import type { RemoteFollowUp, RemoteShell } from '../exec-call.ts';
import {
  type LineMatcherMode,
  REMOTE_SHELL_PROTOCOL,
  type RemoteMovesReply,
  type RemoteMovesRequest,
  RemoteShellBusyError,
  type RemoteShellMain,
  RemoteShellProtocolError,
  type RemoteShellReply,
  type RemoteShellRequest,
  RemoteShellTimeoutError,
  type RemoteShellTreeRef,
} from './contract.ts';

export interface RemoteShellCallContext {
  readonly actionAccess?: BrainActionAccess;
  readonly agent: string;
  readonly onBehalfOf?: string | null;
  readonly signal?: AbortSignal;
  readonly lineMatcher?: LineMatcherMode;
}

export interface RunnerHold {
  moves(request: RemoteMovesRequest): Promise<RemoteMovesReply>;
  release(): void;
}

export interface RemoteShellTransport {
  send(
    request: RemoteShellRequest,
    main: RemoteShellMain,
    context: RemoteShellCallContext,
  ): Promise<RemoteShellReply & { readonly held?: RunnerHold }>;
}

class AssetNotInCatalogError extends Error {
  readonly code = 'FORBIDDEN';

  constructor() {
    super('The runner asked for an asset outside this command’s catalog.');
    this.name = 'AssetNotInCatalogError';
  }
}

const RUNNER_REPLY_GRACE_MS = 5_000;
const log = getLogger('bash:remote-shell');

function answeredBy<T>(sent: Promise<T>, waitMs: number, signal?: AbortSignal): Promise<T> {
  sent.catch(() => {});
  return new Promise<T>((resolve, reject) => {
    const stop = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancelled);
    };
    const cancelled = () => {
      stop();
      reject(signal?.reason);
    };
    const timer = setTimeout(
      () => {
        stop();
        reject(new RemoteShellTimeoutError(Math.max(0, waitMs)));
      },
      Math.max(0, waitMs),
    );
    if (signal?.aborted) return cancelled();
    signal?.addEventListener('abort', cancelled, { once: true });
    sent.then(
      (value) => {
        stop();
        resolve(value);
      },
      (error: unknown) => {
        stop();
        reject(error);
      },
    );
  });
}

export function createRemoteShell(
  transport: RemoteShellTransport,
  options: {
    readonly deadlineMs?: number;
    readonly replyGraceMs?: number;
    readonly now?: () => number;
    readonly tree?: () => Promise<RemoteShellTreeRef | null>;
  } = {},
): RemoteShell {
  const now = options.now ?? Date.now;
  const replyGraceMs = options.replyGraceMs ?? RUNNER_REPLY_GRACE_MS;
  return async (input, context) => {
    const { connection } = input;
    const { registry } = input.store;
    const invocationId = randomUUID();
    let leaves: ReadonlySet<string> | undefined;
    const servedLeaves = () => {
      leaves ??= new Set(
        registry
          .folderGraph()
          .flatMap((folder) =>
            (folder.assets ?? []).flatMap((asset) =>
              asset.storedLeaf === undefined ? [] : [asset.storedLeaf],
            ),
          ),
      );
      return leaves;
    };
    let denial: Error | undefined;
    const refused = (error: Error) => {
      denial ??= error;
      return error;
    };
    const recorded =
      (acquire: () => Promise<BrainActionAuthority>) => async (): Promise<BrainActionAuthority> => {
        const granted = await acquire().catch((error: unknown) => {
          throw error instanceof BrainActionDeniedError ? refused(error) : error;
        });
        return {
          assertCurrent() {
            try {
              granted.assertCurrent();
            } catch (error) {
              throw error instanceof BrainActionDeniedError ? refused(error) : error;
            }
          },
        };
      };
    const access = context.actionAccess;
    const actionAccess: BrainActionAccess | undefined =
      access === undefined
        ? undefined
        : {
            permission: access.permission,
            require: recorded(() => access.require()),
            requireView: recorded(() => access.requireView()),
          };
    const deniedBy = (error: unknown) =>
      error instanceof Error && error.message === denial?.message;
    const authorize = async () => {
      input.signal?.throwIfAborted();
      const granted = await actionAccess?.requireView();
      granted?.assertCurrent();
    };
    const main: RemoteShellMain = {
      async tree() {
        await authorize();
        log.warn({ invocationId }, 'exec runner listed the project files from main');
        return {
          catalog: registry.catalogSnapshot(),
          folders: registry.folderGraph(),
          symlinks: (registry.listSymlinks?.() ?? []).map(({ path, target, targetKind }) => ({
            path,
            target,
            targetKind,
          })),
        };
      },
      async stats(names) {
        await authorize();
        log.warn({ invocationId, names: names.length }, 'exec runner read file stats from main');
        return [...(await input.store.corpus.statStoredHeads(names))].map(
          ([name, { size, modifiedAt, version }]) =>
            [
              name,
              version === undefined ? { size, modifiedAt } : { size, modifiedAt, version },
            ] as const,
        );
      },
      async mentions(texts, limit) {
        await authorize();
        log.warn({ invocationId }, 'exec runner scanned page mentions on main');
        return input.store.corpus.readStoredHeadsMentioning(texts, { limit });
      },
      async asset(storedLeaf) {
        await authorize();
        if (!servedLeaves().has(storedLeaf) || input.store.assets === undefined)
          throw refused(new AssetNotInCatalogError());
        return input.store.assets.read(storedLeaf);
      },
      async assetHead(storedLeaf, byteLength) {
        await authorize();
        if (!servedLeaves().has(storedLeaf) || input.store.assets === undefined)
          throw refused(new AssetNotInCatalogError());
        return input.store.assets.readHead(storedLeaf, byteLength);
      },
      async settledHead(name) {
        await authorize();
        const settledHead = input.store.storesFiles?.settledHead;
        if (settledHead === undefined) throw new Error('This project answers no settledHead call.');
        return settledHead(name);
      },
    };
    const since = connection?.views.mark();
    const request: RemoteShellRequest = {
      protocol: REMOTE_SHELL_PROTOCOL,
      invocationId,
      command: input.command,
      ...(input.stdin === undefined ? {} : { stdin: input.stdin }),
      ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
      ...(input.env === undefined ? {} : { env: input.env }),
      tree: (await options.tree?.()) ?? null,
      ...(connection === undefined ? {} : { connectionId: connection.id }),
      seen: connection === undefined ? [] : connection.views.seenBy(connection.id),
      recent:
        connection === undefined
          ? []
          : await input.store.ledger.recentlyWrittenDocs(
              connection.id,
              connection.views.windowStart(),
            ),
      base: [...(input.base ?? [])],
      expectedHeads: [...(input.expectedHeads ?? [])],
      maxDocBytes: input.store.maxDocBytes,
      ...(input.store.linkCandidateCap === undefined
        ? {}
        : { linkCandidateCap: input.store.linkCandidateCap }),
      ...(input.store.storesFiles === undefined
        ? {}
        : {
            storesFiles: true,
            ...(input.store.storesFiles.settledHead === undefined ? {} : { settlesHeads: true }),
          }),
      ...(input.store.pageGrowthLimit === undefined
        ? {}
        : { pageGrowthLimit: input.store.pageGrowthLimit }),
      ...(options.deadlineMs === undefined ? {} : { deadlineAt: now() + options.deadlineMs }),
      ...(input.refuseUnreadOverwrites === undefined
        ? {}
        : { refuseUnreadOverwrites: input.refuseUnreadOverwrites }),
      ...(context.report === undefined ? {} : { report: context.report }),
    };
    const sent = transport.send(request, main, {
      ...(actionAccess === undefined ? {} : { actionAccess }),
      agent: context.agent,
      onBehalfOf: context.onBehalfOf,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
      ...(context.lineMatcher === undefined ? {} : { lineMatcher: context.lineMatcher }),
    });
    const unavailable = (error: unknown, message: string) => {
      log.error({ event: 'exec-runner.unavailable', err: error, invocationId }, message);
      return new RemoteShellBusyError('unavailable');
    };
    const reply = await (request.deadlineAt === undefined
      ? sent
      : answeredBy(sent, request.deadlineAt + replyGraceMs - now(), input.signal)
    ).catch((error: unknown) => {
      if (error instanceof RemoteShellTimeoutError) {
        log.warn(
          { event: 'exec-runner.timeout', invocationId, waitedMs: error.waitedMs },
          'exec runner timed out; its reply will be dropped',
        );
        throw error;
      }
      if (input.signal?.aborted) throw error;
      if (denial !== undefined && deniedBy(error)) throw denial;
      throw unavailable(error, 'exec runner failed before the save; answering busy');
    });
    if (reply.protocol !== REMOTE_SHELL_PROTOCOL || reply.invocationId !== request.invocationId) {
      reply.held?.release();
      throw unavailable(
        new RemoteShellProtocolError(
          `The runner answered protocol ${reply.protocol} for another invocation.`,
        ),
        'exec runner answered another protocol or invocation; answering busy',
      );
    }
    if (reply.outcome === 'busy') {
      if (reply.reason === 'read-service')
        log.warn(
          { event: 'exec-runner.read-service-busy', invocationId: request.invocationId },
          'exec runner refused: the read replica is overloaded',
        );
      throw new RemoteShellBusyError(reply.reason);
    }
    if (connection !== undefined && reply.run.refusal === undefined)
      connection.views.remember(connection.id, reply.run.reads, since);
    const { held } = reply;
    const followUp: RemoteFollowUp | undefined = held && {
      release: () => held.release(),
      async moves(moves) {
        const movesRequest: RemoteMovesRequest = {
          protocol: REMOTE_SHELL_PROTOCOL,
          invocationId: randomUUID(),
          tree: (await options.tree?.()) ?? null,
          maxDocBytes: input.store.maxDocBytes,
          ...(input.store.linkCandidateCap === undefined
            ? {}
            : { linkCandidateCap: input.store.linkCandidateCap }),
          ...(request.deadlineAt === undefined ? {} : { deadlineAt: request.deadlineAt }),
          moves,
        };
        const asked = held.moves(movesRequest);
        const answer =
          request.deadlineAt === undefined
            ? await asked
            : await answeredBy(asked, request.deadlineAt + replyGraceMs - now(), input.signal);
        if (
          answer.protocol !== REMOTE_SHELL_PROTOCOL ||
          answer.invocationId !== movesRequest.invocationId
        )
          throw new RemoteShellProtocolError(
            `The runner answered protocol ${answer.protocol} for another follow-up.`,
          );
        if (answer.outcome === 'busy') throw new RemoteShellBusyError(answer.reason);
        return answer.moves;
      },
    };
    return {
      ...reply.run,
      ...(reply.report === undefined ? {} : { runnerReport: reply.report }),
      ...(followUp === undefined ? {} : { followUp }),
      ...(reply.searchMs === undefined ? {} : { searchMs: reply.searchMs }),
      ...(reply.searchLiteral === undefined ? {} : { searchLiteral: reply.searchLiteral }),
    };
  };
}
