import {
  CHECKOUT_CLI_COMMAND,
  DEV_CHANNEL,
  type DesktopProductName,
  desktopChannelLabel,
  OK_CHANNEL_ENV,
} from '@inkeep/openknowledge-core';
import { CONNECTION_TYPE_HEADER } from '@inkeep/openknowledge-core/client-version';
import { desktopOwner } from '@inkeep/openknowledge-core/constants/product';
import { BRAIN_ID_HEADER, type BrainServerStatus } from '@inkeep/openknowledge-core/public-api';
import { LOCAL_BRAIN_ALIAS } from '@inkeep/openknowledge-core/public-api-values';
import {
  assessLockHolder,
  isProcessAlive,
  lockBaseUrl,
  type ProcessLockMetadata,
  type ProcessStart,
  type RetireOutcome,
  type UnverifiedLockHolderCause,
} from '@inkeep/openknowledge-server/cli-support';
import type { Logger as PinoLoggerInstance } from 'pino';
import { retireBrainServer } from '../background-host/children/supervisor.ts';
import { getCliLogger } from '../cli-logger.ts';
import { escapeDisplayPath } from '../utils/escape-display-path.ts';
import {
  explainUnconfirmedHolder,
  type HolderProcessStartOptions,
  readHolderProcessStart,
  type UnconfirmedHolderExplanation,
  type UnconfirmedHolderStart,
} from './holder-process-start.ts';
import {
  describeForeignOwner,
  describeOtherHomeFolderRemedy,
  describeUnconfirmedHolderLockRemoval,
  describeUnrecordedOwner,
  inspectLock,
  type LockState,
} from './lock-state.ts';
import type { NativeFailure } from './windows-process-start-reader.ts';

const CLIENT_PROBE_TIMEOUT_MS = 1500;
const RETIRE_TIMEOUT_MS = 60_000;

export async function probeCollabClients(
  lockDir: string,
  logger: PinoLoggerInstance | undefined = getCliLogger(),
): Promise<number | null> {
  const state = inspectLock(lockDir, 'server');
  if (state.status !== 'alive' && state.status !== 'foreign-host') return null;
  const baseUrl = lockBaseUrl(state.lock);
  if (baseUrl === null) return null;
  try {
    const res = await fetch(`${baseUrl}/v1/brains/${LOCAL_BRAIN_ALIAS}/server/status`, {
      headers: {
        [CONNECTION_TYPE_HEADER]: 'cli',
        ...(state.lock.brainId === undefined ? {} : { [BRAIN_ID_HEADER]: state.lock.brainId }),
      },
      signal: AbortSignal.timeout(CLIENT_PROBE_TIMEOUT_MS),
      redirect: 'manual',
    });
    if (!res.ok) {
      logger?.warn(
        { lockDir, baseUrl, outcome: 'http-error', status: res.status },
        'stop client-probe failed',
      );
      return null;
    }
    const body: unknown = await res.json();
    const count = (body as Partial<Pick<BrainServerStatus, 'collaborationConnections'>> | null)
      ?.collaborationConnections;
    if (typeof count === 'number' && Number.isFinite(count)) return count;
    logger?.warn(
      { lockDir, baseUrl, outcome: 'no-client-count', received: typeof count },
      'stop client-probe failed',
    );
    return null;
  } catch (err) {
    logger?.warn(
      {
        lockDir,
        baseUrl,
        outcome: 'unreachable',
        err,
      },
      'stop client-probe failed',
    );
    return null;
  }
}

interface StopTarget {
  name: 'server';
  pid: number;
}

interface StopTargetPlan extends StopTarget {
  port: number;
}

interface StopPlan {
  targets: StopTargetPlan[];
  lock?: ProcessLockMetadata;
}

interface BuildStopPlanDeps {
  isAlive?: (pid: number) => boolean;
}

export function buildStopPlan(server: LockState, deps: BuildStopPlanDeps = {}): StopPlan {
  const isAlive = deps.isAlive ?? isProcessAlive;
  if (!isStoppableState(server, isAlive)) return { targets: [] };
  return {
    targets: [{ name: 'server', pid: server.lock.pid, port: server.lock.port }],
    lock: server.lock,
  };
}

interface RunStopDeps {
  lockDir: string;
  force?: boolean;
  ignoreChannel?: boolean;
  inspect?: () => LockState;
  kill?: (pid: number, signal: NodeJS.Signals) => void;
  retire?: (lockDir: string) => Promise<RetireOutcome>;
  retireTimeoutMs?: number;
  isAlive?: (pid: number) => boolean;
  readProcessStart?: (pid: number, options?: HolderProcessStartOptions) => ProcessStart | null;
  log?: (msg: string) => void;
  error?: (msg: string) => void;
  probeClients?: (lockDir: string, logger?: PinoLoggerInstance) => Promise<number | null>;
  logger?: PinoLoggerInstance;
  selfChannel?: DesktopProductName;
  platform?: NodeJS.Platform;
  readBootInstant?: () => number | null;
  refuseHolderStartedAfterLock?: boolean;
}

type UnverifiedHolder =
  | UnconfirmedHolderStart
  | {
      readonly cause: 'foreign-host';
      readonly pid: number;
      readonly lockPath: string;
      readonly lock: ProcessLockMetadata;
      readonly platform: NodeJS.Platform;
    }
  | { readonly cause: 'unverified-owner'; readonly pid: number; readonly lockPath: string };

interface StopFailure {
  target: StopTarget;
  error: string;
  unverified?: UnverifiedHolder;
}

interface StopOutcome {
  stopped: StopTargetPlan[];
  failed: StopFailure[];
  hadTargets: boolean;
  declined?: { clients: number } | { otherChannel: string };
}

function currentChannel(logger: PinoLoggerInstance | undefined): string | undefined {
  try {
    return desktopOwner();
  } catch (err) {
    logger?.warn(
      { err },
      `stop channel check skipped: ${err instanceof Error ? err.message : String(err)}`,
    );
    return undefined;
  }
}

export async function runStop(deps: RunStopDeps): Promise<StopOutcome> {
  const inspect = deps.inspect ?? (() => inspectLock(deps.lockDir, 'server'));
  const kill = deps.kill ?? ((pid, signal) => process.kill(pid, signal));
  const log = deps.log ?? ((msg) => console.log(msg));
  const error = deps.error ?? ((msg) => console.error(msg));
  const probeClients = deps.probeClients ?? probeCollabClients;
  const logger = deps.logger ?? getCliLogger();
  const platform = deps.platform ?? process.platform;
  const retireTimeoutMs = deps.retireTimeoutMs ?? RETIRE_TIMEOUT_MS;
  const retire =
    deps.retire ?? ((lockDir) => retireBrainServer(lockDir, { timeoutMs: retireTimeoutMs }));

  const serverState = inspect();
  const plan = buildStopPlan(serverState, { isAlive: deps.isAlive });
  const { lock } = plan;
  const stopped: StopTargetPlan[] = [];
  const retired: StopTargetPlan[] = [];
  const signalled: StopTargetPlan[] = [];
  const failed: StopFailure[] = [];
  const refuse = (target: StopTarget, holder: UnverifiedHolder): void => {
    logger?.warn(
      {
        lockDir: deps.lockDir,
        lockPath: holder.lockPath,
        lockPid: holder.pid,
        platform,
        cause: holder.cause,
        ...('nativeFailures' in holder && holder.nativeFailures.length > 0
          ? { nativeFailures: holder.nativeFailures }
          : {}),
      },
      'stop declined: lock holder identity unverified',
    );
    failed.push({
      target,
      error: describeUnverifiedHolderForStop(holder, logger !== undefined),
      unverified: holder,
    });
  };
  const report = (): StopOutcome => {
    if (stopped.length > 0) {
      const rendered = stopped.map((t) => `${t.name} (pid=${t.pid}, port=${t.port})`).join(', ');
      log(`Stopped: ${rendered}`);
    }
    logger?.info(
      {
        lockDir: deps.lockDir,
        retired: retired.map((t) => ({ name: t.name, pid: t.pid, port: t.port })),
        signalled: signalled.map((t) => ({ name: t.name, pid: t.pid, port: t.port })),
        failed: failed.map(({ target, error: msg }) => ({ pid: target.pid, error: msg })),
        forced: deps.force === true,
      },
      'stop finished',
    );
    if (failed.length > 0) {
      const rendered = failed
        .map(({ target, error: msg }) => `${target.name} (pid=${target.pid}): ${msg}`)
        .join('; ');
      error(`Failed to stop: ${rendered}`);
    }
    return { stopped, failed, hadTargets: true };
  };

  if (serverState.status === 'unverified-owner') {
    const { pid, lockPath } = serverState;
    refuse({ name: 'server', pid }, { cause: 'unverified-owner', pid, lockPath });
    return report();
  }

  if (lock === undefined) {
    log('No running openknowledge processes.');
    logger?.info({ lockDir: deps.lockDir, targets: 0 }, 'stop found nothing to signal');
    return { stopped: [], failed: [], hadTargets: false };
  }

  const holder =
    serverState.status === 'alive' || serverState.status === 'foreign-host'
      ? serverState.lock.channel
      : undefined;
  if (
    (deps.ignoreChannel ?? deps.force) !== true &&
    typeof holder === 'string' &&
    holder.length > 0
  ) {
    const self =
      deps.selfChannel === undefined ? currentChannel(logger) : desktopOwner(deps.selfChannel);
    if (self !== undefined && holder !== self) {
      error(
        `Not stopping: the server at ${deps.lockDir} belongs to ${desktopChannelLabel(holder)}. ` +
          (holder === DEV_CHANNEL
            ? `Stop it from that dev build, or run \`${CHECKOUT_CLI_COMMAND} stop\` with ${OK_CHANNEL_ENV}=dev set, or re-run with --force to terminate anyway.`
            : 'Stop it from that app or its CLI, or re-run with --force to terminate anyway.'),
      );
      logger?.warn(
        {
          lockDir: deps.lockDir,
          holderChannel: holder,
          selfChannel: self,
          pids: plan.targets.map((t) => t.pid),
        },
        'stop declined: server belongs to another channel',
      );
      return { stopped: [], failed: [], hadTargets: true, declined: { otherChannel: holder } };
    }
  }

  if (deps.force !== true) {
    const clients = await probeClients(deps.lockDir, logger);
    if (clients === null)
      error(
        `Could not check for editor windows or agents connected to the server at ${deps.lockDir}; continuing without that check.`,
      );
    if (clients !== null && clients > 0) {
      error(
        `Not stopping: ${clients} collaboration client${clients === 1 ? '' : 's'} ` +
          `(editor window${clients === 1 ? '' : 's'} or agents) still connected to the server at ${deps.lockDir}. ` +
          'Close them, or re-run with --force to terminate anyway.',
      );
      logger?.warn(
        { lockDir: deps.lockDir, clients, pids: plan.targets.map((t) => t.pid) },
        'stop declined: live collaboration clients',
      );
      return { stopped: [], failed: [], hadTargets: true, declined: { clients } };
    }
  }

  for (const target of plan.targets) {
    if (serverState.status === 'alive') {
      const retirement = await retire(deps.lockDir).catch(
        (cause: unknown): RetireOutcome => ({
          kind: 'refused',
          reason: 'not-asked',
          message: cause instanceof Error ? cause.message : String(cause),
        }),
      );
      switch (retirement.kind) {
        case 'retired':
          if (!retirement.clean) {
            logger?.warn(
              { lockDir: deps.lockDir, pid: target.pid, phaseErrors: retirement.phaseErrors },
              'stop retired a server whose shutdown reported errors',
            );
            error(
              `${target.name} (pid=${target.pid}) stopped, but its shutdown reported errors: ${retirement.phaseErrors.join('; ')}`,
            );
          }
          retired.push(target);
          stopped.push(target);
          continue;
        case 'timeout':
          if (deps.force === true) {
            logger?.warn(
              { lockDir: deps.lockDir, pid: target.pid },
              'stop falling back to a signal: the server was still shutting down at the retire deadline',
            );
            break;
          }
          failed.push({
            target,
            error: `it accepted the stop request but was still shutting down after ${retireTimeoutMs / 1000} seconds, so it was not signalled. Wait for it to finish, or re-run with --force, which asks again, waits again and then signals it once its process is confirmed as the server`,
          });
          continue;
        case 'refused':
          logger?.info(
            { lockDir: deps.lockDir, pid: target.pid, refusal: retirement.message },
            'stop falling back to a signal: the server did not accept a retire request',
          );
          break;
        case 'not-running':
          break;
        default: {
          const exhaustive: never = retirement;
          return exhaustive;
        }
      }
    }
    const nativeFailures: NativeFailure[] = [];
    const holderStart = (deps.readProcessStart ?? readHolderProcessStart)(target.pid, {
      platform,
      onNativeFailure: (failure) => {
        nativeFailures.push(failure);
      },
    });
    const assessment = assessLockHolder(lock, {
      isAlive: deps.isAlive ?? isProcessAlive,
      readProcessStart: () => holderStart,
      refuseHolderStartedAfterLock: deps.refuseHolderStartedAfterLock,
      platform,
      readBootInstant: deps.readBootInstant,
    });
    switch (assessment.verdict) {
      case 'writer':
        try {
          kill(target.pid, 'SIGTERM');
          signalled.push(target);
          stopped.push(target);
        } catch (err) {
          failed.push({ target, error: err instanceof Error ? err.message : String(err) });
        }
        break;
      case 'gone':
        log(`${target.name} (pid=${target.pid}) had already exited`);
        break;
      case 'replaced':
        error(
          `Process ${target.pid} is no longer the server that wrote ${serverState.lockPath}; it was not signalled. ` +
            "The lock is stale, and the brain's server replaces it when it next starts.",
        );
        break;
      case 'unverified':
        refuse(
          target,
          unverifiedHolder(assessment.cause, {
            pid: target.pid,
            lockPath: serverState.lockPath,
            lock,
            platform,
            nativeFailures,
          }),
        );
        break;
      default: {
        const exhaustive: never = assessment;
        return exhaustive;
      }
    }
  }

  return report();
}

function unverifiedHolder(
  cause: UnverifiedLockHolderCause,
  found: {
    pid: number;
    lockPath: string;
    lock: ProcessLockMetadata;
    platform: NodeJS.Platform;
    nativeFailures: readonly NativeFailure[];
  },
): UnverifiedHolder {
  const { pid, lockPath } = found;
  switch (cause) {
    case 'foreign-host':
      return { cause, pid, lockPath, lock: found.lock, platform: found.platform };
    case 'unverified-owner':
      return { cause, pid, lockPath };
    default:
      return {
        cause,
        pid,
        lockPath,
        platform: found.platform,
        nativeFailures: found.nativeFailures,
      };
  }
}

const STOP_NOT_SIGNALLED = 'it was not signalled, and --force does not override this check.';

function describeUnverifiedHolderForStop(holder: UnverifiedHolder, causeRecorded: boolean): string {
  const { pid, lockPath } = holder;
  switch (holder.cause) {
    case 'foreign-host': {
      const { lock } = holder;
      if (typeof lock.machineId !== 'string') {
        return (
          `The server lock at ${lockPath} ${describeForeignOwner(lock)}, and the start of process ${pid}, which is running on this machine, does not confirm it as the server that wrote the lock; ` +
          `${STOP_NOT_SIGNALLED} If ${escapeDisplayPath(lock.hostname)} is another machine, stop the server there. ` +
          `If it is an earlier name of this machine, confirm that process ${pid} is an OpenKnowledge server before ending it yourself, and once no OpenKnowledge server is running for this brain, remove ${lockPath}.`
        );
      }
      return (
        `The server lock at ${lockPath} ${describeForeignOwner(lock)}, so process ${pid}, which is running on this machine, cannot be confirmed as the server that wrote it; ` +
        `${STOP_NOT_SIGNALLED} ${describeOtherHomeFolderRemedy(lock, holder.platform)}`
      );
    }
    case 'unverified-owner':
      return (
        `The server lock at ${lockPath} ${describeUnrecordedOwner(pid)}, so it cannot be confirmed as the server that wrote the lock; ` +
        `${STOP_NOT_SIGNALLED} Check whether process ${pid} is an OpenKnowledge server, and if it is, stop it yourself. ` +
        'Do not remove the lock file while that process is running.'
      );
    default: {
      const explanation = explainUnconfirmedHolder(holder, causeRecorded);
      const refusal = composeUnconfirmedHolderRefusal(
        explanation,
        STOP_NOT_SIGNALLED,
        describeUnconfirmedHolderLockRemoval(lockPath),
      );
      return explanation.laterConfirmation === undefined
        ? refusal
        : `${refusal} ${explanation.laterConfirmation}`;
    }
  }
}

function composeUnconfirmedHolderRefusal(
  explanation: UnconfirmedHolderExplanation,
  notSignalled: string,
  afterManualStop: string,
): string {
  const { reason, recovery, confirmFirst } = explanation;
  return `${reason}; ${notSignalled} ${recovery}${confirmFirst} ${afterManualStop}`;
}

export function describeUnconfirmedHolderStart(
  holder: UnconfirmedHolderStart,
  notSignalled: string,
  afterManualStop: string,
  causeRecorded: boolean,
): string {
  return composeUnconfirmedHolderRefusal(
    explainUnconfirmedHolder(holder, causeRecorded),
    notSignalled,
    afterManualStop,
  );
}

function isStoppableState(
  state: LockState,
  isAlive: (pid: number) => boolean,
): state is Extract<LockState, { status: 'alive' | 'foreign-host' }> {
  if (state.status === 'alive') return true;
  if (state.status === 'foreign-host') return isAlive(state.lock.pid);
  return false;
}
