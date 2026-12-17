import {
  ControlError,
  HOST_STOP_WAIT_MS,
  inspectGatewayOwner,
  trustedRunFile,
  waitForProcessExit,
} from '@inkeep/openknowledge-core/server';
import {
  assessLockHolder,
  readProcessLockDetailed,
  verdictHoldsLock,
} from '@inkeep/openknowledge-server';
import { PACKAGE_VERSION } from '../constants.ts';
import { controlTarget } from './host-control.ts';

export type BackgroundHostStop =
  | { readonly kind: 'stopped' | 'not-running' }
  | { readonly kind: 'read-failure'; readonly message: string }
  | { readonly kind: 'older' | 'other-build'; readonly pid: number }
  | {
      readonly kind: 'refused' | 'not-asked' | 'unanswered';
      readonly pid: number;
      readonly cause: string;
    }
  | { readonly kind: 'still-stopping'; readonly pid: number; readonly waitedMs: number };

const gatewayLock = { assess: assessLockHolder, holds: verdictHoldsLock };

export async function stopBackgroundHostForRemoval(
  home: string,
  waitMs: number = HOST_STOP_WAIT_MS,
  env: NodeJS.ProcessEnv = process.env,
): Promise<BackgroundHostStop> {
  const { paths, options } = controlTarget(home, PACKAGE_VERSION, env);
  const gatewayHolder = () => {
    if (!trustedRunFile(paths.home, paths.discoveryPath)) return undefined;
    const record = readProcessLockDetailed({ lockName: 'gateway', lockDir: paths.runDir });
    return record.status === 'live' ? record.lock : undefined;
  };
  const starting = (pid: number): BackgroundHostStop => ({
    kind: 'not-asked',
    pid,
    cause: 'It was still starting.',
  });
  const firstHolder = gatewayHolder();
  if (firstHolder?.port === 0) return starting(firstHolder.pid);
  const owner = await inspectGatewayOwner(paths, {
    ...options,
    lock: gatewayLock,
    reportReadFailure: options.expectation !== undefined,
  });
  const exitBy = async (
    pid: number,
    deadline: number,
    running: BackgroundHostStop,
  ): Promise<BackgroundHostStop> =>
    (await waitForProcessExit(pid, deadline)) ? { kind: 'stopped' } : running;
  const stillStopping = (pid: number): BackgroundHostStop => ({
    kind: 'still-stopping',
    pid,
    waitedMs: waitMs,
  });
  switch (owner.kind) {
    case 'read-failure':
      return owner;
    case 'none': {
      const holder = gatewayHolder();
      return holder !== undefined &&
        (holder.pid !== firstHolder?.pid || holder.startedAt !== firstHolder.startedAt)
        ? starting(holder.pid)
        : { kind: 'not-running' };
    }
    case 'stopping':
      return exitBy(owner.pid, Date.now() + waitMs, stillStopping(owner.pid));
    case 'too-new':
      return {
        kind: 'not-asked',
        pid: owner.pid,
        cause: 'cause' in owner ? owner.cause : 'It is newer than this build.',
      };
    case 'unverified':
      if (owner.olderProtocol === true) return { kind: 'older', pid: owner.pid };
      if (options.expectation !== undefined && owner.category === 'different-owner')
        return { kind: 'other-build', pid: owner.pid };
      return { kind: 'not-asked', pid: owner.pid, cause: owner.cause };
    case 'owner': {
      const { pid } = owner.discovery;
      const deadline = Date.now() + waitMs;
      let unanswered: string | undefined;
      try {
        await owner.control.request('stop', { quit: true }, { timeoutMs: waitMs });
      } catch (error) {
        if (error instanceof ControlError && error.code !== 'failed' && error.code !== 'ending')
          return { kind: 'refused', pid, cause: error.message };
        if (!(error instanceof ControlError && error.code === 'ending'))
          unanswered = error instanceof Error ? error.message : String(error);
      } finally {
        owner.control.close();
      }
      return exitBy(
        pid,
        deadline,
        unanswered === undefined
          ? stillStopping(pid)
          : { kind: 'unanswered', pid, cause: unanswered },
      );
    }
  }
}
